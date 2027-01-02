import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { createAssistantMessageEventStream, normalizeContext, type AssistantMessage, type Context, type Message } from "@earendil-works/pi-ai";
import { toToolDeclaration } from "@earendil-works/pi-ai/utils/transcript";
import { VERSION, type AgentSession, type BuildSystemPromptOptions } from "@earendil-works/pi-coding-agent";
import type { CancellationAction, ExecutionCancellation, ExecutionEvidence, ExecutionHooks, ExecutionInput, ExecutionInputOptions, ExecutionTranscript, HostedExecutor } from "./hosted-executor.ts";
import { loadDurableSdk } from "./hosted-executor-selection.ts";
import { assertHostedAdmission, hostedPersistenceSafe } from "./maintenance.ts";
import type { RetrievedQueue } from "./protocol.ts";

const inputEntry = "harness.hosted-input";
const thinkingEntry = "harness.thinking-level";
const modelEntry = "harness.model";
const effectFenced = "harness.hosted-tool-fenced";
const abortMessage = "This operation was aborted"; // Node's AbortController.abort() default, also used by native Pi.
const fencedTool = { isError: true, diagnostics: [{ severity: "error" as const, code: effectFenced, message: "Hosted tool execution was cancelled before invocation" }] };
const supportedHooks = new Set(["input", "context", "context_with_system", "tool_call", "tool_result", "agent_settled"]);
const unavailable = (capability: string) => new Error(`Pi Durable executor unavailable: ${capability}`);

// The optional peer is absent in native builds. Keep this structural surface scoped to SDK 1.12.0.
type Scope = object;
type Doc<T> = object & { readonly valueType?: T };
type EntryData = { messageId?: string; timestamp?: number; initialModelChange?: true; diagnostics?: readonly { code?: string }[] };
type Entry = { id: number; kind: string; model?: readonly Message[]; data?: EntryData };
type SystemMessage = Extract<Message, { role: "system" }>;
type InboxItem = { id: number; mode: "steer" | "followUp"; content: Extract<Message, { role: "user" }>["content"]; entry?: { data?: Entry["data"] } };
type Inbox = { items: InboxItem[] };
type Live = { run?: { taskId: number; first?: number }; runFailure?: { reason: string; detail?: string } };
type ActiveRun = NonNullable<Live["run"]> & { effects: AbortController; messageOffset: number; assistantStarted: boolean };
type RequestEdit = { omit: true } | { append: AssistantMessage[] };
type Binding = { sessionId: string; cwd: string; writerEpoch: number; provider: string; modelId: string;
  thinkingLevel: AgentSession["thinkingLevel"]; toolset: string; promptSections?: Record<string, string>; declarations?: string; modelSelectedAt?: number };
type Submission = { id: number; type: string; status: string; requestId?: string };
type ToolEventFields = { structuredContent?: unknown; terminate?: boolean };
type Change = { type: "entry"; value: Entry } | { type: "submission"; value: Submission }
  | { type: "task"; value: { id: number; kind: string; state: { status: string; outcome?: { status: string; result?: { entryId?: number } } } } }
  | { type: "document"; kind: "change"; record: { kind: string }; value: unknown };
type InputDraft = { type: "input"; content: Extract<Message, { role: "user" }>["content"]; requestId: string;
  entry: { kind: string; data: EntryData }; whenBusy?: "steer" | "followUp" | "reject"; whenIdle?: "reject" };
