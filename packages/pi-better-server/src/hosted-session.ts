import { AsyncLocalStorage } from "node:async_hooks";
import type { AgentSession, RpcCommand, RpcResponse, RpcSessionState } from "@earendil-works/pi-coding-agent";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import type { EventLog, LoggedEvent, Replay } from "./event-log.ts";
import type { HostedInputEvidence, HostedInputStage, HostedInputStore, PendingHostedInput } from "./hosted-input-store.ts";
import { isHostedInputType, isHostedMessageId, type HostedInputCommand, type HostedInputRecovery, type HostedInputSnapshot, type CancelRunCommand, type CancellationReceipt, UNSUPPORTED_SESSION_COMMANDS } from "./protocol.ts";
import { assertHostedAdmission, fenceHostedSession, reloadHostedSession, hostedCacheReasons } from "./maintenance.ts";
import type { ExecutionEvidence, ExecutionHooks, HostedExecutor } from "./hosted-executor.ts";
import { NativeHostedExecutor } from "./native-hosted-executor.ts";
import type { SessionActivity } from "./session-activity.ts";
import { UiBridge, type PendingDialog } from "./ui-bridge.ts";

type Listener = (logged: LoggedEvent) => void;
type CommandWork = { kind: string; dialogs: number; id: number; startedAt: number };
type InputScope = { store: HostedInputStore; sessionId: string; writerEpoch: () => number | undefined;
  canDispatch: () => boolean; canRead: () => boolean; log: (message: string) => void };
type InputTarget = { ownershipEpoch: number; generation: string; runId: string; turnActive: boolean;
  cwd: string; sessionFile: string | null; leafId: string | null };

/** A read lost its runtime. The daemon still needs to check session ownership. */
export class RetiredSnapshotError extends Error {
  constructor() { super("Session runtime changed during snapshot"); }
}

function ok(id: string | undefined, command: string, data?: unknown): RpcResponse {
  return { ...(id !== undefined ? { id } : {}), type: "response", command, success: true, ...(data !== undefined ? { data } : {}) } as RpcResponse;
}

/** Preserve the RPC response shape when the session supplies no disposition. */
function dispositionData(outcome: unknown): { disposition: string } | undefined {
  return typeof outcome === "string" ? { disposition: outcome } : undefined;
}

function fail(id: string | undefined, command: string, error: string): RpcResponse {
  return { ...(id !== undefined ? { id } : {}), type: "response", command, success: false, error };
}

/** Model metadata crosses hosts; headers, endpoint URLs and auth must not. */
function clientModel(model: AgentSession["model"]) {
  return model ? {
    id: model.id, provider: model.provider, name: model.name, api: model.api,
    reasoning: model.reasoning, input: model.input, cost: model.cost,
    contextWindow: model.contextWindow, maxTokens: model.maxTokens,
  } : undefined;
}

/**
 * Owns the hosted session's RPC admission, durable input ledger, and event publication.
 * Execution runs through the adapter. The session handle supplies native history,
 * metadata, and the existing extension and maintenance integration.
 */
export class HostedSession {
  readonly generation = randomUUID();
  private activeMessage: unknown;
  private readonly activeTools = new Map<string, unknown>();
  private readonly listeners = new Set<Listener>();
  private readonly executor: HostedExecutor;
  readonly session: AgentSession;
  private readonly onActivity: (kind?: "work" | "metadata") => void;
  private readonly activity: SessionActivity | undefined;
  private disposed = false;
  private runtimeReleased = false;
  private disposal?: Promise<void>;
  private operations = 0;
  private readonly commandsInFlight = new Set<CommandWork>();
  private operationCounter = 0;
  private progressAt = Date.now();
  private operationRecords = new Map<number, { source: string; lastProgressAt: number }>();
  lifecycleReasons() {
    const dialogs = [...this.dialogWork.values()];
    const modelBlocked = dialogs.some(work => work.toolCallId || !work.command || ['prompt','steer','follow_up'].includes(work.command.kind));
    const compactBlocked = dialogs.some(work => !work.toolCallId && (!work.command || work.command.kind === 'compact'));
    const bashBlocked = dialogs.some(work => !work.toolCallId && (!work.command || work.command.kind === 'bash'));
    const blockedTools = new Set(dialogs.map(work => work.toolCallId));
    const base = { owner: this.session.sessionId, generation: this.generation, lastProgressAt: this.progressAt,
      executionDeadline: null, nextDeadline: null, recovery: 'existing-hosted-idle-and-admission-policy' };
    return [
      ...[...this.operationRecords].map(([id, record]) => ({ ...base, kind: 'hosted-operation', id, ...record, retainsExecution: false })),
      ...[...this.commandsInFlight].map(work => ({ ...base, kind: 'hosted-command', id: work.id, source: work.kind, lastProgressAt: work.startedAt, retainsExecution: work.dialogs === 0 })),
      ...[...this.activeTools.keys()].map(id => ({ ...base, kind: 'hosted-tool', id, retainsExecution: !blockedTools.has(id) })),
      ...[...this.dialogWork.keys()].map(id => ({ ...base, kind: 'hosted-dialog', id, retainsExecution: false })),
      ...(this.turnActive ? [{ ...base, kind: 'hosted-turn', id: this.generation, retainsExecution: !modelBlocked }] : []),
      ...(this.executor.isCompacting ? [{ ...base, kind: 'hosted-compaction', id: this.generation, retainsExecution: !compactBlocked }] : []),
      ...(this.executor.isBashRunning ? [{ ...base, kind: 'hosted-bash', id: this.generation, retainsExecution: !bashBlocked }] : []),
      ...(this.activity?.lifecycleReasons() ?? []).map(record => ({ ...base, ...record, retainsExecution: record.kind !== 'hosted-observation' })),
      ...hostedCacheReasons(this.session),
    ];
  }
  private readonly workContext = new AsyncLocalStorage<CommandWork>();
  private readonly dialogWork = new Map<string, { command?: CommandWork; toolCallId?: string }>();
  private readonly log: EventLog;
  private readonly ui: UiBridge;
  private controller: unknown;
  private readonly inputs?: InputScope;
  private readonly inputReplies = new Map<string, Promise<RpcResponse>>();
  private recoveringInputs?: { idleRunId: string; pending: PendingHostedInput[] };

