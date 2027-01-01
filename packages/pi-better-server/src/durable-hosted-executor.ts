import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { createAssistantMessageEventStream, normalizeContext, type AssistantMessage, type Context, type Message } from "@earendil-works/pi-ai";
import { VERSION, type AgentSession } from "@earendil-works/pi-coding-agent";
import type { CancellationAction, ExecutionCancellation, ExecutionEvidence, ExecutionHooks, ExecutionInput, ExecutionInputOptions, ExecutionTranscript, HostedExecutor } from "./hosted-executor.ts";
import { loadDurableSdk } from "./hosted-executor-selection.ts";
import { assertHostedAdmission, hostedPersistenceSafe } from "./maintenance.ts";
import type { RetrievedQueue } from "./protocol.ts";

const inputEntry = "harness.hosted-input";
const supportedHooks = new Set(["input", "context", "context_with_system", "tool_call", "tool_result"]);
const unavailable = (capability: string) => new Error(`Pi Durable executor unavailable: ${capability}`);

// The optional peer is absent in native builds. Keep this structural surface scoped to SDK 1.12.0.
type Scope = object;
type Doc<T> = object & { readonly valueType?: T };
type Entry = { id: number; kind: string; model?: readonly Message[]; data?: { messageId?: string } };
type InboxItem = { id: number; mode: "steer" | "followUp"; content: Extract<Message, { role: "user" }>["content"]; entry?: { data?: Entry["data"] } };
type Inbox = { items: InboxItem[] };
type Live = { run?: { taskId: number; first?: number }; runFailure?: { reason: string; detail?: string } };
type Binding = { sessionId: string; cwd: string; writerEpoch: number; provider: string; modelId: string;
  thinkingLevel: AgentSession["thinkingLevel"]; toolset: string };
type Submission = { id: number; type: string; status: string; requestId?: string };
type Change = { type: "entry"; value: Entry } | { type: "submission"; value: Submission }
  | { type: "document"; kind: "change"; record: { kind: string }; value: unknown };
type InputDraft = { type: "input"; content: Extract<Message, { role: "user" }>["content"]; requestId: string;
  entry: { kind: string; data: { messageId?: string } }; whenBusy?: "steer" | "followUp" | "reject"; whenIdle?: "reject" };
interface Tx {
  doc<T>(doc: Doc<T>, conversation?: number): Promise<T>;
  settleSubmission(id: number, settlement: { status: "unanswered"; reason: "aborted" }): void;
}
interface DurableRoot {
  id: number;
  admit(tx: Tx, input: InputDraft): Promise<number>;
  commit<T>(change: (tx: Tx) => Promise<T>, scope: Scope): Promise<T>;
  entries(query: { order: "ascending" }, limit: number, cursor: object | undefined, scope: Scope): Promise<{ items: readonly Entry[]; next?: object }>;
  context(scope: Scope): Promise<{ entries: readonly Entry[]; contributions: readonly (readonly Message[])[]; messages: readonly Message[] }>;
  waitForIdle(scope: Scope): Promise<void>;
}
interface DurableHarness {
  root(scope: Scope, init?: { agent: { model: { provider: string; modelId: string }; cwd: string; instructions: string; thinkingLevel: string } }): Promise<DurableRoot>;
  snapshot<T>(doc: Doc<T>, scope: Scope): Promise<Readonly<T> | undefined>;
  snapshot<T>(doc: Doc<T>, conversationId: number, scope: Scope): Promise<Readonly<T> | undefined>;
  inspect(scope: Scope): Promise<{ scheduling: string; tasks: readonly { record: { id: number; kind: string; owner?: number; conversationId: number } }[]; submissions: readonly Submission[] }>;
  abortTask(taskId: number, scope: Scope): Promise<"marked" | "terminal">;
  abortSubmission(id: number, scope: Scope, conversationId: number): Promise<unknown>;
  waitForTask(taskId: number, scope: Scope): Promise<unknown>;
  observeCommits(observer: { advance(publication: { changes: readonly Change[] }): void; end(): void }): { detach(): void };
  resume(): void;
  close(scope: Scope): Promise<void>;
}

type OpenOptions = {
  session: AgentSession;
  checkpoint: string;
  creating: boolean;
  savedModel?: { provider: string; modelId: string };
  thinkingLevel?: AgentSession["thinkingLevel"];
  writerEpoch(): number | undefined;
  canDispatch(): boolean;
  log(message: string): void;
};

