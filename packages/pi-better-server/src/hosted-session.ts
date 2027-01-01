import { AsyncLocalStorage } from "node:async_hooks";
import { VERSION as PI_VERSION, type AgentSession, type AgentSessionEvent, type RpcCommand, type RpcResponse, type RpcSessionState } from "@earendil-works/pi-coding-agent";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import type { EventLog, LoggedEvent, Replay } from "./event-log.ts";
import type { HostedInputStore, PendingHostedInput } from "./hosted-input-store.ts";
import { isHostedInputType, isHostedMessageId, type HostedInputCommand, type HostedInputRecovery, type HostedInputSnapshot, type CancelRunCommand, type CancellationReceipt, type RetrievedQueue, UNSUPPORTED_SESSION_COMMANDS } from "./protocol.ts";
import { assertHostedAdmission, fenceHostedSession, reloadHostedSession, hostedCacheReasons } from "./maintenance.ts";
import { NativeInputReceipts } from "./native-input-receipts.ts";
import type { SessionActivity } from "./session-activity.ts";
import { UiBridge, type PendingDialog } from "./ui-bridge.ts";

type Listener = (logged: LoggedEvent) => void;
type CommandWork = { kind: string; dialogs: number; id: number; startedAt: number };
type InputScope = { store: HostedInputStore; sessionId: string; writerEpoch: () => number | undefined;
  canDispatch: () => boolean; canRead: () => boolean; log: (message: string) => void };
type InputTarget = { ownershipEpoch: number; generation: string; runId: string; turnActive: boolean;
  cwd: string; sessionFile: string | null; leafId: string | null };
type PromptOptions = { images?: RpcCommandImages; streamingBehavior?: "steer" | "followUp" };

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
 * One live Pi `AgentSession` plus the Pi RPC command dispatcher for it.
 * The dispatcher mirrors Pi's own `runRpcMode` handler for the commands that
 * make sense when the daemon owns the session file, with one deliberate
 * difference: `steer` on an idle session starts the next turn.
 */