  constructor(session: AgentSession, log: EventLog, onActivity: (kind?: "work" | "metadata") => void, activity?: SessionActivity,
    inputs?: InputScope, executor?: HostedExecutor) {
    this.session = session;
    this.log = log;
    this.log.onCommitted(entry => {
      if (this.listeners.size === 0 || this.inputs?.canRead() === false) return;
      for (const listener of this.listeners) listener(entry);
    });
    this.onActivity = onActivity;
    this.activity = activity;
    this.inputs = inputs;
    this.ui = new UiBridge((event) => {
      const request = event as { type?: string; method?: string; id?: string };
      if (request.id && request.type === "extension_ui_request" && ["input", "confirm", "select", "editor"].includes(request.method ?? "")) {
        const work = this.workContext.getStore();
        this.dialogWork.set(request.id, { command: work, toolCallId: this.activity?.toolCallId });
        if (work) work.dialogs++;
      } else if (request.id && request.type === "extension_ui_resolved") {
        const work = this.dialogWork.get(request.id)?.command;
        if (work) work.dialogs--;
        this.dialogWork.delete(request.id);
      }
      this.publish(event);
      this.onActivity("work");
    });
    const hooks: ExecutionHooks = {
      isClosed: () => this.disposed,
      publish: event => {
        if (event.type === "message_start" || event.type === "message_update") this.activeMessage = event.message;
        if (event.type === "message_end") this.activeMessage = undefined;
        if (event.toolCallId !== undefined) {
          if (event.type === "tool_execution_start" || event.type === "tool_execution_update") this.activeTools.set(event.toolCallId, event);
          if (event.type === "tool_execution_end") this.activeTools.delete(event.toolCallId);
        }
        // Flush lifecycle boundaries together with preceding token and tool updates.
        this.publish(event, event.type !== "message_update" && event.type !== "tool_execution_update");
      },
      activity: () => this.onActivity("work"),
      refuseQueued: (error, messages) => this.publish({ type: "prompt_error", command: "queued", error: `queued message did not run: ${error}`, messages }),
    };
    const evidence: ExecutionEvidence | undefined = inputs && {
      sessionId: inputs.sessionId,
      record: (messageId, stage, evidence) => this.recordInputEvidence(inputs, messageId, stage, evidence),
      queued: messageId => this.publish({ type: "hosted_input_queued", messageId }, false),
    };
    this.executor = executor ?? new NativeHostedExecutor(session, hooks, evidence);
    executor?.attach?.(hooks, evidence);
  }

  private recordInputEvidence<S extends HostedInputStage>(scope: InputScope, messageId: string, stage: S, evidence: HostedInputEvidence<S>): void {
    const { store, sessionId, log } = scope;
    try {
      if (!store.recordEvidence(sessionId, messageId, stage, evidence)) return;
    } catch (error) {
      log(`session ${sessionId}: hosted input ${stage} evidence could not be stored: ${String(error)}`);
      return;
    }
    this.publish({ type: "hosted_input_receipt", messageId, evidence: { [stage]: evidence } }, false);
  }

  /** Give extensions a UI whose dialogs the daemon routes to the controller (or holds as needs-input). */
  async bindUi(): Promise<void> {
    await this.session.bindExtensions({ uiContext: this.ui.context(), mode: "rpc" });
    this.activity?.attach(this.session, () => this.onActivity("work"));
    await this.refreshActivity();
  }

  get isStreaming(): boolean {
    return this.executor.isStreaming;
  }