function assertSupportedSession(session: AgentSession) {
  if (VERSION !== "1.0.0" || !hostedPersistenceSafe(session)) throw unavailable(`unsupported native host ABI (Pi ${VERSION})`);
  const loader = session.resourceLoader;
  if (!loader || typeof loader.getExtensions !== "function") throw unavailable("extension inventory is unavailable");
  for (const extension of loader.getExtensions().extensions) {
    for (const hook of extension.handlers.keys()) {
      if (!supportedHooks.has(hook)) throw unavailable(`extension hook ${hook} requires a supported bridge`);
    }
  }
  if (session.extensionRunner.hasHandlers("tool_result") && !session.agent.afterToolCall) throw unavailable("tool result policy is unavailable");
  if (session.extensionRunner.hasHandlers("tool_call") && !session.agent.beforeToolCall) throw unavailable("tool call policy is unavailable");
}

function appendContents(queue: RetrievedQueue, item: InboxItem) {
  const text = typeof item.content === "string" ? item.content : item.content.find(part => part.type === "text")?.text ?? "";
  queue[item.mode === "steer" ? "steering" : "followUp"].push(text);
}

/** Durable owns tasks, admission, queue placement and model history. Pi supplies guarded I/O capabilities. */
export class DurableHostedExecutor implements HostedExecutor {
  readonly transcript: ExecutionTranscript;
  readonly isCompacting = false;
  readonly isBashRunning = false;
  readonly cacheWarming = "idle" as const;
  // Installed runtime upgrades require a separately verified reader/ABI handoff.
  readonly persistenceSafe = false;
  private readonly options: OpenOptions;
  private readonly scope: Scope;
  private readonly binding: Binding;
  private readonly liveDoc: Doc<Live>;
  private readonly inboxDoc: Doc<Inbox>;
  private readonly model: NonNullable<AgentSession["model"]>;
  private readonly tools: ReadonlyMap<string, AgentSession["agent"]["state"]["tools"][number]>;
  private harness?: DurableHarness;
  private root?: DurableRoot;
  private hooks?: ExecutionHooks;
  private evidence?: ExecutionEvidence;
  private observation?: { detach(): void };
  private active?: Live["run"];
  private target = randomUUID();
  private targetFirst?: number;
  private inbox: readonly InboxItem[] = [];
  private readonly awaitingEvidence = new Map<number, string>();
  private readonly lateErrors = new Map<string, (error: string) => void>();
  private admitting = 0;
  private cancelling = false;
  private armed = false;
  private failed = false;
  private recoveredActive = false;

  private constructor(options: OpenOptions, scope: Scope, binding: Binding, model: NonNullable<AgentSession["model"]>, liveDoc: Doc<Live>, inboxDoc: Doc<Inbox>) {
    this.options = options;
    this.scope = scope;
    this.binding = binding;
    this.model = model;
    this.liveDoc = liveDoc;
    this.inboxDoc = inboxDoc;
    this.transcript = { checkpoint: options.checkpoint, messages: [], entries: [], leafId: null, queue: { steering: [], followUp: [] } };
    this.tools = new Map(options.session.agent.state.tools.map(tool => [tool.name, tool]));
  }