export class HostedSession {
  readonly generation = randomUUID();
  // An idle queue also has a distinct identity. Never reuse it across a run or a reopen.
  private runId = randomUUID();
  private runStarted = false;
  // A shell command can run alongside a model run, so it has its own cancellation target.
  private bashId?: string;
  private activeMessage: unknown;
  private readonly activeTools = new Map<string, unknown>();
  private readonly listeners = new Set<Listener>();
  private readonly unsubscribe: () => void;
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
      ...(this.session.isCompacting ? [{ ...base, kind: 'hosted-compaction', id: this.generation, retainsExecution: !compactBlocked }] : []),
      ...(this.session.isBashRunning ? [{ ...base, kind: 'hosted-bash', id: this.generation, retainsExecution: !bashBlocked }] : []),
      ...(this.activity?.lifecycleReasons() ?? []).map(record => ({ ...base, ...record, retainsExecution: record.kind !== 'hosted-observation' })),
      ...hostedCacheReasons(this.session),
    ];
  }
  private readonly workContext = new AsyncLocalStorage<CommandWork>();
  private readonly dialogWork = new Map<string, { command?: CommandWork; toolCallId?: string }>();
  /**
   * Prompts handed to Pi that have not settled yet. Pi sets `isStreaming` only after its
   * preflight awaits, so this covers the starting window that `isStreaming` misses.
   */
  private promptsInFlight = 0;
  /** Releases for deferred prompts whose turn is running; they fire when that turn's `agent_end` arrives. */
  private readonly releaseOnAgentEnd = new Set<() => void>();
  /**
   * Pi's idle signal for the current run, taken while the run is active. Pi resolves it only after agent_settled and the
   * prompts it deferred have run (or failed); asking later would return at once, since Pi counts the settle window as idle.
   */
  private runIdle: Promise<void> | undefined;
  private readonly log: EventLog;
  private readonly ui: UiBridge;
  private controller: unknown;
  private readonly inputs?: InputScope;
  private readonly inputReceipts?: NativeInputReceipts;
  private readonly inputReplies = new Map<string, Promise<RpcResponse>>();
  private recoveringInputs?: { idleRunId: string; pending: PendingHostedInput[] };

  constructor(session: AgentSession, log: EventLog, onActivity: (kind?: "work" | "metadata") => void, activity?: SessionActivity,
    inputs?: InputScope) {
    this.session = session;
    this.log = log;
    this.log.onCommitted(entry => {
      if (this.listeners.size === 0 || this.inputs?.canRead() === false) return;
      for (const listener of this.listeners) listener(entry);
    });
    this.onActivity = onActivity;
    this.activity = activity;
    this.inputs = inputs;
    if (inputs) this.inputReceipts = new NativeInputReceipts(session, inputs.store, inputs.sessionId, inputs.log,
      (messageId, evidence) => this.publish({ type: "hosted_input_receipt", messageId, evidence }, false),
      messageId => this.publish({ type: "hosted_input_queued", messageId }, false));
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
    this.unsubscribe = session.subscribe((event: AgentSessionEvent) => {
      this.inputReceipts?.observe(event);
      if (event.type === "message_start" || event.type === "message_update") this.activeMessage = event.message;
      if (event.type === "message_end") this.activeMessage = undefined;
      if (event.type === "tool_execution_start" || event.type === "tool_execution_update") this.activeTools.set(event.toolCallId, event);
      if (event.type === "tool_execution_end") this.activeTools.delete(event.toolCallId);
      // Clients use lifecycle events to decide when a turn is idle. Flush those
      // boundaries together with any preceding token or tool updates.
      const end = event.type === "agent_settled" ||
        (event.type === "agent_end" && PI_VERSION.startsWith("0.") && !event.willRetry);
      if (event.type === "agent_start" || end) this.runStarted = !end;
      // Rotate at narrower Esc targets too. A delayed retry/compaction cancellation
      // must not apply to a later attempt, even within the same agent run.
      if (event.type === "agent_start" || end || event.type === "auto_retry_start" ||
          event.type === "auto_retry_end" || event.type === "compaction_start" || event.type === "compaction_end") {
        this.runId = randomUUID();
        this.publish({ ...event, runId: this.runId });
      } else if (event.type === "queue_update" && this.inputReceipts) {
        this.publish({ ...event, queuedMessageIds: this.inputReceipts.queuedMessageIds(session.agent) });
      } else {
        this.publish(event, event.type !== "message_update" && event.type !== "tool_execution_update");
      }
      if (event.type === "agent_start") this.runIdle = session.waitForIdle().catch(() => undefined);
      if (event.type === "agent_end") for (const release of [...this.releaseOnAgentEnd]) release();
      this.onActivity("work");
    });
  }

  /** Give extensions a UI whose dialogs the daemon routes to the controller (or holds as needs-input). */
  async bindUi(): Promise<void> {
    await this.session.bindExtensions({ uiContext: this.ui.context(), mode: "rpc" });
    this.activity?.attach(this.session, () => this.onActivity("work"));
    await this.refreshActivity();
  }

  get isStreaming(): boolean {
    return this.session.isStreaming;
  }

  private rpcState(): RpcSessionState & { runId: string } {
    const session = this.session;
    return {
      runId: this.runId, model: session.model, thinkingLevel: session.thinkingLevel,
      isStreaming: session.isStreaming, isCompacting: session.isCompacting,
      steeringMode: session.steeringMode, followUpMode: session.followUpMode,
      sessionFile: session.sessionFile, sessionId: session.sessionId,
      sessionName: session.sessionName, autoCompactionEnabled: session.autoCompactionEnabled,
      messageCount: session.messages.length, pendingMessageCount: session.pendingMessageCount,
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
    const messages = [...this.session.messages, ...(this.activeMessage ? [this.activeMessage] : [])];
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
    const commands = session.extensionRunner.getRegisteredCommands().map((entry) => ({ name: entry.invocationName, description: entry.description }));
    const snapshot = {
      generation: this.generation, lastSeq: this.lastSeq,
      sessionId: session.sessionId, cwd: manager.getCwd(), name: session.sessionName,
      sessionFile: session.sessionFile, state: { ...this.rpcState(), model: clientModel(session.model), lastSeq: this.lastSeq, hasController: this.hasController, needsInput: this.needsInput, steering: session.getSteeringMessages(), followUp: session.getFollowUpMessages() },
      messages: session.messages, entries: manager.getEntries(), leafId: manager.getLeafId(),
      tools: session.getAllTools().map((tool) => ({ name: tool.name, description: tool.description, parameters: session.getToolDefinition(tool.name)?.parameters })),
      commands, models: models.map(clientModel), contextUsage: session.getContextUsage(), stats: session.getSessionStats(),
      activeMessage: this.activeMessage, activeTools: [...this.activeTools.values()],
      ...(includeHostedInputs ? { hostedInputs: this.readHostedInputs() } : {}),
    };
    // Detach mutable message/entry arrays before yielding back to another model event.
    return JSON.parse(JSON.stringify(snapshot));
  }

  private readHostedInputs(): HostedInputSnapshot {
    if (this.inputs && this.inputReceipts) {
      try {
        return { status: "available", receipts: this.inputs.store.sessionReceipts(this.inputs.sessionId),
          queuedMessageIds: this.inputReceipts.queuedMessageIds(this.session.agent) };
      } catch (error) {
        this.inputs.log(`session ${this.inputs.sessionId}: hosted input snapshot unavailable: ${String(error)}`);
      }
    }
    return { status: "unavailable" };
  }

  /** A turn is starting or running: queue steers for it instead of starting another one. */
  get turnActive(): boolean {
    return this.promptsInFlight > 0 || this.session.isStreaming;
  }

  private matchesRunTarget(expectedRunId: string): boolean {
    // During preflight the idle ID is still visible, but a turn has already claimed it.
    return expectedRunId === this.runId && (this.runStarted || !this.turnActive);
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
      (this.turnActive && !modelBlocked) || (this.session.isCompacting && !compactBlocked) ||
      (this.session.isBashRunning && !bashBlocked);
  }

  get activityChecking(): boolean { return this.activity?.checking ?? false; }
  get operationsActive(): boolean { return this.operations > 0; }
  get isDisposed(): boolean { return this.disposed; }

  refreshActivity(): Promise<void> { return this.activity?.refresh() ?? Promise.resolve(); }

  /** Keep subscriptions and controller leases while the host admission fence excludes execution. */
  async reload(): Promise<void> {
    if (this.disposed) throw new Error("Session runtime is closed; explicitly close and reopen the session");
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
  fence(): void { this.disposed = true; fenceHostedSession(this.session); this.activity?.revokeRuntime(); }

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
    const aborted = abort ? this.session.abort().catch(() => undefined) : Promise.resolve();
    this.ui.cancelAll();
    await aborted;
    try {
      // The SDK's low-level dispose invalidates the context without notifying extensions.
      const runner = this.session.extensionRunner;
      if (runner.hasHandlers("session_shutdown")) await runner.emit({ type: "session_shutdown", reason: "quit" });
    } finally {
      this.activity?.dispose();
      this.unsubscribe();
      this.log.flush();
      this.listeners.clear();
      this.runtimeReleased = true;
      this.session.dispose();
    }
  }

  /** Match Pi's RPC input source for extension input handlers. */
  private queueInput(kind: "steer" | "followUp", message: string, images: RpcCommandImages | undefined, messageId?: string) {
    const options = { source: "rpc" as const };
    const send = () => this.session[kind](message, images, options);
    return this.inputReceipts ? this.inputReceipts.call(messageId, options, send) : send();
  }

  private async queueForStartingTurn(id: string | undefined, command: string, message: string, options: PromptOptions, messageId?: string): Promise<RpcResponse> {
    try {
      const outcome = await this.queueInput(options.streamingBehavior === "followUp" ? "followUp" : "steer", message, options.images, messageId);
      return ok(id, command, dispositionData(outcome));
    } catch (error) {
      return fail(id, command, error instanceof Error ? error.message : String(error));
    }
  }

  /** Start a turn and answer once preflight accepted it, as Pi's RPC mode does. */
  private startPrompt(id: string | undefined, command: string, message: string, options: PromptOptions, messageId?: string): Promise<RpcResponse> {
    if (this.turnActive && !options.streamingBehavior) {
      return Promise.resolve(fail(id, command, "Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message."));
    }
    if (this.turnActive && options.streamingBehavior && !this.session.isStreaming) {
      // The turn is still in Pi's preflight, where `session.prompt` would see `isStreaming` false and start a second run.
      // Queue the message for the starting turn instead, as a steer/follow_up command would.
      return this.queueForStartingTurn(id, command, message, options, messageId);
    }
    this.promptsInFlight++;
    return new Promise<RpcResponse>((resolve) => {
      let accepted = false;
      let returned = false;
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        this.releaseOnAgentEnd.delete(release);
        this.promptsInFlight--;
        this.onActivity("work");
        this.runStrandedQueue();
      };
      const sdkOptions = {
        images: options.images,
        streamingBehavior: options.streamingBehavior,
        source: "rpc" as const,
        // Pi 0.82 passes a boolean (false: rejected); Pi 1.x passes the disposition string and only calls this on success.
        preflightResult: (outcome: unknown) => {
          if (this.disposed) throw new Error("Session runtime is closed; explicitly reopen the session");
          if (outcome === false) return;
          accepted = true;
          resolve(ok(id, command, dispositionData(outcome)));
          // Pi 1.x deferred this prompt (it arrived while Pi was emitting agent_settled) and prompt() already returned.
          // Nothing awaits the deferred run, so a started turn is released when it ends; any other outcome is already over.
          if (returned) {
            if (outcome === "started") this.releaseOnAgentEnd.add(release);
            else release();
          }
        },
      };
      const send = () => this.session.prompt(message, sdkOptions);
      const result = this.inputReceipts ? this.inputReceipts.call(messageId, sdkOptions, send) : send();
      result.then(
          () => {
            returned = true;
            // Returned before preflight reported: Pi 1.x deferred the prompt. Keep the turn marked until it has run.
            if (accepted) {
              release();
              return;
            }
            // Pi settles the run's idle signal after it ran (or failed) the deferred actions, so a prompt that never reached
            // preflight by then threw inside Pi and nothing else will answer or release it.
            void this.runIdle?.then(() => {
              if (accepted || released) return;
              resolve(fail(id, command, "Pi did not accept the prompt: it failed after being deferred while the agent was settling"));
              release();
            });
          },
          (error: unknown) => {
            returned = true;
            const text = error instanceof Error ? error.message : String(error);
            if (!accepted) {
              resolve(fail(id, command, text));
            } else {
              // The response already said success; tell every listener the accepted message did not run.
              const event = { type: "prompt_error", command, ...(id !== undefined ? { id } : {}), error: text } as unknown as AgentSessionEvent;
              this.publish(event);
            }
            release();
          },
        );
    });
  }

  /**
   * A message queued for a starting turn is delivered by that turn or refused. When the starting prompt
   * ended without a run (extension command, handled input, error before the turn, settle window) and
   * messages are still queued, nothing would run them: start a turn for them now, or report them refused.
   */
  private runStrandedQueue(): void {
    const session = this.session;
    if (this.disposed || this.promptsInFlight > 0 || session.isStreaming || session.pendingMessageCount === 0) return;
    this.promptsInFlight++;
    const refuse = (error: unknown, messages: string[]) => {
      const text = error instanceof Error ? error.message : String(error);
      this.publish({ type: "prompt_error", command: "queued", error: `queued message did not run: ${text}`, messages } as unknown as AgentSessionEvent);
    };
    const run = async () => {
      // The first queued message starts the turn through session.prompt (not agent.continue), so it runs in Pi's
      // run lifecycle: isStreaming while it runs, post-run retry/compaction, and agent_settled after it.
      // clearQueue returns text only, so the reprompt cannot carry the original receipt identity.
      const { steering, followUp } = session.clearQueue();
      const [first, ...rest] = [...steering, ...followUp];
      if (first === undefined) return;
      try {
        await session.prompt(first, {
          source: "rpc",
          preflightResult: (outcome: unknown) => {
            if (this.disposed) throw new Error("Session runtime is closed; explicitly reopen the session");
            if (outcome === false) return;
            for (const text of rest) this.queueInput("followUp", text, undefined).catch((error: unknown) => refuse(error, [text]));
          },
        });
      } catch (error) {
        refuse(error, [first, ...rest]);
      }
    };
    run()
      .catch((error: unknown) => {
        const left = session.clearQueue();
        refuse(error, [...left.steering, ...left.followUp]);
      })
      .finally(() => {
        this.promptsInFlight--;
        this.onActivity("work");
        this.runStrandedQueue();
      });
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
    return action === "abort_bash" ? expectedRunId !== this.bashId : !this.matchesRunTarget(expectedRunId);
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

  private async applyCancellation(command: CancelRunCommand): Promise<{ status: "accepted" | "terminated"; queue?: RetrievedQueue }> {
    const { session } = this;
    const { action, expectedRunId } = command;
    if (action === "abort_bash") session.abortBash();
    else if (action === "abort_retry") session.abortRetry();
    else if (action === "abort_compaction") session.abortCompaction();
    else {
      if (action !== "abort") this.withdrawPendingInputs(expectedRunId);
      const queue = action === "abort" ? undefined : session.clearQueue();
      // Dequeue and initiation are synchronous. Check the target again after
      // clearQueue emits its update, before calling into Pi's abort path.
      if (action !== "dequeue" && !this.staleCancellation(command) && (this.runStarted || session.isCompacting)) {
        await session.abort();
        return { status: "terminated", queue };
      }
      return { status: "accepted", queue };
    }
    return { status: "accepted" };
  }

  private inputTarget(ownershipEpoch: number): InputTarget {
    const manager = this.session.sessionManager;
    const file = manager.getSessionFile();
    // Before Pi's first write, reopening recreates the empty manager with a new filename.
    const sessionFile = file && manager.isPersisted() && existsSync(file) ? file : null;
    return { ownershipEpoch, generation: this.generation, runId: this.runId,
      turnActive: this.turnActive || this.runStarted || this.session.isCompacting,
      cwd: manager.getCwd(), sessionFile, leafId: sessionFile ? manager.getLeafId() : null };
  }

  /** Run once when the original session is hosted. Pi's active run cannot be resumed. */
  recoverInputs(): void {
    const scope = this.inputs;
    if (!scope || !scope.canDispatch()) return;
    const pending = scope.store.pending(scope.sessionId);
    if (pending.length === 0) return;
    const idleRunId = this.runId;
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
      const reply = this.dispatchInput(command, messageId, scope);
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
        if (expectedRunId !== undefined && !this.matchesRunTarget(expectedRunId)) return reject("Remote run changed; hosted input skipped");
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
    try {
      if (UNSUPPORTED_SESSION_COMMANDS.has(command.type)) {
        return fail(id, command.type, `${command.type} is not supported: the daemon pins one session file per session; use create_session`);
      }
      switch (command.type) {
        case "prompt":
          return await this.startPrompt(id, "prompt", command.message, { images: command.images, streamingBehavior: command.streamingBehavior }, messageId);
        case "steer":
          // Starting or running turn: queue, delivered after the current tool calls and before the next LLM call.
          if (this.turnActive) {
            return ok(id, "steer", dispositionData(await this.queueInput("steer", command.message, command.images, messageId)));
          }
          // Idle (no turn running or starting): Pi would only queue it for a turn that never starts. Start that turn now.
          return await this.startPrompt(id, "steer", command.message, { images: command.images }, messageId);
        case "follow_up":
          return ok(id, "follow_up", dispositionData(await this.queueInput("followUp", command.message, command.images, messageId)));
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
          return ok(id, "compact", await session.compact(command.customInstructions));
        case "set_auto_compaction":
          session.setAutoCompactionEnabled(command.enabled);
          return ok(id, "set_auto_compaction");
        case "set_auto_retry":
          session.setAutoRetryEnabled(command.enabled);
          return ok(id, "set_auto_retry");
        case "bash": {
          let guardError: string | undefined;
          const off = session.extensionRunner.onError((error) => { if (error.event === "user_bash") guardError = error.error; });
          let intercepted: Awaited<ReturnType<typeof session.extensionRunner.emitUserBash>>;
          try {
            intercepted = await session.extensionRunner.emitUserBash({ type: "user_bash", command: command.command, excludeFromContext: command.excludeFromContext ?? false, cwd: session.sessionManager.getCwd() });
            if (this.disposed) throw new Error("Session runtime is closed; explicitly reopen the session");
            // Older Pi versions report guard errors without throwing; still fail closed.
            if (guardError) throw new Error(guardError);
          } finally { off(); }
          if (intercepted?.result) {
            session.recordBashResult(command.command, intercepted.result, { excludeFromContext: command.excludeFromContext });
            return ok(id, "bash", intercepted.result);
          }
          const bashId = "bashId" in command && typeof command.bashId === "string" ? command.bashId : undefined;
          this.bashId = bashId;
          try {
            return ok(id, "bash", await session.executeBash(command.command, undefined, { excludeFromContext: command.excludeFromContext, operations: intercepted?.operations, id }));
          } finally {
            if (this.bashId === bashId) this.bashId = undefined;
          }
        }
        case "get_session_stats":
          return ok(id, "get_session_stats", session.getSessionStats());
        case "export_html":
          return ok(id, "export_html", { path: await session.exportToHtml(command.outputPath) });
        case "get_fork_messages":
          return ok(id, "get_fork_messages", { messages: session.getUserMessagesForForking() });
        case "get_entries": {
          const manager = session.sessionManager;
          let entries = manager.getEntries();
          if (command.since !== undefined) {
            const index = entries.findIndex((entry) => entry.id === command.since);
            if (index === -1) return fail(id, "get_entries", `Entry not found: ${command.since}`);
            entries = entries.slice(index + 1);
          }
          return ok(id, "get_entries", { entries, leafId: manager.getLeafId() });
        }
        case "get_tree":
          return ok(id, "get_tree", { tree: session.sessionManager.getTree(), leafId: session.sessionManager.getLeafId() });
        case "get_last_assistant_text":
          return ok(id, "get_last_assistant_text", { text: session.getLastAssistantText() });
        case "set_session_name": {
          const name = command.name.trim();
          if (!name) return fail(id, "set_session_name", "Session name cannot be empty");
          session.setSessionName(name);
          this.onActivity("metadata");
          return ok(id, "set_session_name");
        }
        case "get_messages":
          return ok(id, "get_messages", { messages: session.messages });
        case "get_commands": {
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

type RpcCommandImages = Extract<RpcCommand, { type: "prompt" }>["images"];