  private rpcState(): RpcSessionState & { runId: string } {
    const session = this.session;
    const transcript = this.executor.transcript;
    return {
      runId: this.executor.runId, model: session.model, thinkingLevel: session.thinkingLevel,
      isStreaming: this.executor.isStreaming, isCompacting: this.executor.isCompacting,
      steeringMode: session.steeringMode, followUpMode: session.followUpMode,
      sessionFile: transcript?.checkpoint ?? session.sessionFile, sessionId: session.sessionId,
      sessionName: session.sessionName, autoCompactionEnabled: transcript ? false : session.autoCompactionEnabled,
      messageCount: (transcript?.messages ?? session.messages).length,
      pendingMessageCount: transcript ? transcript.queue.steering.length + transcript.queue.followUp.length : session.pendingMessageCount,
    };
  }

  /** A single JS-turn snapshot plus cursor; the native client subscribes after this cursor. */
  async clientSnapshot(includeHostedInputs = false): Promise<Record<string, unknown>> {
    if (this.disposed) throw new RetiredSnapshotError();
    this.operations++;
    const record = ++this.operationCounter;
    this.operationRecords.set(record, { source: 'client-snapshot', lastProgressAt: Date.now() });
    try { return await this.readClientSnapshot(includeHostedInputs); }
    finally { this.operations--; this.operationRecords.delete(record); }
  }

  observedMcpServers() {
    if (!this.activity) throw new Error("MCP provider inventory is unavailable in this session.");
    return this.activity.observedMcpServers();
  }

  consoleProjection() {
    const messages = [...(this.executor.transcript?.messages ?? this.session.messages), ...(this.activeMessage ? [this.activeMessage] : [])];
    const lines = messages.flatMap(message => {
      if (!message || typeof message !== "object" || !("content" in message)) return [];
      const content = message.content;
      const text = typeof content === "string" ? content : Array.isArray(content)
        ? content.map(part => part.type === "text" ? part.text : part.type === "toolCall" ? "[" + part.name + "]" : "").join("") : "";
      return ["role" in message ? String(message.role) : "Message",text,""];
    });
    lines.push(...this.needsInput.map(dialog => JSON.stringify(dialog)), this.turnActive ? "Working..." : "> ");
    return {kind:"projection",screen:lines.join("\n"),cursor:null};
  }

  private async readClientSnapshot(includeHostedInputs: boolean): Promise<Record<string, unknown>> {
    const session = this.session;
    const models = await session.modelRuntime.getAvailable();
    if (this.inputs?.canRead() === false) throw new Error("Session snapshot access was revoked");
    if (this.disposed) throw new RetiredSnapshotError();
    const manager = session.sessionManager;
    const transcript = this.executor.transcript;
    const commands = transcript ? [] : session.extensionRunner.getRegisteredCommands().map((entry) => ({ name: entry.invocationName, description: entry.description }));
    const snapshot = {
      generation: this.generation, lastSeq: this.lastSeq,
      sessionId: session.sessionId, cwd: manager.getCwd(), name: session.sessionName,
      sessionFile: transcript?.checkpoint ?? session.sessionFile, state: { ...this.rpcState(), model: clientModel(session.model), lastSeq: this.lastSeq, hasController: this.hasController, needsInput: this.needsInput,
        steering: transcript?.queue.steering ?? session.getSteeringMessages(), followUp: transcript?.queue.followUp ?? session.getFollowUpMessages() },
      messages: transcript?.messages ?? session.messages, entries: transcript?.entries ?? manager.getEntries(), leafId: transcript ? transcript.leafId : manager.getLeafId(),
      tools: session.getAllTools().map((tool) => ({ name: tool.name, description: tool.description, parameters: session.getToolDefinition(tool.name)?.parameters })),
      commands, models: models.map(clientModel), contextUsage: transcript ? undefined : session.getContextUsage(), stats: transcript ? undefined : session.getSessionStats(),
      activeMessage: this.activeMessage, activeTools: [...this.activeTools.values()],
      ...(includeHostedInputs ? { hostedInputs: this.readHostedInputs() } : {}),
    };
    // Detach mutable message/entry arrays before yielding back to another model event.
    return JSON.parse(JSON.stringify(snapshot));
  }

  private readHostedInputs(): HostedInputSnapshot {
    if (this.inputs) {
      try {
        return { status: "available", receipts: this.inputs.store.sessionReceipts(this.inputs.sessionId),
          queuedMessageIds: this.executor.queuedMessageIds() };
      } catch (error) {
        this.inputs.log(`session ${this.inputs.sessionId}: hosted input snapshot unavailable: ${String(error)}`);
      }
    }
    return { status: "unavailable" };
  }

  /** A turn is starting or running: queue steers for it instead of starting another one. */
  get turnActive(): boolean {
    return this.executor.turnActive;
  }

  /** Waiting for human input is idle, even when Pi still considers its turn streaming. */
  get executionActive(): boolean {
    return (this.activity?.busy ?? false) || this.executionActiveWithoutProviders();
  }

  executionActiveForUpgrade(runners: ReadonlyMap<string, string>): boolean {
    return (this.activity?.busyForUpgrade(runners) ?? false) || this.executionActiveWithoutProviders();
  }