  static async open(options: OpenOptions): Promise<DurableHostedExecutor> {
    const { session, checkpoint, creating } = options;
    assertSupportedSession(session);
    const epoch = options.writerEpoch();
    const { savedModel } = options;
    const model = savedModel ? session.modelRuntime.getModel(savedModel.provider, savedModel.modelId) : session.model;
    if (epoch === undefined || !model || (!creating && !savedModel)) throw unavailable("saved writer or model route is unavailable");
    if (String(model.api) === "pi-virtual") throw unavailable("virtual model routing requires a supported bridge");
    if (!session.modelRuntime.getProvider(model.provider)) {
      throw unavailable("saved provider is unavailable");
    }
    if (existsSync(checkpoint) ? creating || !lstatSync(checkpoint).isFile() : !creating) throw unavailable("original checkpoint is unavailable");
    const { sdk, openStorage, context } = await loadDurableSdk();
    const toolset = JSON.stringify(session.agent.state.tools.map(({ name, description, parameters }) => ({ name, description, parameters })));
    const binding = { sessionId: session.sessionId, cwd: session.sessionManager.getCwd(), writerEpoch: epoch,
      provider: model.provider, modelId: model.id, thinkingLevel: options.thinkingLevel ?? session.thinkingLevel, toolset };
    const executor = new DurableHostedExecutor(options, context, binding, model, sdk.LiveDoc, sdk.InboxDoc);
    executor.assertWriter();
    mkdirSync(dirname(checkpoint), { mode: 0o700, recursive: true });
    const registry = sdk.createRegistry();
    registry.install(sdk.defineExtension({ name: "harness-hosted", tools: [...executor.tools.values()].map(tool => sdk.defineTool({
      name: tool.name, description: tool.description, parameters: tool.parameters, callers: ["model"],
      // Omit replay-safe. A tool's external effects may have happened before its result committed.
      execute: (args: Record<string, unknown>, api: { callId: string }, scope: { abortSignal?: AbortSignal }) => executor.executeTool(tool, args, api.callId, scope.abortSignal),
    })) }));
    const bindingDoc: Doc<Partial<Binding>> = sdk.defineDoc({ kind: "harness.hosted-binding", version: 1, scope: "session", initial: () => ({}) });
    const harness: DurableHarness = await sdk.Harness.open(await openStorage(checkpoint), {
      registry,
      models: {
        getAuth: session.modelRuntime.getAuth.bind(session.modelRuntime),
        getModel: (provider: string, id: string) => provider === model.provider && id === model.id ? model : undefined,
        streamSimple: executor.stream.bind(executor),
      },
      settings: { retry: { enabled: false, maxRetries: 0 }, compaction: { enabled: false }, afterFailedRun: "withdraw",
        toolExecution: "sequential", steeringMode: session.steeringMode, followUpMode: session.followUpMode },
      onReport: ({ kind }: { kind: string }) => options.log(`Pi Durable session ${session.sessionId}: ${kind}`),
    }, context);
    executor.harness = harness;
    try {
      const stored = await harness.snapshot(bindingDoc, context);
      if (!creating && (!stored || Object.entries(binding).some(([key, value]) => stored[key as keyof Binding] !== value && key !== "thinkingLevel"))) {
        throw unavailable("checkpoint identity, writer, model or toolset does not match the session");
      }
      if (!creating && stored?.thinkingLevel === undefined) throw unavailable("checkpoint thinking level is missing");
      binding.thinkingLevel = stored?.thinkingLevel ?? binding.thinkingLevel;
      session.agent.state.model = model;
      session.agent.state.thinkingLevel = binding.thinkingLevel;
      const root = await harness.root(context, creating ? { agent: { model: { provider: model.provider, modelId: model.id },
        cwd: binding.cwd, instructions: session.systemPrompt, thinkingLevel: binding.thinkingLevel } } : undefined);
      executor.root = root;
      if (creating) await root.commit(async tx => { executor.assertWriter(); Object.assign(await tx.doc(bindingDoc), binding); }, context);
      // Inspection and exact marking leave scheduling paused. Never call submit(), wait(), or conversation abort here.
      const live = await harness.snapshot(executor.liveDoc, root.id, context);
      executor.recoveredActive = live?.run !== undefined;
      const inspection = await harness.inspect(context);
      if (inspection.scheduling !== "paused") throw unavailable("checkpoint recovery requires a paused scheduler");
      for (const { record } of inspection.tasks) {
        const generation = record.kind === "pi.generation" && record.id === live?.run?.taskId;
        const tool = record.kind === "pi.tool" && live?.run !== undefined && record.owner === live.run.taskId;
        if ((!generation && !tool) || record.conversationId !== root.id) throw unavailable("checkpoint contains unsupported active tasks");
      }
      executor.assertWriter();
      if (live?.run) await harness.abortTask(live.run.taskId, context);
      for (const item of inspection.submissions) {
        if (item.status === "queued") await harness.abortSubmission(item.id, context, root.id);
      }
      // Only terminal bookkeeping is permitted here. No host effect can cross the still-disarmed wrappers.
      if (live?.run) {
        executor.assertWriter();
        harness.resume();
        await root.waitForIdle(context);
      }
      let cursor: object | undefined;
      do {
        const page = await root.entries({ order: "ascending" }, 128, cursor, context);
        for (const entry of page.items) executor.addEntry(entry, false);
        cursor = page.next;
      } while (cursor !== undefined);
      Object.defineProperties(session, {
        isIdle: { configurable: true, get: () => !executor.turnActive },
        isStreaming: { configurable: true, get: () => executor.isStreaming },
      });
      return executor;
    } catch (error) {
      await harness.close(context).catch(() => undefined);
      throw error;
    }
  }

