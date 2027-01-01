import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import type { AgentSession, AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import type { HostedInputEvidence, HostedInputStage, HostedInputStore } from "./hosted-input-store.ts";
import type { HostedInputReceipt } from "./protocol.ts";

type Agent = AgentSession["agent"];
type Message = Parameters<Agent["steer"]>[0];
type InputTicket = { messageId: string; linked: boolean };
const receiptMarker = "piBetterHostedInputReceipt";

/** Correlate only within an actual SDK invocation, then follow the original user message object. */
export class NativeInputReceipts {
  private readonly tickets = new WeakMap<object, InputTicket>();
  private readonly input = new AsyncLocalStorage<InputTicket | undefined>();
  private readonly messageIds = new WeakMap<Message, string>();
  private readonly pendingRequest = new Set<Message>();
  private readonly projectedMessages = new WeakMap<Message, Message>();
  private readonly store: HostedInputStore;
  private readonly sessionId: string;
  private readonly log: (message: string) => void;
  private readonly changed: (messageId: string, evidence: Partial<HostedInputReceipt>) => void;

  constructor(session: AgentSession, store: HostedInputStore, sessionId: string, log: (message: string) => void,
    changed: (messageId: string, evidence: Partial<HostedInputReceipt>) => void, queued: (messageId: string) => void) {
    this.store = store;
    this.sessionId = sessionId;
    this.log = log;
    this.changed = changed;
    const { agent, sessionManager } = session;
    const prompt = session.prompt.bind(session);
    session.prompt = (text, options) => this.inInput(options, () => prompt(text, options));
    for (const method of ["steer", "followUp"] as const) {
      const send = session[method].bind(session);
      session[method] = (text, images, options) => this.inInput(options, () => send(text, images, options));
      const enqueue = agent[method].bind(agent);
      agent[method] = message => {
        this.link([message]);
        enqueue(message);
        // Pi emits queue_update before the enqueue on the supported SDKs.
        const messageId = this.messageIds.get(message);
        if (messageId !== undefined) queued(messageId);
      };
    }
    const run = agent.prompt.bind(agent);
    agent.prompt = (messages: string | Message | Message[], images?: Parameters<Agent["prompt"]>[1]) => {
      if (typeof messages === "string") return this.input.exit(() => run(messages, images));
      this.link(Array.isArray(messages) ? messages : [messages]);
      // Agent callbacks and continuations have their own inputs, even when nested in this prompt.
      return this.input.exit(() => run(messages));
    };

    const append = sessionManager.appendMessage.bind(sessionManager);
    sessionManager.appendMessage = message => {
      const entryId = append(message);
      const messageId = this.messageIds.get(message);
      if (messageId && sessionManager.isPersisted() && sessionManager.getSessionFile()) {
        this.record(messageId, "history", { status: "confirmed", entryId });
      }
      return entryId;
    };

    const transform = agent.transformContext;
    agent.transformContext = async (messages, signal) => {
      if (this.pendingRequest.size === 0 || session.extensionRunner.hasHandlers("context") ||
          session.extensionRunner.hasHandlers("context_with_system") || session.extensionRunner.hasHandlers("before_provider_request")) {
        return transform ? transform(messages, signal) : messages;
      }
      // Pi structured-clones the transcript even with no context handlers. Mark only
      // temporary copies, and remove the marker before conversion to provider input.
      const originals = new Map<string, Message>();
      let tagged: Message[] | undefined;
      for (let index = messages.length - 1; index >= 0 && originals.size < this.pendingRequest.size; index--) {
        const message = messages[index]!;
        if (!this.pendingRequest.has(message) || Object.hasOwn(message, receiptMarker)) continue;
        const token = randomUUID();
        originals.set(token, message);
        tagged ??= messages.slice();
        const marked = { ...message, [receiptMarker]: token } satisfies Message & Record<typeof receiptMarker, string>;
        tagged[index] = marked;
      }
      if (!tagged) return transform ? transform(messages, signal) : messages;
      const projected = transform ? await transform(tagged, signal) : tagged;
      for (let index = projected.length - 1; index >= 0; index--) {
        const message = projected[index]!;
        if (!(receiptMarker in message) || typeof message[receiptMarker] !== "string") continue;
        const original = originals.get(message[receiptMarker]);
        if (!original) continue;
        const { [receiptMarker]: _marker, ...clean } = message;
        this.projectedMessages.set(clean, original);
        projected[index] = clean;
      }
      return projected;
    };

    const stream = agent.streamFunction.bind(agent);
    agent.streamFunction = (model, context, options) => {
      // The provider sees this exact SDK transcript. A later payload hook can rewrite it
      // without carrying the message identity, so leave those requests unconfirmed.
      if (this.pendingRequest.size === 0 || options?.sessionId !== this.sessionId ||
          session.extensionRunner.hasHandlers("context") || session.extensionRunner.hasHandlers("context_with_system") ||
          session.extensionRunner.hasHandlers("before_provider_request")) return stream(model, context, options);
      const matched: { message: Message; messageId: string; messageIndex: number }[] = [];
      for (let messageIndex = context.messages.length - 1; messageIndex >= 0 && matched.length < this.pendingRequest.size; messageIndex--) {
        const projected = context.messages[messageIndex]!;
        const message = this.projectedMessages.get(projected);
        if (!message || !this.pendingRequest.has(message)) continue;
        matched.push({ message, messageId: this.messageIds.get(message)!, messageIndex });
      }
      const response = stream(model, context, options);
      if (matched.length > 0) {
        const requestId = randomUUID();
        // The stream can be lazy and fail before reaching a provider. A provider result
        // gives positive evidence without consuming events or changing the stream.
        void Promise.resolve(response).then(result => result.result()).then(result => {
          if (result.stopReason === "error" || result.stopReason === "aborted") return;
          for (const { message, messageId, messageIndex } of matched) {
            if (this.pendingRequest.delete(message)) this.record(messageId, "modelRequest", { status: "confirmed", requestId, messageIndex });
          }
        }, () => undefined);
      }
      return response;
    };
  }

  call<T>(messageId: string | undefined, options: object, send: () => T): T {
    if (!messageId) return send();
    this.tickets.set(options, { messageId, linked: false });
    const response = send();
    this.record(messageId, "handedToPi", { status: "confirmed", at: new Date().toISOString() });
    return response;
  }

  observe(event: AgentSessionEvent): void {
    if (event.type === "message_end" && this.messageIds.has(event.message)) this.pendingRequest.add(event.message);
    if (event.type === "agent_settled") this.pendingRequest.clear();
  }

  queuedMessageIds(agent: Agent): string[] {
    return agent.peekQueuedMessages().flatMap(message => {
      const id = this.messageIds.get(message);
      return id === undefined ? [] : [id];
    });
  }

  private inInput<T>(options: object | undefined, invoke: () => T): T {
    // Pi passes the same options when it defers prompt() until after agent_settled.
    // Extension-originated calls have their own options and cannot inherit this ticket.
    return this.input.run(options && this.tickets.get(options), invoke);
  }

  private link(messages: Message[]): void {
    const ticket = this.input.getStore();
    if (!ticket || ticket.linked) return;
    const users = messages.filter(message => message.role === "user");
    if (users.length !== 1) return;
    ticket.linked = true;
    this.messageIds.set(users[0]!, ticket.messageId);
  }

  private record<S extends HostedInputStage>(messageId: string, stage: S, evidence: HostedInputEvidence<S>): void {
    try {
      if (!this.store.recordEvidence(this.sessionId, messageId, stage, evidence)) return;
    } catch (error) {
      this.log(`session ${this.sessionId}: hosted input ${stage} evidence could not be stored: ${String(error)}`);
      return;
    }
    this.changed(messageId, { [stage]: evidence });
  }
}