  private executionActiveWithoutProviders(): boolean {
    const dialogs = [...this.dialogWork.values()];
    const modelBlocked = dialogs.some((work) => work.toolCallId || !work.command || ["prompt", "steer", "follow_up"].includes(work.command.kind));
    const compactBlocked = dialogs.some((work) => !work.toolCallId && (!work.command || work.command.kind === "compact"));
    const bashBlocked = dialogs.some((work) => !work.toolCallId && (!work.command || work.command.kind === "bash"));
    const blockedTools = new Set(dialogs.map((work) => work.toolCallId));
    const runningTool = [...this.activeTools.keys()].some((id) => !blockedTools.has(id));
    return runningTool || [...this.commandsInFlight].some((work) => work.dialogs === 0) ||
      (this.turnActive && !modelBlocked) || (this.executor.isCompacting && !compactBlocked) ||
      (this.executor.isBashRunning && !bashBlocked);
  }

  get activityChecking(): boolean { return this.activity?.checking ?? false; }
  get operationsActive(): boolean { return this.operations > 0; }
  get isDisposed(): boolean { return this.disposed; }
  get cacheWarming() { return this.executor.cacheWarming; }
  get persistenceSafe(): boolean { return this.executor.persistenceSafe; }
  get hasPendingExecution(): boolean { return this.executor.hasPendingWork; }

  refreshActivity(): Promise<void> { return this.activity?.refresh() ?? Promise.resolve(); }

  /** Keep subscriptions and controller leases while the host admission fence excludes execution. */
  async reload(): Promise<void> {
    if (this.disposed) throw new Error("Session runtime is closed; explicitly close and reopen the session");
    if (this.executor.transcript) throw new Error("Pi Durable executor unavailable for live resource reload; close and reopen the session");
    try {
      // The owned loader resets activity after SDK shutdown, before constructing extensions.
      await reloadHostedSession(this.session);
      this.activity?.attach(this.session, () => this.onActivity("work"));
      await this.refreshActivity();
      this.publish({ type: "remote_resources_reloaded" });
      this.onActivity();
    } catch (error) {
      // A partially rebuilt runtime must not execute with an unknown set of guards.
      this.fence();
      throw new Error(`Remote reload failed; close and reopen this session. History is preserved. ${String(error)}`);
    }
  }

  /** Fence pre-fetched dispatch references before close crosses its first await. */
  fence(): void {
    this.disposed = true;
    fenceHostedSession(this.session);
    this.activity?.revokeRuntime();
    this.executor.fence?.();
  }

  get lastSeq(): number {
    this.log.flush();
    return this.log.last;
  }

  /** Dialogs an extension is blocked on right now. */
  get needsInput(): PendingDialog[] {
    return this.ui.pending();
  }

  get hasController(): boolean {
    return this.controller !== undefined;
  }

  /** Activation notices share the normal sequence and replay log, including after commitStop. */
  publishRuntimeEvent(event: unknown): void { this.publish(event); }

  publishHostedInputRecovery(messageId: string, recovery: HostedInputRecovery | null): void {
    this.publish({ type: "hosted_input_recovery", messageId, recovery }, false);
  }

  private publish(event: unknown, flushImmediately = true): void {
    this.progressAt = Date.now();
    if (this.runtimeReleased) return;
    this.log.append(event, flushImmediately);
  }

  /**
   * Replay retained events after `sinceSeq` (none when omitted), then stream live.
   * The replay and the live registration happen in one synchronous step, so no event is lost or repeated.
   */
  subscribe(sinceSeq: number | undefined, listener: Listener): { replay: Replay; unsubscribe: () => void } {
    this.log.flush();
    const replay = sinceSeq === undefined ? { events: [], firstSeq: 0, truncated: false } : this.log.since(sinceSeq);
    return { replay, unsubscribe: this.addListener(listener) };
  }