  attach(hooks: ExecutionHooks, evidence?: ExecutionEvidence): void {
    this.hooks = hooks;
    this.evidence = evidence;
    this.observation = this.harness!.observeCommits({
      advance: ({ changes }) => queueMicrotask(() => {
        if (!this.observation || this.hooks?.isClosed()) return;
        try { this.observe(changes); }
        catch { this.failed = true; this.options.log("Pi Durable committed event projection failed"); }
      }),
      end: () => { this.failed = true; },
    });
  }

  private assertWriter() {
    if (this.failed || this.hooks?.isClosed() || !this.options.canDispatch() || this.options.writerEpoch() !== this.binding.writerEpoch) {
      throw new Error("Pi Durable original writer is unavailable");
    }
    assertHostedAdmission(this.options.session);
  }

  private assertEffect(signal?: AbortSignal) {
    this.assertWriter();
    signal?.throwIfAborted();
    if (!this.armed) throw new Error("Pi Durable execution is fenced");
    if (this.options.session.model !== this.model) throw unavailable("the model route changed");
    assertSupportedSession(this.options.session);
  }

  private async checkProvider(signal?: AbortSignal) {
    const runtime = this.options.session.modelRuntime;
    if (runtime.hasConfiguredAuth(this.model.provider)) return;
    if (!await runtime.checkAuth(this.model.provider, { signal })) throw new Error("Pi Durable provider authorization is unavailable");
  }

  private async policy<T>(events: string[], invoke: () => Promise<T>): Promise<T> {
    const runner = this.options.session.extensionRunner;
    let refused = false;
    const off = runner.onError(event => { if (events.includes(event.event)) refused = true; });
    try {
      const result = await invoke();
      if (refused) throw new Error(`Pi Durable ${events[0]} permission check failed`);
      return result;
    } finally { off(); }
  }