type RequestMatch = { entry: number; messageId: string; messageIndex: number };
type InputHookScope = { open: boolean; message?: { text: string; kind: "steer" | "follow_up" } };
interface Tx {
  doc<T>(doc: Doc<T>, conversation?: number): Promise<T>;
  appendEntry(conversationId: number, entry: Omit<Entry, "id">): Promise<Entry>;
  createSubmission(draft: { conversationId: number; type: "input"; status: "queued"; requestId: string }): Promise<Submission>;
  settleSubmission(id: number, settlement: { status: "unanswered"; reason: "aborted" }): void;
}
interface DurableRoot {
  id: number;
  admit(tx: Tx, input: InputDraft): Promise<number>;
  commit<T>(change: (tx: Tx) => Promise<T>, scope: Scope): Promise<T>;
  entries(query: { order: "ascending" }, limit: number, cursor: object | undefined, scope: Scope): Promise<{ items: readonly Entry[]; next?: object }>;
  waitForIdle(scope: Scope): Promise<void>;
}
interface DurableHarness {
  root(scope: Scope, init?: { agent: { model: { provider: string; modelId: string }; cwd: string; thinkingLevel: string } }): Promise<DurableRoot>;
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

function nativePromptSections(session: AgentSession): Record<string, string> {
  // Pi 1.0.0's preparation applies the same loadout and section builder as a native prompt.
  const host = session as unknown as { _preparePromptAndToolLoadout?: (options: BuildSystemPromptOptions, messages: []) => SystemMessage | undefined };
  const ctx = session.extensionRunner.createCommandContext();
  if (typeof host._preparePromptAndToolLoadout !== "function" || typeof ctx.getSystemPromptOptions !== "function") {
    throw unavailable("native structured prompt preparation is unavailable");
  }
  const sections = host._preparePromptAndToolLoadout(structuredClone(ctx.getSystemPromptOptions()), [])?.sections;
  if (!sections || Object.values(sections).some(value => typeof value !== "string")) throw unavailable("native prompt sections are unavailable");
  return sections as Record<string, string>;
}

function hostedModelMessage(message: Message): Message {
  if (message.role !== "toolResult" || !("durationMs" in message)) return message;
  const { durationMs: _duration, ...result } = message;
  return result;
}

function hasOnlyInterruptionDiagnostic(entry: Entry) {
  const [message] = entry.model ?? [];
  const diagnostics = entry.data?.diagnostics;
  if (entry.kind !== "pi.tool-result" || entry.model?.length !== 1 || message?.role !== "toolResult" || !message.isError ||
      message.content.length !== 1 || message.content[0]?.type !== "text" || message.details !== undefined || message.usage !== undefined ||
      message.nestedCalls !== undefined ||
      diagnostics?.length !== 1) return false;
  const code = diagnostics[0]?.code;
  return code === "aborted" || code === "interrupted" || code === "abandoned" || code === effectFenced;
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
  private readonly pendingToolEvents = new Map<number, ToolEventFields>();
  private harness?: DurableHarness;
  private root?: DurableRoot;
  private hooks?: ExecutionHooks;
  private evidence?: ExecutionEvidence;
  private observation?: { detach(): void };
  private active?: ActiveRun;
  private target = randomUUID();
  private inbox: readonly InboxItem[] = [];
  private readonly awaitingEvidence = new Map<number, string>();
  private readonly requestMatches = new WeakMap<Message, { entry: number; messageId: string }>();
  private readonly requestEdits = new Map<number, RequestEdit>();
  private lastRequestEntry?: number;
  private readonly inputHook = new AsyncLocalStorage<InputHookScope>();
  private readonly lateErrors = new Map<string, (error: string) => void>();
  private admitting = 0;
  private cancelling = false;
  private armed = false;
  private failed = false;
  private recoveredActive = false;
  private initialSystem?: Entry;
  private settling?: Promise<void>;
  private readonly idleWaiters = new Set<() => void>();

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
    const promptSections = creating ? nativePromptSections(session) : undefined;
    const declarations = session.agent.state.tools.map(toToolDeclaration);
    const toolset = JSON.stringify(session.agent.state.tools.map(({ name, description, parameters }) => ({ name, description, parameters })));
    const binding: Binding = { sessionId: session.sessionId, cwd: session.sessionManager.getCwd(), writerEpoch: epoch,
      provider: model.provider, modelId: model.id, thinkingLevel: options.thinkingLevel ?? session.thinkingLevel, toolset };
    const executor = new DurableHostedExecutor(options, context, binding, model, sdk.LiveDoc, sdk.InboxDoc);
    executor.assertWriter();
    mkdirSync(dirname(checkpoint), { mode: 0o700, recursive: true });
    const registry = sdk.createRegistry();
    const bindingDoc: Doc<Partial<Binding>> = sdk.defineDoc({ kind: "harness.hosted-binding", version: 1, scope: "session", initial: () => ({}) });
    const harness: DurableHarness = await sdk.Harness.open(await openStorage(checkpoint), {
      registry,
      models: {
        getAuth: session.modelRuntime.getAuth.bind(session.modelRuntime),
        getModel: (provider: string, id: string) => provider === model.provider && id === model.id ? model : undefined,
        streamSimple: executor.stream.bind(executor),
      },
      settings: () => ({ retry: { enabled: false, maxRetries: 0 }, compaction: { enabled: false },
        // A scoped abort by itself leaves the follow-up queue intact.
        afterFailedRun: executor.active?.effects.signal.aborted ? "keep" : "withdraw",
        toolExecution: "sequential", steeringMode: session.steeringMode, followUpMode: session.followUpMode }),
      onReport: ({ kind }: { kind: string }) => options.log(`Pi Durable session ${session.sessionId}: ${kind}`),
    }, context);
    executor.harness = harness;
    try {
      const stored = await harness.snapshot(bindingDoc, context);
      if (!creating && (!stored || Object.entries(binding).some(([key, value]) => stored[key as keyof Binding] !== value && key !== "thinkingLevel"))) {
        throw unavailable("checkpoint identity, writer, model or toolset does not match the session");
      }
      if (!creating && stored?.thinkingLevel === undefined) throw unavailable("checkpoint thinking level is missing");
      const persistedSections = stored?.promptSections ?? promptSections;
      const serializedDeclarations = JSON.stringify(declarations);
      if (persistedSections) {
        if (!creating && stored?.declarations !== serializedDeclarations) throw unavailable("checkpoint tool declarations do not match the session");
        binding.promptSections = persistedSections;
        binding.declarations = serializedDeclarations;
      }
      // Match Pi's setup-only lifetime. The bound route persists even before a conversation exists.
      const modelSelectedAt = creating ? Date.now() : stored?.modelSelectedAt;
      if (modelSelectedAt !== undefined) binding.modelSelectedAt = modelSelectedAt;
      registry.install(sdk.defineExtension({ name: "harness-hosted", hooks: [sdk.hook(sdk.GenerationTask, {
        beforeRequest: executor.linkRequest.bind(executor),
      })], sections: Object.entries(persistedSections ?? {}).map(([key, text]) => ({ key, tag: false, render: () => text })),
      tools: [...executor.tools.values()].map(tool => sdk.defineTool({
        name: tool.name, description: tool.description, parameters: tool.parameters, callers: ["model"],
        ...(persistedSections && tool.constrainedSampling !== undefined && { constrainedSampling: tool.constrainedSampling }),
        // Omit replay-safe. A tool's external effects may have happened before its result committed.
        execute: (args: Record<string, unknown>, api: { callId: string; taskId: number }, scope: { abortSignal?: AbortSignal }) =>
          executor.executeTool(tool, args, api, scope.abortSignal),
      })) }));
      binding.thinkingLevel = stored?.thinkingLevel ?? binding.thinkingLevel;
      session.agent.state.model = model;
      session.agent.state.thinkingLevel = binding.thinkingLevel;
      const root = await harness.root(context, creating ? { agent: { model: { provider: model.provider, modelId: model.id },
        cwd: binding.cwd, thinkingLevel: binding.thinkingLevel } } : undefined);
      executor.root = root;
      if (creating) await root.commit(async tx => {
        executor.assertWriter();
        Object.assign(await tx.doc(bindingDoc), binding);
        const timestamp = Date.now();
        await tx.appendEntry(root.id, { kind: thinkingEntry, data: { timestamp } });
        await tx.appendEntry(root.id, { kind: "pi.system", model: [{ role: "system", content: "", sections: promptSections, timestamp,
          ...(declarations.length && { toolsAdded: declarations }) }] });
        executor.assertWriter();
      }, context);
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
      if (creating) executor.appendInitialModelChange();
      Object.defineProperties(session, {
        isIdle: { configurable: true, get: () => !executor.turnActive },
        isStreaming: { configurable: true, get: () => executor.isStreaming },
        waitForIdle: { configurable: true, value: () => executor.waitForIdle() },
        sendUserMessage: { configurable: true, value: executor.stageExtensionInput.bind(executor) },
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

  private assertEffect(run: ActiveRun | undefined, signal?: AbortSignal) {
    this.assertWriter();
    signal?.throwIfAborted();
    if (!this.armed || !run || this.active !== run) throw new Error("Pi Durable execution is fenced");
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
    const run = this.active;
    const taskId = run?.taskId;
    const signal = this.effectSignal(run, options?.signal);
    const execute = async () => {
      this.assertEffect(run, options?.signal);
      if (model !== this.model) throw unavailable("request model differs from the bound model");
      const runner = session.extensionRunner;
      const transformed = runner.hasHandlers("context") || runner.hasHandlers("context_with_system");
      const context = transformed ? await this.policy(["context", "context_with_system"], () =>
        runner.emitContext([...request.messages])) : request.messages;
      // Pi applies the host image policy during conversion even without context hooks.
      const messages = await session.agent.convertToLlm(context);
      this.assertEffect(run, options?.signal);
      const runtime = session.modelRuntime;
      const provider = runtime.getProvider(model.provider);
      // Let real auth observe the cancelled operation. The SDK task's own signal remains available to commit the error.
      const auth = await runtime.getAuth(model, { signal }).catch(error => {
        if (signal?.aborted && error === signal.reason) throw error;
        return undefined;
      });
      if (!auth || !provider || provider !== runtime.getProvider(model.provider)) throw new Error("Pi Durable provider authorization is unavailable");
      const { transformHeaders, headers, apiKey, env, onPayload, ...settings } = options ?? {};
      if (transformHeaders || headers || apiKey || env) throw unavailable("provider credential overrides require a supported bridge");
      const effectiveModel = auth.auth.baseUrl ? { ...model, baseUrl: auth.auth.baseUrl } : model;
      const transcript = normalizeContext({ ...request, messages: messages.map(hostedModelMessage) });
      const observed: RequestMatch[] = [];
      if (!transformed && this.awaitingEvidence.size) {
        for (let messageIndex = transcript.messages.length - 1; messageIndex >= 0 && observed.length < this.awaitingEvidence.size; messageIndex--) {
          const match = this.requestMatches.get(transcript.messages[messageIndex]!);
          if (match && this.awaitingEvidence.has(match.entry)) observed.push({ ...match, messageIndex });
        }
      }
      // Credential resolution can yield. Keep the writer check at the concrete provider invocation.
      this.assertEffect(run, signal);
      const stream = provider.streamSimple(effectiveModel, transcript, { ...settings, signal, maxRetries: 0,
        apiKey: auth.auth.apiKey, headers: auth.auth.headers, env: auth.env,
        onPayload: async (payload, selected) => {
          this.assertEffect(run, signal);
          const result = await onPayload?.(payload, selected);
          this.assertEffect(run, signal);
          return result;
        } });
      const requestId = randomUUID();
      for await (const event of stream) {
        if (event.type === "done") {
          this.assertWriter();
          for (const { entry, messageId, messageIndex } of observed) {
            if (this.awaitingEvidence.delete(entry)) this.evidence?.record(messageId, "modelRequest", { status: "confirmed", requestId, messageIndex });
          }
        }
        if (run && this.active === run && run.taskId === taskId && !this.hooks?.isClosed()) {
          if (event.type === "start" && !run.assistantStarted) {
            run.assistantStarted = true;
            this.hooks?.publish({ type: "message_start", message: event.partial });
          } else if (run.assistantStarted && event.type !== "start" && event.type !== "done" && event.type !== "error") {
            this.hooks?.publish({ type: "message_update", message: event.partial, assistantMessageEvent: event });
          }
        }
        output.push(event);
      }
    };
    void execute().catch(error => {
      // Match Pi's lazy stream setup error as serialized in history and later requests.
      const message: AssistantMessage = { role: "assistant", content: [], api: model.api, provider: model.provider, model: model.id,
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: "error", errorMessage: error instanceof Error ? error.message : "Pi Durable provider request failed", timestamp: Date.now() };
      output.push({ type: "error", reason: "error", error: message });
    });
    return output;
  }

  private effectSignal(run: ActiveRun | undefined, sdkSignal?: AbortSignal) {
    return run && sdkSignal ? AbortSignal.any([run.effects.signal, sdkSignal]) : run?.effects.signal ?? sdkSignal;
  }

  private async linkRequest(request: { messages: readonly Message[] }, api: { taskId: number; entry(id: number, scope: Scope): Promise<Entry | undefined> }, scope: Scope) {
    if (api.taskId !== this.active?.taskId) throw unavailable("provider request target changed");
    // SDK 1.12 serves hook entry reads from the same retained range used to build the request.
    // Only the original message object can match at the provider boundary.
    for (const [entry, messageId] of this.awaitingEvidence) {
      const message = (await api.entry(entry, scope))?.model?.[0];
      if (message?.role === "user") this.requestMatches.set(message, { entry, messageId });
    }
    if (!this.requestEdits.size) return;
    const edits = new Map<Message, RequestEdit>();
    for (const [id, edit] of this.requestEdits) {
      const message = (await api.entry(id, scope))?.model?.[0];
      if (message) edits.set(message, edit);
    }
    const messages: Message[] = [];
    for (const message of request.messages) {
      const edit = edits.get(message);
      if (edit && "omit" in edit) continue;
      messages.push(message);
      if (edit) messages.push(...edit.append);
    }
    return { messages };
  }

  private async executeTool(tool: AgentSession["agent"]["state"]["tools"][number], args: Record<string, unknown>,
    { callId, taskId }: { callId: string; taskId: number }, sdkSignal?: AbortSignal) {
    const { session } = this.options;
    const agent = session.agent;
    // The supported scheduler has one generation and joins its owned tool tasks before replacing it.
    const run = this.active;
    const signal = this.effectSignal(run, sdkSignal);
    this.assertEffect(run, sdkSignal);
    if (signal?.aborted) return fencedTool;
    if (tool.prepareArguments) throw unavailable("tool argument preparation requires a supported bridge");
    const before = session.extensionRunner.hasHandlers("tool_call")
      ? await this.policy(["tool_call"], () => session.extensionRunner.emitToolCall({ type: "tool_call", toolName: tool.name, toolCallId: callId, input: args }))
      : undefined;
    this.assertEffect(run, sdkSignal);
    if (signal?.aborted) return fencedTool;
    if (!before?.block && (this.tools.get(tool.name) !== tool || !agent.state.tools.includes(tool))) throw unavailable("the selected tool changed");
    this.hooks?.publish({ type: "tool_execution_start", toolCallId: callId, toolName: tool.name, args });
    this.assertEffect(run, sdkSignal);
    if (signal?.aborted) return fencedTool;
    if (before?.block) {
      const terminate = before.terminate === true;
      if (terminate) this.pendingToolEvents.set(taskId, { terminate });
      return { output: [{ type: "text", text: before.reason || "Tool execution was blocked" }], details: {},
        isError: true, ...(terminate && { control: { terminate } }) };
    }
    let result: Awaited<ReturnType<typeof tool.execute>>;
    try {
      result = await tool.execute(callId, args, signal, partialResult => {
        this.hooks?.publish({ type: "tool_execution_update", toolCallId: callId, toolName: tool.name, args, partialResult });
      });
    } catch (error) {
      if (sdkSignal?.aborted) throw error;
      // Pi turns an invoked tool's exception into a result before any optional hook runs.
      result = { content: [{ type: "text" as const, text: error instanceof Error ? error.message : String(error) }], details: {}, isError: true };
    }
    this.assertEffect(run, sdkSignal);
    const after = session.extensionRunner.hasHandlers("tool_result")
      ? await this.policy(["tool_result"], () => session.extensionRunner.emitToolResult({ type: "tool_result", toolName: tool.name,
        toolCallId: callId, input: args, content: result.content, details: result.details, usage: result.usage,
        ...(result.structuredContent !== undefined && { structuredContent: result.structuredContent }), isError: result.isError ?? false }))
      : undefined;
    this.assertEffect(run, sdkSignal);
    const usage = after?.usage ?? result.usage;
    // A hook replacing content may intentionally clear the structured value. Pi exposes it only on the live event.
    const structuredContent = after ? after.structuredContent : result.structuredContent;
    if (structuredContent !== undefined || result.terminate !== undefined) {
      this.pendingToolEvents.set(taskId, { structuredContent, terminate: result.terminate });
    }
    return { output: after?.content ?? result.content, details: after?.details ?? result.details,
      ...(usage && { usage }), isError: after?.isError ?? result.isError ?? false,
      ...(result.terminate === true && { control: { terminate: true } }) };
  }

  private addEntry(entry: Entry, publish: boolean, toolFields?: ToolEventFields): void {
    if (this.binding.modelSelectedAt !== undefined && this.transcript.messages.length === 0) {
      if (entry.kind === "pi.system") {
        this.initialSystem = entry;
        return;
      }
      if (entry.kind === inputEntry && this.initialSystem) {
        if (entry.data?.initialModelChange && !this.options.creating) this.appendInitialModelChange();
        this.appendMessages(this.initialSystem, publish);
        this.initialSystem = undefined;
      }
    }
    if (entry.kind === thinkingEntry || entry.kind === modelEntry) {
      const id = String(entry.id);
      const fields = { id, parentId: this.transcript.leafId, timestamp: new Date(entry.data?.timestamp ?? 0).toISOString() };
      const row = entry.kind === thinkingEntry
        ? { type: "thinking_level_change" as const, ...fields, thinkingLevel: this.binding.thinkingLevel }
        : { type: "model_change" as const, ...fields, provider: this.binding.provider, modelId: this.binding.modelId };
      this.transcript.entries.push(row);
      this.transcript.leafId = id;
      return;
    }
    this.appendMessages(entry, publish, toolFields);
  }

  private appendInitialModelChange(): void {
    const timestamp = this.binding.modelSelectedAt;
    if (timestamp === undefined) return;
    // This virtual entry belongs to the session and has a stable ID once its first input commits.
    const id = "initial-model";
    this.transcript.entries.push({ type: "model_change", id, parentId: this.transcript.leafId, timestamp: new Date(timestamp).toISOString(),
      provider: this.binding.provider, modelId: this.binding.modelId });
    this.transcript.leafId = id;
  }

  private appendMessages(entry: Entry, publish: boolean, toolFields?: ToolEventFields): void {
    if (hasOnlyInterruptionDiagnostic(entry)) {
      this.requestEdits.set(entry.id, { omit: true });
      return;
    }
    const manager = this.options.session.sessionManager;
    for (const original of entry.model ?? []) {
      const message = hostedModelMessage(original);
      if (message.role !== "assistant" || !["error", "aborted", "deferred"].includes(message.stopReason)) {
        this.lastRequestEntry = entry.id;
      } else if (message.stopReason === "error" && message.errorMessage === abortMessage && message.content.length === 0 &&
          message.usage.totalTokens === 0 && this.lastRequestEntry !== undefined) {
        // Durable excludes failed assistant messages from model context. Native carries the committed cancellation error forward.
        const edit = this.requestEdits.get(this.lastRequestEntry);
        if (edit && "append" in edit) edit.append.push(message);
        else this.requestEdits.set(this.lastRequestEntry, { append: [message] });
      }
      const id = String(entry.id);
      const row = { type: "message" as const, id, parentId: this.transcript.leafId,
        timestamp: new Date(message.timestamp ?? 0).toISOString(), message };
      this.transcript.messages.push(message);
      this.transcript.entries.push(row);
      this.transcript.leafId = id;
      // Pi's supported hooks can read session history. Their manager is in-memory and is not the checkpoint writer.
      manager.appendMessage(message);
      if (!publish) continue;
      if (entry.kind === inputEntry && entry.data?.messageId) {
        this.evidence?.record(entry.data.messageId, "history", { status: "confirmed", entryId: id });
        if (!this.options.session.extensionRunner.hasHandlers("context") && !this.options.session.extensionRunner.hasHandlers("context_with_system")) {
          this.awaitingEvidence.set(entry.id, entry.data.messageId);
        }
      }
      if (message.role === "toolResult") this.hooks?.publish({ type: "tool_execution_end", toolCallId: message.toolCallId,
        toolName: message.toolName, result: { content: message.content, details: message.details, ...(message.usage && { usage: message.usage }), ...toolFields }, isError: message.isError,
        ...(original.role === "toolResult" && "durationMs" in original && typeof original.durationMs === "number" && { durationMs: original.durationMs }) });
      if (message.role === "assistant" && this.active?.assistantStarted) this.active.assistantStarted = false;
      else this.hooks?.publish({ type: "message_start", message });
      this.hooks?.publish({ type: "message_end", message });
      this.hooks?.publish({ type: "entry_appended", entry: row });
    }
  }

  private observe(changes: readonly Change[]) {
    const live = changes.find(change => change.type === "document" && change.kind === "change" && change.record.kind === "pi.live");
    const inbox = changes.find(change => change.type === "document" && change.kind === "change" && change.record.kind === "pi.inbox");
    // Join only completed tasks to their own committed entries, independent of publication order or reused call IDs.
    const toolEvents = new Map<number, ToolEventFields>();
    const entries: Entry[] = [];
    for (const change of changes) {
      if (change.type === "entry") entries.push(change.value);
      if (change.type === "task" && change.value.kind === "pi.tool" && change.value.state.status === "terminal") {
        const fields = this.pendingToolEvents.get(change.value.id);
        this.pendingToolEvents.delete(change.value.id);
        const outcome = change.value.state.outcome;
        if (fields && outcome?.status === "completed" && outcome.result?.entryId !== undefined) {
          toolEvents.set(outcome.result.entryId, fields);
        }
      }
      if (change.type !== "submission" || !change.value.requestId || !this.lateErrors.has(change.value.requestId)) continue;
      if (change.value.status === "queued") this.evidence?.queued(change.value.requestId);
    }
    const next = live?.type === "document" ? (live.value as Live).run : this.active;
    const active = this.active;
    // A post-tool continuation takes a new SDK task ID while retaining the run's first entry.
    const ending = active && (!next || (next.taskId !== active.taskId &&
      (active.first === undefined || next.first !== active.first))) ? active : undefined;
    const cancelled = ending?.effects.signal.aborted ?? false;
    const settled = ending !== undefined && next === undefined;
    const handoff = ending !== undefined && next !== undefined;
    const start = (run: NonNullable<Live["run"]>, previous?: ActiveRun) => {
      this.target = randomUUID();
      this.active = { ...run, effects: new AbortController(),
        messageOffset: previous?.messageOffset ?? this.transcript.messages.length, assistantStarted: false };
      if (previous) this.awaitingEvidence.clear();
      else this.hooks?.publish({ type: "agent_start", runId: this.target });
    };
    const end = (run: ActiveRun) => {
      this.target = randomUUID();
      this.active = undefined;
      this.awaitingEvidence.clear();
      this.hooks?.publish({ type: "agent_end", messages: this.transcript.messages.slice(run.messageOffset), willRetry: false });
    };
    if (next && !active) start(next);
    else if (next && active && !ending) {
      active.taskId = next.taskId;
      active.first = next.first;
    }
    // Publication order is unspecified; entry IDs are allocated in append order.
    for (const entry of entries.sort((a, b) => a.id - b.id)) {
      // Rotate the execution target at the successor's first entry while keeping one public lifecycle.
      if (ending && this.active === ending && next?.first !== undefined && entry.id >= next.first) {
        start(next, ending);
      }
      this.addEntry(entry, true, toolEvents.get(entry.id));
    }
    if (ending && this.active === ending) {
      if (next) start(next, ending);
      else end(ending);
    }
    for (const change of changes) {
      if (change.type === "submission" && change.value.requestId && ["done", "unanswered"].includes(change.value.status)) {
        const callback = this.lateErrors.get(change.value.requestId);
        const result = change.value as Submission & { reason?: string; detail?: string };
        if (result.status === "unanswered" && result.reason !== "aborted" && !(cancelled && result.detail === abortMessage)) {
          callback?.(result.detail ?? result.reason ?? "Pi Durable input was unanswered");
        }
        this.lateErrors.delete(change.value.requestId);
      }
    }
    if (inbox?.type === "document" || handoff) {
      if (inbox?.type === "document") this.inbox = (inbox.value as Inbox).items;
      const queue: RetrievedQueue = { steering: [], followUp: [] };
      for (const item of this.inbox) appendContents(queue, item);
      this.transcript.queue = queue;
      this.hooks?.publish({ type: "queue_update", ...queue, queuedMessageIds: this.queuedMessageIds(), ...(handoff && { runId: this.target }) });
    }
    if (settled) {
      const runId = this.target;
      const runner = this.options.session.extensionRunner;
      const publish = () => {
        this.hooks?.publish({ type: "agent_settled", runId });
        this.activity();
      };
      if (runner.hasHandlers("agent_settled")) {
        this.settling = Promise.resolve().then(async () => {
          if (this.hooks?.isClosed()) return;
          this.assertWriter();
          const event = { type: "agent_settled" as const, aborted: cancelled };
          await runner.emit(event);
        }).catch(() => this.options.log("Pi Durable agent_settled notification failed")).finally(() => {
          this.settling = undefined;
          if (!this.hooks?.isClosed()) publish();
        });
      } else publish();
    }
    this.activity();
  }

  private activity() {
    this.hooks?.activity();
    if (this.turnActive || this.settling) return;
    for (const resolve of this.idleWaiters) resolve();
    this.idleWaiters.clear();
  }

  private waitForIdle(): Promise<void> {
    if (!this.turnActive && !this.settling) return Promise.resolve();
    return new Promise(resolve => this.idleWaiters.add(resolve));
  }

  get runId() { return this.target; }
  get isStreaming() { return this.active !== undefined; }
  get turnActive() { return this.isStreaming || this.admitting > 0 || this.cancelling; }
  get recoveryTargetBusy() { return this.turnActive || this.recoveredActive; }
  get hasPendingWork() { return this.turnActive || !!this.settling || this.inbox.length > 0; }
  queuedMessageIds(): string[] {
    return this.inbox.flatMap(item => item.entry?.data?.messageId ? [item.entry.data.messageId] : []);
  }
  matchesRunTarget(expected: string) { return this.target === expected && (this.isStreaming || !this.turnActive); }
  matchesCancellationTarget(action: CancellationAction, expected: string) {
    return (action === "abort" || action === "dequeue" || action === "abort_and_dequeue") && this.matchesRunTarget(expected) && !this.cancelling;
  }

  private async stageExtensionInput(content: Parameters<AgentSession["sendUserMessage"]>[0], options?: Parameters<AgentSession["sendUserMessage"]>[1]) {
    this.assertWriter();
    const scope = this.inputHook.getStore();
    if (!scope?.open || scope.message || typeof content !== "string" || options?.expandPromptTemplates ||
        (options?.deliverAs !== "steer" && options?.deliverAs !== "followUp")) {
      throw unavailable("this extension user message requires a supported bridge");
    }
    scope.message = { text: content, kind: options.deliverAs === "steer" ? "steer" : "follow_up" };
  }

  async submit(kind: ExecutionInput, message: string, options: ExecutionInputOptions, messageId: string | undefined, onLateError: (error: string) => void,
    source: "rpc" | "extension" = "rpc"): Promise<"handled" | "queued" | "started"> {
    if (this.settling) await this.settling;
    this.assertWriter();
    assertSupportedSession(this.options.session);
    if (options.expectedRunId !== undefined && !this.matchesRunTarget(options.expectedRunId)) throw new Error("Remote run changed; hosted input skipped");
    const runner = this.options.session.extensionRunner;
    const behavior = kind === "follow_up" ? "followUp" : kind === "steer" ? "steer" : options.streamingBehavior;
    const active = this.turnActive;
    if (this.cancelling || (active && !behavior)) throw new Error("Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message.");
    const target = this.target;
    const first = this.active?.first;
    if (kind !== "follow_up") this.admitting++;
    this.hooks?.activity();
    const root = this.root!;
    const requestId = messageId ?? randomUUID();
    try {
      if (messageId) this.evidence?.record(messageId, "handedToPi", { status: "confirmed", at: new Date().toISOString() });
      if (message.startsWith("/")) {
        const command = message.split(" ", 1)[0]!;
        if (this.isStreaming && runner.getRegisteredCommands().some(item => `/${item.invocationName}` === command)) {
          throw new Error(`Extension command "${command}" cannot be queued. Use prompt() or execute the command when not streaming.`);
        }
        throw unavailable("slash commands require a supported bridge");
      }
      const extensionInput: InputHookScope = { open: source === "rpc" && this.isStreaming };
      const input = await this.policy(["input", "send_user_message", "send_message"], () => this.inputHook.run(extensionInput, async () => {
        try { return await runner.emitInput(message, options.images, source, active ? behavior : undefined); }
        finally { extensionInput.open = false; }
      }));
      this.assertWriter();
      if (extensionInput.message) {
        if (input.action !== "handled") throw unavailable("extension input requires the intercepted input to be handled");
        const { text, kind } = extensionInput.message;
        await this.submit(kind, text, { expectedRunId: target }, undefined,
          error => this.options.log(`Pi Durable extension input did not run: ${error}`), "extension");
      }
      if (input.action === "handled") return "handled";
      await this.checkProvider();
      const text = input.action === "transform" ? input.text : message;
      const images = (input.action === "transform" ? input.images : undefined) ?? options.images ?? [];
      if (images.length && !this.model.input.includes("image")) throw unavailable("the bound model does not support image input");
      let queued = false;
      this.lateErrors.set(requestId, onLateError);
      await root.commit(async tx => {
        const live = await tx.doc(this.liveDoc, root.id);
        const inbox = await tx.doc(this.inboxDoc, root.id);
        this.assertWriter();
        if (this.cancelling || ((options.expectedRunId !== undefined || (active && behavior === "steer")) &&
          (target !== this.target || live.run?.first !== first))) {
          throw new Error("Remote run changed; hosted input skipped");
        }
        const draft: InputDraft = { type: "input", content: [{ type: "text", text }, ...images], requestId,
          entry: { kind: inputEntry, data: { ...(messageId !== undefined && { messageId }),
            ...(this.options.creating && this.initialSystem !== undefined && kind !== "follow_up" && !live.run && { initialModelChange: true }) } },
          whenBusy: behavior ?? "reject",
          ...(active && behavior === "steer" ? { whenIdle: "reject" } : {}) };
        queued = !!live.run || kind === "follow_up";
        if (!live.run && kind === "follow_up") {
          const submission = await tx.createSubmission({ conversationId: root.id, type: "input", status: "queued", requestId });
          inbox.items.push({ id: submission.id, mode: "followUp", content: draft.content, entry: draft.entry });
          this.assertWriter();
          return;
        }
        // Idle follow-ups wait for a real run. The SDK's idle admission would place them before
        // the new prompt, so stage them back in the inbox after admitting the prompt in this commit.
        const waiting = live.run ? [] : inbox.items.splice(0);
        // admit() can resume the SDK. Recovery and permission checks have already completed.
        this.armed = true;
        await root.admit(tx, draft);
        inbox.items.push(...waiting);
        this.assertWriter();
      }, this.scope);
      this.assertWriter();
      this.recoveredActive = false;
      return queued ? "queued" : "started";
    } catch (error) {
      this.lateErrors.delete(requestId);
      throw error;
    } finally {
      if (kind !== "follow_up") this.admitting--;
      this.activity();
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
        const live = await this.harness!.snapshot(this.liveDoc, this.root!.id, this.scope);
        this.assertWriter();
        if (this.active !== active || this.target !== expected || live?.run?.taskId !== active.taskId || live.run.first !== active.first) {
          return { status: "accepted", queue };
        }
        // Scoped live cancellation fences effects, leaving the SDK free to commit their actual outcome.
        active.effects.abort();
        while (this.active === active) {
          const taskId = active.taskId;
          await this.harness!.waitForTask(taskId, this.scope);
          this.assertWriter();
          if (this.active === active && active.taskId === taskId) {
            throw new Error("Pi Durable target has not settled");
          }
        }
        await this.settling;
        this.assertWriter();
        return { status: "terminated", queue };
      }
      return { status: "accepted", queue };
    } finally {
      this.cancelling = false;
      this.activity();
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

  fence(): void {
    this.armed = false;
    this.active?.effects.abort();
  }

  async abort(): Promise<void> {
    this.fence();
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
    this.fence();
    try { await this.harness?.close(this.scope); }
    finally {
      for (const resolve of this.idleWaiters) resolve();
      this.idleWaiters.clear();
      this.options.session.dispose();
    }
  }
}
