import { VERSION, type AgentSession, type AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { randomUUID } from "node:crypto";
import type { CancellationAction, ExecutionCancellation, ExecutionEvidence, ExecutionHooks, ExecutionInput, ExecutionInputOptions, HostedExecutor } from "./hosted-executor.ts";
import { cacheWarmingState, hostedPersistenceSafe, hostedSdkCalls } from "./maintenance.ts";
import { NativeInputReceipts } from "./native-input-receipts.ts";

/** Translate the native AgentSession preflight, lifecycle and queue into hosted execution operations. */
export class NativeHostedExecutor implements HostedExecutor {
  // Even the idle queue has a distinct cancellation target. Never reuse it across a run or reopen.
  private target = randomUUID();
  private runStarted = false;
  private bashId?: string;
  // Pi does not set isStreaming until after preflight.
  private promptsInFlight = 0;
  private readonly releaseOnAgentEnd = new Set<() => void>();
  // Taken while the run is active. A later waitForIdle can miss deferred work in the settle window.
  private runIdle?: Promise<void>;
  private readonly receipts?: NativeInputReceipts;
  private readonly unsubscribe: () => void;
  private readonly session: AgentSession;
  private readonly hooks: ExecutionHooks;

  constructor(session: AgentSession, hooks: ExecutionHooks, evidence?: ExecutionEvidence) {
    this.session = session;
    this.hooks = hooks;
    if (evidence) this.receipts = new NativeInputReceipts(session, evidence);
    this.unsubscribe = session.subscribe(event => this.observe(event));
  }

  get runId(): string { return this.target; }
  get isStreaming(): boolean { return this.session.isStreaming; }
  get isCompacting(): boolean { return this.session.isCompacting; }
  get isBashRunning(): boolean { return this.session.isBashRunning; }
  get turnActive(): boolean { return this.promptsInFlight > 0 || this.isStreaming; }
  get recoveryTargetBusy(): boolean { return this.turnActive || this.runStarted || this.isCompacting; }
  get cacheWarming() { return cacheWarmingState(this.session); }
  get persistenceSafe(): boolean { return hostedPersistenceSafe(this.session); }
  get hasPendingWork(): boolean {
    return Boolean(hostedSdkCalls(this.session) || this.session.pendingMessageCount || !this.session.isIdle);
  }

  queuedMessageIds(): string[] { return this.receipts?.queuedMessageIds(this.session.agent) ?? []; }

  private observe(event: AgentSessionEvent): void {
    this.receipts?.observe(event);
    const end = event.type === "agent_settled" ||
      (event.type === "agent_end" && VERSION.startsWith("0.") && !event.willRetry);
    if (event.type === "agent_start" || end) this.runStarted = !end;
    // Rotate for retries and compaction too, so a delayed Esc cannot apply to a later attempt.
    if (event.type === "agent_start" || end || event.type === "auto_retry_start" ||
        event.type === "auto_retry_end" || event.type === "compaction_start" || event.type === "compaction_end") {
      this.target = randomUUID();
      this.hooks.publish({ ...event, runId: this.target });
    } else if (event.type === "queue_update" && this.receipts) {
      this.hooks.publish({ ...event, queuedMessageIds: this.queuedMessageIds() });
    } else {
      this.hooks.publish(event);
    }
    if (event.type === "agent_start") this.runIdle = this.session.waitForIdle().catch(() => undefined);
    if (event.type === "agent_end") for (const release of [...this.releaseOnAgentEnd]) release();
    this.hooks.activity();
  }

  matchesRunTarget(expected: string): boolean {
    // During preflight the idle ID is still visible, but a turn has already claimed it.
    return expected === this.target && (this.runStarted || !this.turnActive);
  }

  matchesCancellationTarget(action: CancellationAction, expected: string): boolean {
    return action === "abort_bash" ? expected === this.bashId : this.matchesRunTarget(expected);
  }

  async cancel(action: CancellationAction, expected: string): Promise<ExecutionCancellation> {
    const { session } = this;
    if (action === "abort_bash") session.abortBash();
    else if (action === "abort_retry") session.abortRetry();
    else if (action === "abort_compaction") session.abortCompaction();
    else {
      const queue = action === "abort" ? undefined : session.clearQueue();
      // clearQueue can synchronously publish a queue update. Recheck the target before abort.
      if (action !== "dequeue" && this.matchesCancellationTarget(action, expected) && (this.runStarted || this.isCompacting)) {
        await session.abort();
        return { status: "terminated", queue };
      }
      return { status: "accepted", queue };
    }
    return { status: "accepted" };
  }

  private queueInput(kind: "steer" | "followUp", message: string, images: ExecutionInputOptions["images"], messageId?: string) {
    const options = { source: "rpc" as const };
    const send = () => this.session[kind](message, images, options);
    return this.receipts ? this.receipts.call(messageId, options, send) : send();
  }

  submit(kind: ExecutionInput, message: string, options: ExecutionInputOptions, messageId: string | undefined,
    onLateError: (error: string) => void): Promise<unknown> {
    if (kind === "follow_up") return this.queueInput("followUp", message, options.images, messageId);
    if (kind === "steer" && this.turnActive) return this.queueInput("steer", message, options.images, messageId);
    return this.startPrompt(message, options, messageId, onLateError);
  }

  private startPrompt(message: string, options: ExecutionInputOptions, messageId: string | undefined,
    onLateError: (error: string) => void): Promise<unknown> {
    const { streamingBehavior } = options;
    if (streamingBehavior !== undefined && streamingBehavior !== "steer" && streamingBehavior !== "followUp") {
      return Promise.reject(new Error("Invalid streamingBehavior. Specify 'steer' or 'followUp'."));
    }
    if (this.turnActive && streamingBehavior === undefined) {
      return Promise.reject(new Error("Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message."));
    }
    if (this.turnActive && streamingBehavior !== undefined && !this.isStreaming) {
      // Queue for the starting turn instead of letting Pi start another run during preflight.
      return this.queueInput(streamingBehavior, message, options.images, messageId);
    }
    this.promptsInFlight++;
    return new Promise((resolve, reject) => {
      let accepted = false;
      let returned = false;
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        this.releaseOnAgentEnd.delete(release);
        this.promptsInFlight--;
        this.hooks.activity();
        this.runStrandedQueue();
      };
      const sdkOptions = {
        images: options.images,
        streamingBehavior,
        source: "rpc" as const,
        // Pi 0.82 uses a boolean; Pi 1.x reports the disposition on success.
        preflightResult: (outcome: unknown) => {
          this.assertOpen();
          if (outcome === false) return;
          accepted = true;
          resolve(outcome);
          if (returned) {
            if (outcome === "started") this.releaseOnAgentEnd.add(release);
            else release();
          }
        },
      };
      const send = () => this.session.prompt(message, sdkOptions);
      const result = this.receipts ? this.receipts.call(messageId, sdkOptions, send) : send();
      result.then(
        () => {
          returned = true;
          if (accepted) {
            release();
            return;
          }
          // Pi deferred the prompt. The idle signal also covers failures before deferred preflight ran.
          void this.runIdle?.then(() => {
            if (accepted || released) return;
            reject(new Error("Pi did not accept the prompt: it failed after being deferred while the agent was settling"));
            release();
          });
        },
        (error: unknown) => {
          returned = true;
          if (!accepted) reject(error);
          else onLateError(error instanceof Error ? error.message : String(error));
          release();
        },
      );
    });
  }

  /** Drain a queue left behind when native preflight ended without a run. */
  private runStrandedQueue(): void {
    const { session } = this;
    if (this.hooks.isClosed() || this.turnActive || session.pendingMessageCount === 0) return;
    this.promptsInFlight++;
    const refuse = (error: unknown, messages: string[]) => {
      this.hooks.refuseQueued(error instanceof Error ? error.message : String(error), messages);
    };
    const run = async () => {
      // clearQueue returns only text. The reprompt cannot carry the original receipt identity.
      const { steering, followUp } = session.clearQueue();
      const [first, ...rest] = [...steering, ...followUp];
      if (first === undefined) return;
      try {
        await session.prompt(first, {
          source: "rpc",
          preflightResult: (outcome: unknown) => {
            this.assertOpen();
            if (outcome === false) return;
            for (const text of rest) this.queueInput("followUp", text, undefined).catch(error => refuse(error, [text]));
          },
        });
      } catch (error) {
        refuse(error, [first, ...rest]);
      }
    };
    run().catch(error => {
      const left = session.clearQueue();
      refuse(error, [...left.steering, ...left.followUp]);
    }).finally(() => {
      this.promptsInFlight--;
      this.hooks.activity();
      this.runStrandedQueue();
    });
  }

  compact(instructions?: string) { return this.session.compact(instructions); }

  async bash(command: string, excludeFromContext: boolean | undefined, bashId: string | undefined, requestId: string | undefined) {
    const { session } = this;
    let guardError: string | undefined;
    const off = session.extensionRunner.onError(error => { if (error.event === "user_bash") guardError = error.error; });
    let intercepted: Awaited<ReturnType<typeof session.extensionRunner.emitUserBash>>;
    try {
      intercepted = await session.extensionRunner.emitUserBash({ type: "user_bash", command,
        excludeFromContext: excludeFromContext ?? false, cwd: session.sessionManager.getCwd() });
      this.assertOpen();
      // Older Pi versions report guard errors without throwing.
      if (guardError) throw new Error(guardError);
    } finally { off(); }
    if (intercepted?.result) {
      session.recordBashResult(command, intercepted.result, { excludeFromContext });
      return intercepted.result;
    }
    this.bashId = bashId;
    try { return await session.executeBash(command, undefined, { excludeFromContext, operations: intercepted?.operations, id: requestId }); }
    finally { if (this.bashId === bashId) this.bashId = undefined; }
  }

  private assertOpen(): void {
    if (this.hooks.isClosed()) throw new Error("Session runtime is closed; explicitly reopen the session");
  }

  abort(): Promise<void> { return this.session.abort(); }

  shutdownExtensions(): Promise<void> | undefined {
    // Low-level SDK dispose invalidates the context without notifying extensions.
    const runner = this.session.extensionRunner;
    if (runner.hasHandlers("session_shutdown")) return runner.emit({ type: "session_shutdown", reason: "quit" });
  }

  detach(): void { this.unsubscribe(); }
  dispose(): void { this.session.dispose(); }
}