  private stream(model: NonNullable<AgentSession["model"]>, request: Context,
    options: Parameters<AgentSession["modelRuntime"]["streamSimple"]>[2]) {
    const output = createAssistantMessageEventStream();
    const session = this.options.session;
    const execute = async () => {
      this.assertEffect(options?.signal);
      if (model !== this.model) throw unavailable("request model differs from the bound model");
      const runner = session.extensionRunner;
      const transformed = runner.hasHandlers("context") || runner.hasHandlers("context_with_system");
      const messages = transformed ? await this.policy(["context", "context_with_system"], async () =>
        session.agent.convertToLlm(await runner.emitContext([...request.messages]))) : request.messages;
      const observed = !transformed && this.awaitingEvidence.size ? await this.requestEvidence(request.messages) : [];
      const runtime = session.modelRuntime;
      const provider = runtime.getProvider(model.provider);
      const auth = await runtime.getAuth(model, { signal: options?.signal }).catch(() => undefined);
      if (!auth || !provider || provider !== runtime.getProvider(model.provider)) throw new Error("Pi Durable provider authorization is unavailable");
      const { transformHeaders, headers, apiKey, env, onPayload, ...settings } = options ?? {};
      if (transformHeaders || headers || apiKey || env) throw unavailable("provider credential overrides require a supported bridge");
      const effectiveModel = auth.auth.baseUrl ? { ...model, baseUrl: auth.auth.baseUrl } : model;
      const transcript = normalizeContext({ ...request, messages: [...messages] });
      // Credential resolution can yield. Keep the writer check at the concrete provider invocation.
      this.assertEffect(options?.signal);
      const stream = provider.streamSimple(effectiveModel, transcript, { ...settings, maxRetries: 0,
        apiKey: auth.auth.apiKey, headers: auth.auth.headers, env: auth.env,
        onPayload: async (payload, selected) => {
          this.assertEffect(options?.signal);
          const result = await onPayload?.(payload, selected);
          this.assertEffect(options?.signal);
          return result;
        } });
      const requestId = randomUUID();
      for await (const event of stream) {
        if (event.type === "done") {
          for (const { entry, messageId, messageIndex } of observed) {
            if (this.awaitingEvidence.delete(entry)) this.evidence?.record(messageId, "modelRequest", { status: "confirmed", requestId, messageIndex });
          }
        }
        if (event.type === "start") this.hooks?.publish({ type: "message_start", message: event.partial });
        else if (event.type !== "done" && event.type !== "error") {
          this.hooks?.publish({ type: "message_update", message: event.partial, assistantMessageEvent: event });
        }
        output.push(event);
      }
    };
    void execute().catch(error => {
      const message: AssistantMessage = { role: "assistant", api: model.api, provider: model.provider, model: model.id,
        content: [], timestamp: Date.now(), stopReason: "error", errorMessage: error instanceof Error ? error.message : "Pi Durable provider request failed",
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
      output.push({ type: "error", reason: "error", error: message });
    });
    return output;
  }

  private async requestEvidence(messages: readonly Message[]) {
    const view = await this.root!.context(this.scope);
    // SDK context or provider transforms can recreate messages. Only object identity is proof here.
    const indices = new Map(messages.map((message, index) => [message, index]));
    return view.entries.flatMap((entry, index) => {
      const messageId = this.awaitingEvidence.get(entry.id);
      const contribution = view.contributions[index]?.[0];
      const messageIndex = contribution ? indices.get(contribution) : undefined;
      return messageId && messageIndex !== undefined ? [{ entry: entry.id, messageId, messageIndex }] : [];
    });
  }

  private async executeTool(tool: AgentSession["agent"]["state"]["tools"][number], args: Record<string, unknown>, callId: string, signal?: AbortSignal) {
    const { session } = this.options;
    const agent = session.agent;
    this.assertEffect(signal);
    if (tool.prepareArguments) throw unavailable("tool argument preparation requires a supported bridge");
    const before = session.extensionRunner.hasHandlers("tool_call")
      ? await this.policy(["tool_call"], () => session.extensionRunner.emitToolCall({ type: "tool_call", toolName: tool.name, toolCallId: callId, input: args }))
      : undefined;
    if (before?.block) return { output: [{ type: "text", text: before.reason ?? "Pi Durable tool permission denied" }],
      isError: true, ...(before.terminate ? { control: { terminate: true } } : {}) };
    this.assertEffect(signal);
    if (this.tools.get(tool.name) !== tool || !agent.state.tools.includes(tool)) throw unavailable("the selected tool changed");
    this.hooks?.publish({ type: "tool_execution_start", toolCallId: callId, toolName: tool.name, args });
    this.assertEffect(signal);
    const result = await tool.execute(callId, args, signal, partialResult => {
      this.hooks?.publish({ type: "tool_execution_update", toolCallId: callId, toolName: tool.name, args, partialResult });
    });
    const after = session.extensionRunner.hasHandlers("tool_result")
      ? await this.policy(["tool_result"], () => session.extensionRunner.emitToolResult({ type: "tool_result", toolName: tool.name,
        toolCallId: callId, input: args, content: result.content, details: result.details, isError: result.isError ?? false }))
      : undefined;
    return { output: after?.content ?? result.content, details: after?.details ?? result.details, isError: after?.isError ?? result.isError ?? false };
  }

  private addEntry(entry: Entry, publish: boolean): void {
    for (const message of entry.model ?? []) {
      if (message.role === "system") continue;
      const id = String(entry.id);
      const row = { type: "message" as const, id, parentId: this.transcript.leafId,
        timestamp: new Date(message.timestamp ?? 0).toISOString(), message };
      this.transcript.messages.push(message);
      this.transcript.entries.push(row);
      this.transcript.leafId = id;
      // Pi's supported hooks can read session history. Their manager is in-memory and is not the checkpoint writer.
      this.options.session.sessionManager.appendMessage(message);
      if (!publish) continue;
      if (entry.kind === inputEntry && entry.data?.messageId) {
        this.evidence?.record(entry.data.messageId, "history", { status: "confirmed", entryId: id });
        if (!this.options.session.extensionRunner.hasHandlers("context") && !this.options.session.extensionRunner.hasHandlers("context_with_system")) {
          this.awaitingEvidence.set(entry.id, entry.data.messageId);
        }
      }
      if (message.role === "toolResult") this.hooks?.publish({ type: "tool_execution_end", toolCallId: message.toolCallId,
        toolName: message.toolName, result: { content: message.content, details: message.details }, isError: message.isError });
      this.hooks?.publish({ type: "message_end", message });
      this.hooks?.publish({ type: "entry_appended", entry: row });
    }
  }

  private observe(changes: readonly Change[]) {
    const live = changes.find(change => change.type === "document" && change.kind === "change" && change.record.kind === "pi.live");
    const inbox = changes.find(change => change.type === "document" && change.kind === "change" && change.record.kind === "pi.inbox");
    for (const change of changes) {
      if (change.type !== "submission" || !change.value.requestId || !this.lateErrors.has(change.value.requestId)) continue;
      if (change.value.status === "queued" || change.value.status === "placed") {
        const messageId = change.value.requestId;
        this.evidence?.record(messageId, "handedToPi", { status: "confirmed", at: new Date().toISOString() });
        if (change.value.status === "queued") this.evidence?.queued(messageId);
      }
    }
    if (live?.type === "document") {
      const next = live.value as Live;
      if (this.active && (next.run === undefined || next.run.first !== this.targetFirst)) {
        this.target = randomUUID();
        this.active = undefined;
        this.targetFirst = undefined;
        this.awaitingEvidence.clear();
        this.hooks?.publish({ type: "agent_end", messages: [] });
        this.hooks?.publish({ type: "agent_settled", runId: this.target });
      }
      if (next.run && !this.active) {
        this.target = randomUUID();
        this.targetFirst = next.run.first;
        this.active = next.run;
        this.hooks?.publish({ type: "agent_start", runId: this.target });
      }
      this.active = next.run;
    }
    for (const change of changes) {
      if (change.type === "entry") this.addEntry(change.value, true);
      if (change.type === "submission" && change.value.requestId && ["done", "unanswered"].includes(change.value.status)) {
        const callback = this.lateErrors.get(change.value.requestId);
        const result = change.value as Submission & { reason?: string; detail?: string };
        if (result.status === "unanswered" && result.reason !== "aborted") callback?.(result.detail ?? result.reason ?? "Pi Durable input was unanswered");
        this.lateErrors.delete(change.value.requestId);
      }
    }
    if (inbox?.type === "document") {
      this.inbox = (inbox.value as Inbox).items;
      const queue: RetrievedQueue = { steering: [], followUp: [] };
      for (const item of this.inbox) appendContents(queue, item);
      this.transcript.queue = queue;
      this.hooks?.publish({ type: "queue_update", ...queue, queuedMessageIds: this.queuedMessageIds() });
    }
    this.hooks?.activity();
  }

  get runId() { return this.target; }
  get isStreaming() { return this.active !== undefined; }
  get turnActive() { return this.isStreaming || this.admitting > 0 || this.cancelling; }
  get recoveryTargetBusy() { return this.turnActive || this.recoveredActive; }
  get hasPendingWork() { return this.turnActive || this.inbox.length > 0; }
  queuedMessageIds(): string[] {
    return this.inbox.flatMap(item => item.entry?.data?.messageId ? [item.entry.data.messageId] : []);
  }
  matchesRunTarget(expected: string) { return this.target === expected && (this.isStreaming || !this.turnActive); }
  matchesCancellationTarget(action: CancellationAction, expected: string) {
    return (action === "abort" || action === "dequeue" || action === "abort_and_dequeue") && this.matchesRunTarget(expected);
  }

  async submit(kind: ExecutionInput, message: string, options: ExecutionInputOptions, messageId: string | undefined, onLateError: (error: string) => void) {
    this.assertWriter();
    assertSupportedSession(this.options.session);
    if (options.expectedRunId !== undefined && !this.matchesRunTarget(options.expectedRunId)) throw new Error("Remote run changed; hosted input skipped");
    const runner = this.options.session.extensionRunner;
    if (message.startsWith("/")) throw unavailable("slash commands require a supported bridge");
    if (options.images?.length) throw unavailable("image input requires a supported bridge");
    const behavior = kind === "follow_up" ? "followUp" : kind === "steer" ? "steer" : options.streamingBehavior;
    const active = this.turnActive;
    if (this.cancelling || (active && !behavior)) throw new Error("Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message.");
    const target = this.target;
    const first = this.active?.first;
    this.admitting++;
    this.hooks?.activity();
    const root = this.root!;
    const requestId = messageId ?? randomUUID();
    try {
      const input = await this.policy(["input", "send_user_message", "send_message"], () =>
        runner.emitInput(message, undefined, "rpc", active ? behavior : undefined));
      this.assertWriter();
      if (input.action === "handled") return "handled";
      if (input.action === "transform" && input.images?.length) throw unavailable("extension image input requires a supported bridge");
      await this.checkProvider();
      const text = input.action === "transform" ? input.text : message;
      let queued = false;
      this.lateErrors.set(requestId, onLateError);
      await root.commit(async tx => {
        const live = await tx.doc(this.liveDoc, root.id);
        this.assertWriter();
        if (this.cancelling || ((options.expectedRunId !== undefined || (active && behavior === "steer")) &&
          (target !== this.target || live.run?.first !== first))) {
          throw new Error("Remote run changed; hosted input skipped");
        }
        if (kind === "follow_up" && !live.run) throw unavailable("idle follow-up requires a supported queue bridge");
        queued = !!live.run;
        // admit() can resume the SDK. Recovery and permission checks have already completed.
        this.armed = true;
        await root.admit(tx, { type: "input", content: [{ type: "text", text }], requestId,
          entry: { kind: inputEntry, data: messageId === undefined ? {} : { messageId } }, whenBusy: behavior ?? "reject",
          ...(active && behavior === "steer" ? { whenIdle: "reject" } : {}) });
        this.assertWriter();
      }, this.scope);
      this.assertWriter();
      this.recoveredActive = false;
      return queued ? "queued" : "started";
    } catch (error) {
      this.lateErrors.delete(requestId);
      throw error;
    } finally {
      this.admitting--;
      this.hooks?.activity();
    }
  }

  async cancel(action: CancellationAction, expected: string): Promise<ExecutionCancellation> {
    this.assertWriter();
    if (!this.matchesCancellationTarget(action, expected)) throw new Error("Remote run changed; cancellation skipped");
    const active = this.active;
    this.cancelling = true;
    try {
      const queue = action === "abort" ? undefined : await this.withdrawQueue(expected, active?.first);
      if (action !== "dequeue" && active) {
        // Mark the exact SDK task. Never run a session-wide abort against a replacement run.
        const live = await this.harness!.snapshot(this.liveDoc, this.root!.id, this.scope);
        this.assertWriter();
        if (!live?.run || this.target !== expected || live.run.first !== active.first) return { status: "accepted", queue };
        const result = await this.harness!.abortTask(live.run.taskId, this.scope);
        if (result === "marked") {
          await this.harness!.waitForTask(live.run.taskId, this.scope);
          return { status: "terminated", queue };
        }
      }
      return { status: "accepted", queue };
    } finally {
      this.cancelling = false;
      this.hooks?.activity();
    }
  }

  private withdrawQueue(expected?: string, first?: number): Promise<RetrievedQueue> {
    const root = this.root!;
    return root.commit(async tx => {
      const live = await tx.doc(this.liveDoc, root.id);
      const inbox = await tx.doc(this.inboxDoc, root.id);
      if (expected !== undefined) {
        this.assertWriter();
        if (this.target !== expected || live.run?.first !== first) throw new Error("Remote run changed; cancellation skipped");
      }
      const queue: RetrievedQueue = { steering: [], followUp: [] };
      for (const item of inbox.items) {
        appendContents(queue, item);
        tx.settleSubmission(item.id, { status: "unanswered", reason: "aborted" });
      }
      inbox.items.splice(0);
      return queue;
    }, this.scope);
  }

  async abort(): Promise<void> {
    this.armed = false;
    if (!this.harness || !this.root) return;
    const active = await this.harness.snapshot(this.liveDoc, this.root.id, this.scope);
    if (active?.run) await this.harness.abortTask(active.run.taskId, this.scope);
    await this.withdrawQueue();
    if (active?.run) await this.root.waitForIdle(this.scope);
  }

  async compact(): Promise<never> { throw unavailable("compaction requires a supported bridge"); }
  async bash(): Promise<never> { throw unavailable("interactive bash requires a supported bridge"); }
  shutdownExtensions(): undefined { return undefined; }
  detach(): void { this.observation?.detach(); this.observation = undefined; }
  async dispose(): Promise<void> {
    this.armed = false;
    try { await this.harness?.close(this.scope); }
    finally { this.options.session.dispose(); }
  }
}