  /** Receive every session event. Returns an unsubscribe function. */
  addListener(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Take the single controller lease. False when another owner holds it. */
  acquireControl(owner: unknown): boolean {
    if (this.disposed) return false;
    if (this.controller !== undefined && this.controller !== owner) return false;
    this.controller = owner;
    return true;
  }

  /** True when the current lease holder satisfies `matches`. */
  controllerIs(matches: (owner: unknown) => boolean): boolean {
    return this.controller !== undefined && matches(this.controller);
  }

  releaseControl(owner: unknown): boolean {
    if (this.controller !== owner) return false;
    this.controller = undefined;
    return true;
  }

  isController(owner: unknown): boolean {
    return this.controller === owner;
  }

  /** Resolve a pending dialog; the blocked extension (and so the turn) continues. */
  answerDialog(requestId: string, answer: Parameters<UiBridge["answer"]>[1]): boolean {
    if (this.disposed) return false;
    const answered = this.ui.answer(requestId, answer);
    if (answered) this.onActivity();
    return answered;
  }

  /** Stop the running turn (if any) and release the session. The session file stays on disk. */
  dispose(options: { abort: boolean }): Promise<void> {
    return this.disposal ??= this.disposeRuntime(options.abort);
  }

  private async disposeRuntime(abort: boolean): Promise<void> {
    this.fence();
    // Abort synchronously before releasing dialogs, so cancellation cannot resume a model/tool continuation.
    const aborted = abort ? this.executor.abort().catch(() => undefined) : Promise.resolve();
    this.ui.cancelAll();
    await aborted;
    try {
      const shutdown = this.executor.shutdownExtensions();
      if (shutdown) await shutdown;
    } finally {
      this.activity?.dispose();
      this.executor.detach();
      this.log.flush();
      this.listeners.clear();
      this.runtimeReleased = true;
      await this.executor.dispose();
    }
  }

  async handle(command: RpcCommand | CancelRunCommand | HostedInputCommand): Promise<RpcResponse> {
    if (this.disposed) return fail(command.id, command.type, "Session runtime is closed; explicitly reopen the session");
    if (["abort", "abort_retry", "abort_bash", "abort_compaction", "clear_queue"].includes(command.type)) {
      return fail(command.id, command.type, "Unscoped cancellation is unsafe. Update the client to use cancel_run.");
    }
    // Reject stale requests before activity accounting can touch the session index.
    if (command.type === "cancel_run") {
      const { expectedRunId, action } = command;
      if (typeof expectedRunId !== "string" || !expectedRunId ||
          !["abort", "dequeue", "abort_and_dequeue", "abort_retry", "abort_compaction", "abort_bash"].includes(action)) {
        return fail(command.id, command.type, "cancel_run requires expectedRunId and a valid action");
      }
      if (command.operationId !== undefined || command.retryOnly !== undefined) return this.cancelWithReceipt(command);
      if (this.staleCancellation(command)) return fail(command.id, command.type, "Remote run changed; cancellation skipped");
    }
    try { if (!command.type.startsWith("get_")) assertHostedAdmission(this.session, command.type === "set_session_name"); }
    catch (error) { return fail(command.id, command.type, String(error)); }
    if (isHostedInputType(command.type)) {
      const input = command as HostedInputCommand;
      if (this.inputs) return this.submitInput(input, this.inputs);
      if (input.messageId !== undefined || input.retryOnly !== undefined || input.expectedRunId !== undefined) {
        return fail(command.id, command.type, "Hosted input storage unavailable; no input was handed to Pi by this request");
      }
    }
    return this.execute(command);
  }

  private staleCancellation({ action, expectedRunId }: CancelRunCommand): boolean {
    return !this.executor.matchesCancellationTarget(action, expectedRunId);
  }

  private async cancelWithReceipt(command: CancelRunCommand): Promise<RpcResponse> {
    const { id, type, operationId, expectedRunId, action, retryOnly } = command;
    const reject = (error: string) => fail(id, type, error);
    if (typeof operationId !== "string" || !/^[\x21-\x7e]{1,200}$/.test(operationId) ||
        (retryOnly !== undefined && typeof retryOnly !== "boolean")) return reject("Invalid hosted cancellation identity");
    if (!this.inputs) return reject("Hosted cancellation storage unavailable");
    const { store, sessionId } = this.inputs;
    const identity = { sessionId, operationId, expectedRunId, action };
    const pending: CancellationReceipt = { ...identity, status: "pending_verification" };
    try {
      const prior = store.lookupCancellation(sessionId, operationId);
      if (prior) {
        if (prior.expectedRunId !== expectedRunId || prior.action !== action) return reject("Hosted cancellation operation ID already used for a different request");
        return ok(id, type, prior.receipt ? JSON.parse(prior.receipt) : pending);
      }
      if (retryOnly) return reject("No hosted cancellation with that operation ID in this session");
      // A committed claim fences every retry, including if the process exits between dequeue and abort.
      store.claimCancellation(pending);
    } catch (error) {
      return reject(`Hosted cancellation storage unavailable: ${String(error)}`);
    }
    let result: CancellationReceipt;
    try {
      const refusal = this.cancellationRefusal(command);
      result = refusal !== undefined ? { ...identity, status: "rejected", error: refusal } :
        await this.withCommandWork(command, async (): Promise<CancellationReceipt> => {
          const changed = this.cancellationRefusal(command);
          if (changed !== undefined) return { ...identity, status: "rejected", error: changed };
          return { ...identity, ...await this.applyCancellation(command) };
        });
      store.completeCancellation(result);
    } catch { return ok(id, type, pending); }
    return ok(id, type, result);
  }

  private cancellationRefusal(command: CancelRunCommand): string | undefined {
    try { assertHostedAdmission(this.session); }
    catch (error) { return error instanceof Error ? error.message : String(error); }
    if (this.staleCancellation(command)) return "Remote run changed; cancellation skipped";
  }

  private applyCancellation({ action, expectedRunId }: CancelRunCommand) {
    if (action === "dequeue" || action === "abort_and_dequeue") this.withdrawPendingInputs(expectedRunId);
    return this.executor.cancel(action, expectedRunId);
  }

  private inputTarget(ownershipEpoch: number): InputTarget {
    const manager = this.session.sessionManager;
    const transcript = this.executor.transcript;
    if (transcript) return { ownershipEpoch, generation: this.generation, runId: this.executor.runId,
      turnActive: this.executor.recoveryTargetBusy, cwd: manager.getCwd(), sessionFile: transcript.checkpoint,
      leafId: transcript.messages.length === 0 ? null : transcript.leafId };
    const file = manager.getSessionFile();
    // Before Pi's first write, reopening recreates the empty manager with a new filename.
    const sessionFile = file && manager.isPersisted() && existsSync(file) ? file : null;
    return { ownershipEpoch, generation: this.generation, runId: this.executor.runId,
      turnActive: this.executor.recoveryTargetBusy,
      cwd: manager.getCwd(), sessionFile, leafId: sessionFile ? manager.getLeafId() : null };
  }

  /** Run once when the original session is hosted. Pi's active run cannot be resumed. */
  recoverInputs(): void {
    const scope = this.inputs;
    if (!scope || !scope.canDispatch()) return;
    const pending = scope.store.pending(scope.sessionId);
    if (pending.length === 0) return;
    const idleRunId = this.executor.runId;
    this.recoveringInputs = { idleRunId, pending };
    void this.recoverPendingInputs(scope, pending, idleRunId).catch(error => {
      scope.log(`session ${scope.sessionId}: hosted input recovery stopped: ${String(error)}`);
    }).finally(() => { this.recoveringInputs = undefined; });
  }

  private recoveryRefusal(scope: InputScope, original: InputTarget, idleRunId: string, superseded: number): string | undefined {
    const epoch = scope.writerEpoch();
    if (epoch === undefined || original.ownershipEpoch !== epoch) return "Hosted input writer changed";
    const current = this.inputTarget(epoch);
    if (this.session.sessionManager.getSessionId() !== scope.sessionId || original.cwd !== current.cwd || original.sessionFile !== current.sessionFile ||
        original.leafId !== current.leafId || original.turnActive || current.turnActive || current.runId !== idleRunId || superseded) {
      return "Hosted input original run target is no longer available";
    }
  }

  private async recoverPendingInputs(scope: InputScope, pending: PendingHostedInput[], idleRunId: string): Promise<void> {
    for (const { messageId, target, payload, superseded } of pending) {
      if (this.disposed || !scope.canDispatch()) return;
      const original = JSON.parse(target) as InputTarget;
      const reason = this.recoveryRefusal(scope, original, idleRunId, superseded);
      if (reason) {
        scope.store.invalidate(scope.sessionId, messageId, reason);
        continue;
      }
      assertHostedAdmission(this.session);
      const command = JSON.parse(payload) as HostedInputCommand;
      const reply = this.dispatchInput(this.executor.transcript && command.expectedRunId !== undefined
        ? { ...command, expectedRunId: idleRunId } : command, messageId, scope);
      if (!this.inputReplies.has(messageId)) return;
      await reply;
    }
  }

  private withdrawPendingInputs(runId: string): void {
    const scope = this.inputs;
    if (!scope) return;
    scope.store.withdrawPending(scope.sessionId, { generation: this.generation, runId });
    const recovering = this.recoveringInputs;
    if (recovering?.idleRunId !== runId) return;
    // Dequeue also covers the original idle targets currently being restored into this idle queue.
    for (const { messageId, target, superseded } of recovering.pending) {
      const original = JSON.parse(target) as InputTarget;
      if (!this.recoveryRefusal(scope, original, runId, superseded)) scope.store.withdrawOne(scope.sessionId, messageId);
    }
  }

  private async submitInput(command: HostedInputCommand, scope: InputScope): Promise<RpcResponse> {
    const { store, sessionId } = scope;
    const { id, type, expectedRunId, retryOnly, message, images } = command;
    const messageId = command.messageId === undefined ? randomUUID() : command.messageId;
    const streamingBehavior = type === "prompt" ? command.streamingBehavior : undefined;
    const reject = (error: string) => fail(id, type, error);
    if (!isHostedMessageId(messageId) ||
        (retryOnly !== undefined && typeof retryOnly !== "boolean") || (retryOnly && command.messageId === undefined) ||
        (expectedRunId !== undefined && (typeof expectedRunId !== "string" || !expectedRunId))) {
      return reject("Invalid hosted input identity");
    }
    if (typeof message !== "string" || (streamingBehavior !== undefined && streamingBehavior !== "steer" && streamingBehavior !== "followUp") ||
        (images !== undefined && (!Array.isArray(images) || images.some(image => !image || image.type !== "image" ||
          typeof image.data !== "string" || typeof image.mimeType !== "string")))) {
      return reject("Invalid hosted input payload");
    }
    const payload = JSON.stringify({ type, message, images: images?.map(({ type, data, mimeType }) => ({ type, data, mimeType })), streamingBehavior, expectedRunId });
    let existing;
    try {
      // All socket dispatches share this owner. Keep the lookup, target selection and
      // unique insert synchronous so no new command can change the target after the claim.
      existing = store.lookup(sessionId, messageId);
      if (!existing) {
        if (retryOnly) return reject("No hosted input with that message ID in this session");
        if (this.recoveringInputs) return reject("Hosted input recovery in progress; retry after recovery finishes");
        const epoch = scope.writerEpoch();
        if (epoch === undefined || !scope.canDispatch()) return reject("Hosted input writer is unavailable");
        if (expectedRunId !== undefined && !this.executor.matchesRunTarget(expectedRunId)) return reject("Remote run changed; hosted input skipped");
        store.claim(sessionId, messageId, JSON.stringify(this.inputTarget(epoch)), payload);
      }
    } catch {
      return reject("Hosted input storage unavailable; no input was handed to Pi by this request");
    }
    if (existing) {
      if (existing.payload !== payload) return reject("Hosted input message ID already used for a different request");
      const pending = this.inputReplies.get(messageId);
      const response = pending ? await pending : existing.response ? JSON.parse(existing.response) as RpcResponse : undefined;
      if (!response) return existing.reason ? reject(existing.reason)
        : existing.state === "pending" ? reject("Hosted input was accepted and is pending dispatch") : this.uncertainInput(command);
      const { id: _original, ...result } = response;
      return { ...result, ...(id !== undefined ? { id } : {}) };
    }
    this.publish({ type: "hosted_input_receipt", messageId, evidence: { recovery: { status: "pending" } } }, false);
    return this.dispatchInput(command, messageId, scope);
  }

  private uncertainInput(command: HostedInputCommand): RpcResponse {
    return fail(command.id, command.type, "Hosted input was accepted, but its Pi outcome is unknown. This message ID will not be delivered again.");
  }

  private dispatchInput(command: HostedInputCommand, messageId: string, { store, sessionId, canDispatch }: InputScope): Promise<RpcResponse> {
    const pending = (error: string) => Promise.resolve(fail(command.id, command.type, error));
    if (this.disposed || !canDispatch()) return pending("Hosted input was accepted and is pending dispatch");
    try {
      if (!store.beginAttempt(sessionId, messageId)) return pending("Hosted input is no longer pending dispatch");
    } catch {
      return pending("Hosted input was accepted, but its dispatch could not be recorded; inspect the original receipt");
    }
    const reply = this.execute(command, messageId).then(response => {
      try { store.complete(sessionId, messageId, response); }
      catch { return this.uncertainInput(command); }
      return response;
    }).finally(() => this.inputReplies.delete(messageId));
    this.inputReplies.set(messageId, reply);
    return reply;
  }

  private execute(command: RpcCommand | CancelRunCommand, messageId?: string): Promise<RpcResponse> {
    return this.withCommandWork(command, () => this.dispatch(command, messageId));
  }

  private async withCommandWork<T>(command: RpcCommand | CancelRunCommand, run: () => Promise<T>): Promise<T> {
    const passive = command.type.startsWith("get_") || command.type === "set_session_name";
    this.operations++;
    const work: CommandWork = { kind: command.type, dialogs: 0, id: ++this.operationCounter, startedAt: Date.now() };
    this.operationRecords.set(work.id, { source: passive ? 'passive-rpc' : 'command-rpc', lastProgressAt: work.startedAt });
    if (!passive) {
      // Installed synchronously, before dispatch can reach provider/preflight awaits.
      this.commandsInFlight.add(work);
      this.onActivity();
      this.onActivity("work");
    }
    try { return await this.workContext.run(work, run); }
    finally {
      this.operations--;
      this.operationRecords.delete(work.id);
      if (!passive) {
        this.commandsInFlight.delete(work);
        this.onActivity("work");
      }
    }
  }

  private async dispatch(command: RpcCommand | CancelRunCommand, messageId?: string): Promise<RpcResponse> {
    const id = command.id;
    const session = this.session;
    const transcript = this.executor.transcript;
    try {
      if (UNSUPPORTED_SESSION_COMMANDS.has(command.type)) {
        return fail(id, command.type, `${command.type} is not supported: the daemon pins one session file per session; use create_session`);
      }
      if (transcript && ["set_model", "cycle_model", "set_thinking_level", "cycle_thinking_level", "set_steering_mode", "set_follow_up_mode",
        "set_auto_compaction", "set_auto_retry", "get_session_stats", "get_tree", "get_fork_messages", "export_html"].includes(command.type)) {
        return fail(id, command.type, `${command.type} requires a supported Pi Durable bridge`);
      }
      switch (command.type) {
        case "prompt":
        case "steer":
        case "follow_up": {
          const { type, message, images } = command;
          const outcome = await this.executor.submit(type, message, { images, streamingBehavior: type === "prompt" ? command.streamingBehavior : undefined,
            ...(transcript ? { expectedRunId: (command as HostedInputCommand).expectedRunId } : {}) }, messageId,
            error => this.publish({ type: "prompt_error", command: type, ...(id !== undefined ? { id } : {}), error }));
          return ok(id, type, dispositionData(outcome));
        }
        case "cancel_run": {
          const refusal = this.cancellationRefusal(command);
          if (refusal !== undefined) return fail(id, command.type, refusal);
          return ok(id, command.type, (await this.applyCancellation(command)).queue);
        }
        case "get_state": {
          const state = this.rpcState();
          return ok(id, "get_state", { ...state, model: clientModel(session.model), lastSeq: this.lastSeq, hasController: this.hasController, needsInput: this.needsInput });
        }
        case "set_model": {
          const models = await session.modelRuntime.getAvailable();
          const model = models.find((m) => m.provider === command.provider && m.id === command.modelId);
          if (!model) return fail(id, "set_model", `Model not found: ${command.provider}/${command.modelId}`);
          await session.setModel(model);
          this.onActivity();
          return ok(id, "set_model", clientModel(model));
        }
        case "cycle_model": {
          const result = await session.cycleModel();
          return ok(id, "cycle_model", result ? { ...result, model: clientModel(result.model) } : null);
        }
        case "get_available_models":
          return ok(id, "get_available_models", { models: (await session.modelRuntime.getAvailable()).map(clientModel) });
        case "set_thinking_level":
          session.setThinkingLevel(command.level);
          return ok(id, "set_thinking_level");
        case "cycle_thinking_level": {
          const level = session.cycleThinkingLevel();
          return ok(id, "cycle_thinking_level", level ? { level } : null);
        }
        case "get_available_thinking_levels":
          return ok(id, "get_available_thinking_levels", { levels: session.getAvailableThinkingLevels() });
        case "set_steering_mode":
          session.setSteeringMode(command.mode);
          return ok(id, "set_steering_mode");
        case "set_follow_up_mode":
          session.setFollowUpMode(command.mode);
          return ok(id, "set_follow_up_mode");
        case "compact":
          return ok(id, "compact", await this.executor.compact(command.customInstructions));
        case "set_auto_compaction":
          session.setAutoCompactionEnabled(command.enabled);
          return ok(id, "set_auto_compaction");
        case "set_auto_retry":
          session.setAutoRetryEnabled(command.enabled);
          return ok(id, "set_auto_retry");
        case "bash": {
          const bashId = "bashId" in command && typeof command.bashId === "string" ? command.bashId : undefined;
          return ok(id, "bash", await this.executor.bash(command.command, command.excludeFromContext, bashId, id));
        }
        case "get_session_stats":
          return ok(id, "get_session_stats", session.getSessionStats());
        case "export_html":
          return ok(id, "export_html", { path: await session.exportToHtml(command.outputPath) });
        case "get_fork_messages":
          return ok(id, "get_fork_messages", { messages: session.getUserMessagesForForking() });
        case "get_entries": {
          const manager = session.sessionManager;
          let entries = transcript?.entries ?? manager.getEntries();
          if (command.since !== undefined) {
            const index = entries.findIndex((entry) => entry.id === command.since);
            if (index === -1) return fail(id, "get_entries", `Entry not found: ${command.since}`);
            entries = entries.slice(index + 1);
          }
          return ok(id, "get_entries", { entries, leafId: transcript ? transcript.leafId : manager.getLeafId() });
        }
        case "get_tree":
          return ok(id, "get_tree", { tree: session.sessionManager.getTree(), leafId: session.sessionManager.getLeafId() });
        case "get_last_assistant_text": {
          if (!transcript) return ok(id, "get_last_assistant_text", { text: session.getLastAssistantText() });
          for (let index = transcript.messages.length - 1; index >= 0; index--) {
            const message = transcript.messages[index];
            if (message?.role !== "assistant") continue;
            // Match AgentSession.getLastAssistantText on the supported Durable host ABI (Pi 1.0).
            if (message.stopReason === "aborted" && message.content.length === 0) continue;
            return ok(id, "get_last_assistant_text", {
              text: message.content.flatMap(part => part.type === "text" ? [part.text] : []).join("").trim() || undefined,
            });
          }
          return ok(id, "get_last_assistant_text", { text: undefined });
        }
        case "set_session_name": {
          const name = command.name.trim();
          if (!name) return fail(id, "set_session_name", "Session name cannot be empty");
          session.setSessionName(name);
          this.onActivity("metadata");
          return ok(id, "set_session_name");
        }
        case "get_messages":
          return ok(id, "get_messages", { messages: transcript?.messages ?? session.messages });
        case "get_commands": {
          if (transcript) return ok(id, "get_commands", { commands: [] });
          const commands: unknown[] = [];
          for (const entry of session.extensionRunner.getRegisteredCommands()) {
            commands.push({ name: entry.invocationName, description: entry.description, source: "extension", sourceInfo: entry.sourceInfo });
          }
          for (const template of session.promptTemplates) {
            commands.push({ name: template.name, description: template.description, source: "prompt", sourceInfo: template.sourceInfo });
          }
          for (const skill of session.resourceLoader.getSkills().skills) {
            commands.push({ name: `skill:${skill.name}`, description: skill.description, source: "skill", sourceInfo: skill.sourceInfo });
          }
          return ok(id, "get_commands", { commands });
        }
        default: {
          const unknown = command as { type: string };
          return fail(id, unknown.type, `Unknown command: ${unknown.type}`);
        }
      }
    } catch (error) {
      return fail(id, command.type, error instanceof Error ? error.message : String(error));
    }
  }
}
