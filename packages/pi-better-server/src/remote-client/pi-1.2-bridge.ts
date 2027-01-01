import { InteractiveMode } from "@earendil-works/pi-coding-agent";
import type { CancellationIdentity, CancellationReceipt } from "../protocol.ts";
import type { CancellationUnconfirmedError } from "./session.ts";

/**
 * Private compatibility boundary for native Pi TUIs, validated by host capabilities.
 * Install during extension loading, before InteractiveMode.init(). No second TUI
 * or local AgentSession is created for a remote connection.
 *
 * RemoteSession must supply native synchronous read state and native session
 * methods, plus bindExtensions with remote command/UI routing. Escape uses a
 * single run-scoped dequeue and abort. Reconnect only reads the receipt.
 * Its executeBash must execute remotely; its dispose must detach, not kill the
 * hosted session. Local extensions must honor Pi's session_shutdown contract.
 * Arbitrary extension-owned timers cannot be sandboxed by an in-process bridge.
 * New/fork/tree/clone/resume/import are intentionally unavailable remotely.
 */
export interface Pi12Bridge {
  /** Screen-only scope. Call after connecting, before sync/browser; clean up in finally.
   * Idempotent cleanup restores local mounts; attach also ends the scope itself.
   */
  beginBrowse(): () => void;
  attach(remoteSession: unknown, cancellationScope?: string): Promise<void>;
  disconnect(): Promise<void>;
  readonly mode?: unknown;
}

// Runtime-only members are deliberately confined to this file. Do not import a
// dist path: bundled Pi injects its actual class through the public SDK export.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Native = Record<PropertyKey, any>;
type Method = (this: Native, ...args: any[]) => any;

const KEY = Symbol.for("pi-better-server.pi-1.2-bridge.v1");
const blockedUi = {
  handleClearCommand: "/new",
  showUserMessageSelector: "/fork",
  handleCloneCommand: "/clone",
  showTreeSelector: "/tree",
  showSessionSelector: "/resume",
  handleResumeSession: "/resume",
  handleImportCommand: "/import",
  showTrustSelector: "/trust",
  handleShareCommand: "/share",
  showSettingsSelector: "/settings",
  handleLoginCommand: "/login",
  showOAuthSelector: "/logout",
  handleExportCommand: "/export",
  handleDebugCommand: "/debug",
  showModelsSelector: "/scoped-models",
  handleBugCommand: "/bug",
} as const;
const blockedCommands = new Set<string>(Object.values(blockedUi));
const blockedHost = ["newSession", "fork", "switchSession", "importFromJsonl"] as const;
const requiredUi = [
  "init", "rebindCurrentSession", "resetExtensionUI", "clearStatusIndicator",
  "disposeActiveSelector", "setupEditorSubmitHandler", "showWarning", "showError",
  "updateEditorBorderColor", "cycleThinkingLevel", "selectThinkingLevel", "handleNameCommand",
  "restoreQueuedMessagesToEditor", "handleDequeue", "handleEvent",
  "rebuildChatFromMessages", "updatePendingMessagesDisplay",
  ...Object.keys(blockedUi),
];
const executionEntrypoints = [
  "prompt", "continue", "runPromptMessages", "runContinuation", "sendUserMessage",
  "sendCustomMessage", "steer", "followUp", "executeBash",
] as const;
const requiredSession = [
  "subscribe", "bindExtensions", "prompt", "steer", "followUp", "abort", "waitForIdle",
  "executeBash", "abortBash", "dispose", "getContextUsage", "getSessionStats",
  "getToolDefinition", "getSteeringMessages", "getFollowUpMessages", "clearQueue",
  "setModel", "cycleModel", "setThinkingLevel",
  "getAvailableThinkingLevels", "setSessionName",
];

interface Installation {
  managers: WeakMap<object, Controller>;
  modes: WeakMap<object, Controller>;
}

function failure(message: string): Error {
  return new Error(`Pi remote bridge: ${message}`);
}

function object(value: unknown, label: string): Native {
  if (value === null || typeof value !== "object") throw failure(`${label} is missing.`);
  return value as Native;
}

function methods(value: Native, names: readonly string[], label: string): void {
  const missing = names.filter((name) => typeof value[name] !== "function");
  if (missing.length) throw failure(`${label} lacks ${missing.join(", ")}. Nothing was attached.`);
}

function writable(value: Native, name: string): void {
  const descriptor = Object.getOwnPropertyDescriptor(value, name);
  if ((descriptor && (!("value" in descriptor) || !descriptor.writable || !descriptor.configurable)) ||
      (!descriptor && !Object.isExtensible(value))) {
    throw failure(`${name} cannot be replaced safely.`);
  }
}

function installation(): Installation | undefined {
  return (InteractiveMode?.prototype as Native | undefined)?.[KEY] as Installation | undefined;
}

/** Idempotent across extension reloads, including jiti module cache replacement. */
export function installPi12Bridge(): void {
  if (installation()) return;
  const prototype = object(InteractiveMode?.prototype, "InteractiveMode.prototype");
  methods(prototype, requiredUi, "InteractiveMode.prototype");
  for (const name of ["init", "rebindCurrentSession"]) writable(prototype, name);
  const state: Installation = { managers: new WeakMap(), modes: new WeakMap() };
  const init = prototype.init as Method;
  const rebind = prototype.rebindCurrentSession as Method;
  const capture = (mode: Native): Controller => {
    let controller = state.modes.get(mode);
    if (!controller) {
      controller = new Controller(mode, state);
      state.modes.set(mode, controller);
    }
    state.managers.set(object(mode.sessionManager, "sessionManager"), controller);
    return controller;
  };
  Object.defineProperty(prototype, KEY, { value: state });
  prototype.init = function (this: Native, ...args: unknown[]) {
    capture(this);
    return init.apply(this, args);
  };
  prototype.rebindCurrentSession = function (this: Native, ...args: unknown[]) {
    capture(this);
    return rebind.apply(this, args);
  };
}

/** Undefined in print/RPC mode, or if installation happened after TUI startup. */
export function getPi12Bridge(sessionManager: object): Pi12Bridge | undefined {
  return installation()?.managers.get(sessionManager);
}

class Controller implements Pi12Bridge {
  private readonly host: Native;
  private remote: Native | undefined;
  private cancellationScope: string | undefined;
  private readonly pendingCancellations = new Map<string, Map<string, CancellationIdentity>>();
  private readonly cancellationReads = new Set<CancellationIdentity>();
  private local: { manager: Native; cwd: string; agentDir: string } | undefined;
  private changing = false;
  private guarded = false;
  private endBrowse: (() => void) | undefined;
  private readonly restores: (() => void)[] = [];

  readonly mode: Native;
  private readonly state: Installation;

  constructor(mode: Native, state: Installation) {
    this.mode = mode;
    this.state = state;
    this.host = object(mode.runtimeHost, "InteractiveMode.runtimeHost");
    this.checkHost();
  }

  private checkHost(): void {
    methods(this.mode, requiredUi, "InteractiveMode");
    methods(this.host, ["teardownCurrent", "apply", "createRuntime", "finishSessionReplacement", "dispose", ...blockedHost], "runtimeHost");
    if (typeof this.host.rebindSession !== "function" || typeof this.host.beforeSessionInvalidate !== "function") {
      throw failure("runtimeHost lifecycle callbacks are missing.");
    }
    writable(this.host, "_session");
    for (const name of [...Object.keys(blockedUi), "setupEditorSubmitHandler", "cycleThinkingLevel", "selectThinkingLevel", "handleNameCommand", "restoreQueuedMessagesToEditor", "handleDequeue", "handleEvent"]) writable(this.mode, name);
    for (const name of blockedHost) writable(this.host, name);
    object(this.host.services, "runtimeHost.services");
    methods(object(this.mode.pendingTools, "InteractiveMode.pendingTools"), ["clear", "set"], "pendingTools");
    methods(object(this.mode.entriesRenderedByBoundaryCompaction, "InteractiveMode.entriesRenderedByBoundaryCompaction"), ["clear"], "entriesRenderedByBoundaryCompaction");
    methods(object(this.mode.programStatus, "InteractiveMode.programStatus"), ["reset"], "programStatus");
  }

  private checkScreen(): void {
    const ui = object(this.mode.ui, "InteractiveMode.ui");
    methods(ui, ["clear", "addChild", "requestRender"], "InteractiveMode.ui");
    if (!Array.isArray(ui.children)) throw failure("InteractiveMode.ui.children is missing.");
    methods(object(this.mode.editorContainer, "InteractiveMode.editorContainer"), ["render"], "editorContainer");
    methods(object(this.mode.footerContainer, "InteractiveMode.footerContainer"), ["render"], "footerContainer");
    const header = object(this.mode.headerContainer, "InteractiveMode.headerContainer");
    methods(header, ["render"], "headerContainer");
    writable(header, "render");
    if (ui.mode === "fullscreen") {
      methods(ui, ["setLayoutRoot"], "InteractiveMode.ui");
      const root = object(this.mode.fullscreenLayoutRoot, "InteractiveMode.fullscreenLayoutRoot");
      if (typeof root.constructor !== "function" || root.constructor === Object) throw failure("fullscreen layout cannot compose the browse footer.");
    }
  }

  beginBrowse(): () => void {
    if (this.changing || this.remote || this.local || this.endBrowse) {
      throw failure("cannot begin browsing during another browse or session replacement.");
    }
    if (!this.mode.isInitialized) throw failure("the interactive UI has not finished starting.");
    this.checkScreen();
    const ui = this.mode.ui as Native;
    const roots = [...ui.children];
    const layoutRoot = this.mode.fullscreenLayoutRoot;
    // Use the active host's native stack type without a second TUI import.
    const browseRoot = ui.mode === "fullscreen" ? new layoutRoot.constructor([
      { component: this.mode.editorContainer, basis: 0, grow: 1, shrink: 1, minSize: 0 },
      { component: this.mode.footerContainer, basis: "auto", grow: 0, shrink: 0 },
    ]) : undefined;
    if (browseRoot) methods(browseRoot, ["render"], "browse layout");
    let active = true;
    const cleanup = () => {
      if (!active) return;
      active = false;
      this.endBrowse = undefined;
      ui.clear();
      for (const root of roots) ui.addChild(root);
      if (ui.mode === "fullscreen") ui.setLayoutRoot(layoutRoot);
      ui.requestRender(true);
    };
    this.endBrowse = cleanup;
    try {
      // Keep the live footer/status map, but hide the local transcript and widgets.
      ui.clear();
      ui.addChild(this.mode.editorContainer);
      ui.addChild(this.mode.footerContainer);
      if (ui.mode === "fullscreen") ui.setLayoutRoot(browseRoot);
      ui.requestRender(true);
    } catch (error) {
      cleanup();
      throw error;
    }
    return cleanup;
  }

  private warning(operation: string): { cancelled: true } {
    const guidance = operation === "/settings"
      ? "Use /model or /thinking for supported remote controls. Run /harness-settings remote disconnect to change local settings."
      : "Run /harness-settings remote disconnect before using this local operation.";
    this.mode.showWarning(`${operation} is unavailable while connected remotely. ${guidance}`);
    return { cancelled: true };
  }

  private replace(target: Native, name: string, method: Method): void {
    const descriptor = Object.getOwnPropertyDescriptor(target, name);
    Object.defineProperty(target, name, { configurable: true, writable: true, value: method });
    this.restores.push(() => {
      if (descriptor) Object.defineProperty(target, name, descriptor);
      else delete target[name];
    });
  }

  private guard(): void {
    if (this.guarded) return;
    this.guarded = true;
    // Native renderCurrentSessionState clears chat/resources, but retains the
    // startup header. Hide its rendering only for the remote attachment.
    this.replace(this.mode.headerContainer, "render", () => []);
    for (const [name, command] of Object.entries(blockedUi)) {
      this.replace(this.mode, name, () => this.warning(command));
    }
    this.replace(this.mode, "handleReloadCommand", () => this.uiAction(async () => {
      await this.remote!.reload();
      this.mode.showStatus("Remote extensions reloaded");
    }));
    for (const name of blockedHost) {
      this.replace(this.host, name, async () => this.warning(name));
    }
    const handleEvent = this.mode.handleEvent as Method;
    let snapshotTools: Map<string, Native> | undefined;
    this.replace(this.mode, "handleEvent", (event: Native) => {
      if (event.type === "remote_metadata_updated") {
        this.mode.setupAutocompleteProvider?.();
        this.mode.footer.invalidate();
        this.mode.ui.requestRender();
        return;
      }
      if (event.type === "remote_snapshot") {
        this.mode.streamingComponent = undefined;
        this.mode.streamingMessage = undefined;
        this.mode.pendingTools.clear();
        this.mode.entriesRenderedByBoundaryCompaction.clear();
        this.mode.clearStatusIndicator();
        this.mode.programStatus.reset();
        // Rebuild from the replaced cache's persisted entries, not messages:
        // messages may already include the partial assistant replayed next.
        this.mode.rebuildChatFromMessages();
        snapshotTools = this.remote?.isStreaming ? new Map(this.mode.pendingTools) : undefined;
        this.mode.updatePendingMessagesDisplay();
        this.mode.footer.invalidate();
        this.mode.updateEditorBorderColor();
        this.mode.updateTerminalTitle();
        this.mode.ui.requestRender();
        void this.recoverCancellations();
        return;
      }
      if (event.type === "agent_start" && snapshotTools) {
        const tools = snapshotTools;
        snapshotTools = undefined;
        // In 1.2.0 this case runs synchronously and clears pendingTools before
        // returning its Promise. Keep the rebuilt rows for synthetic tool starts.
        const result = handleEvent.call(this.mode, event);
        for (const [id, component] of tools) this.mode.pendingTools.set(id, component);
        return result;
      }
      return handleEvent.call(this.mode, event);
    });
    // Include arguments/whitespace variants that native dispatch otherwise sends
    // through prompt(), and gate submission while teardown/rebind is in flight.
    const setup = this.mode.setupEditorSubmitHandler as Method;
    this.replace(this.mode, "setupEditorSubmitHandler", () => {
      setup.call(this.mode);
      this.wrapSubmit();
    });
    this.wrapSubmit();
    this.replace(this.mode, "restoreQueuedMessagesToEditor", async (options?: Native) => {
      if (this.changing || !this.remote) return 0;
      const remote = this.remote;
      const scope = this.cancellationScope;
      const pending = new Set(this.mode.compactionQueuedMessages);
      const draft = this.mode.editor.getText();
      try {
        const queue = await remote.clearQueue({ abort: options?.abort === true });
        if (this.remote !== remote || this.changing) return 0;
        const all = [...queue.steering, ...queue.followUp];
        this.mode.compactionQueuedMessages = this.mode.compactionQueuedMessages.filter((message: Native) => {
          if (!pending.has(message)) return true;
          all.push(message.text);
          return false;
        });
        this.restoreQueueText(all, draft === this.mode.editor.getText() ? options?.currentText : undefined);
        return all.length;
      } catch (error) {
        if (scope && error instanceof Error && error.name === "CancellationUnconfirmedError" && "operation" in error) {
          const { operation } = error as CancellationUnconfirmedError;
          let entries = this.pendingCancellations.get(scope);
          if (!entries) this.pendingCancellations.set(scope, entries = new Map());
          entries.set(operation.operationId, operation);
        }
        if (this.remote === remote && !this.changing) {
          this.mode.showError(`Remote ${options?.abort ? "cancellation" : "dequeue"} not confirmed: ${String(error)}`);
        }
        return 0;
      }
    });
    this.replace(this.mode, "handleDequeue", async () => {
      await this.mode.restoreQueuedMessagesToEditor();
    });
    this.replace(this.mode, "cycleThinkingLevel", () => this.uiAction(async () => {
      const levels = this.remote!.getAvailableThinkingLevels() as string[];
      if (levels.length <= 1) {
        this.mode.showStatus("Current model does not support thinking");
        return;
      }
      const index = levels.indexOf(this.remote!.thinkingLevel);
      const level = levels[(index + 1) % levels.length];
      await this.remote!.setThinkingLevel(level);
      this.mode.showStatus(`Thinking level: ${level}`);
    }));
    this.replace(this.mode, "selectThinkingLevel", (level, persist) => this.uiAction(async () => {
      await this.remote!.setThinkingLevel(level, { persist });
      this.mode.showStatus(persist ? `Default thinking level: ${level}` : `Thinking level: ${level}`);
    }));
    const nameCommand = this.mode.handleNameCommand as Method;
    this.replace(this.mode, "handleNameCommand", (text: string) => {
      const name = text.replace(/^\/name\s*/, "").trim();
      if (!name) return nameCommand.call(this.mode, text);
      return this.uiAction(async () => {
        await this.remote!.setSessionName(name);
        this.mode.updateTerminalTitle();
        this.mode.showStatus(`Session name set: ${this.remote!.sessionManager.getSessionName() ?? name}`);
      });
    });
  }

  private restoreQueueText(messages: string[], text = this.mode.editor.getText()): void {
    if (messages.length) {
      this.mode.editor.setText([messages.join("\n\n"), text].filter(value => value.trim()).join("\n\n"));
    }
    this.mode.updatePendingMessagesDisplay();
  }

  private async recoverCancellations(): Promise<void> {
    const remote = this.remote;
    const scope = this.cancellationScope;
    const entries = scope && this.pendingCancellations.get(scope);
    if (this.changing || !remote || !scope || !entries) return;
    for (const operation of entries.values()) {
      if (this.cancellationReads.has(operation)) continue;
      this.cancellationReads.add(operation);
      try {
        const receipt: CancellationReceipt = await remote.readCancellation(operation);
        if (remote !== this.remote || this.changing) return;
        if (receipt.status === "pending_verification") {
          this.mode.showError(`Cancellation result pending verification (operation ${operation.operationId})`);
          continue;
        }
        entries.delete(operation.operationId);
        if (receipt.status === "rejected") this.mode.showError(receipt.error);
        else if (receipt.queue) this.restoreQueueText([...receipt.queue.steering, ...receipt.queue.followUp]);
      } catch (error) {
        if (remote === this.remote && !this.changing) this.mode.showError(`Could not read cancellation ${operation.operationId}: ${String(error)}`);
      } finally { this.cancellationReads.delete(operation); }
    }
    if (!entries.size) this.pendingCancellations.delete(scope);
  }

  private wrapSubmit(): void {
    const editor = this.mode.defaultEditor as Native;
    const submit = editor.onSubmit as Method;
    this.replace(editor, "onSubmit", (text: string) => {
      if (this.changing) return this.warning("Input during session replacement");
      const command = text.trim().split(/\s+/, 1)[0]?.toLowerCase();
      if (command && blockedCommands.has(command)) {
        editor.setText("");
        return this.warning(command);
      }
      return submit.call(editor, text);
    });
  }

  private async uiAction(action: () => Promise<void>): Promise<void> {
    if (this.changing || !this.remote) { this.warning("Input during session replacement"); return; }
    try {
      await action();
      this.mode.footer.invalidate();
      this.mode.updateEditorBorderColor();
      this.mode.ui.requestRender();
    } catch (error) {
      this.mode.showError(error instanceof Error ? error.message : String(error));
    }
  }

  private unguard(): void {
    for (const restore of this.restores.splice(0).reverse()) restore();
    this.guarded = false;
  }

  private detachUi(): void {
    this.mode.unsubscribe?.();
    this.mode.unsubscribe = undefined;
    this.mode.disposeActiveSelector();
    this.mode.clearStatusIndicator();
  }

  private remoteView(remote: Native): Native {
    // Do not let user_bash hooks supply local operations or a local full result.
    // The normal native BashExecutionComponent calls remote.executeBash instead.
    const runner = new Proxy({}, {
      get: (_target, key) => {
        if (key === "emitUserBash") return async () => undefined;
        const value = remote.extensionRunner[key];
        return typeof value === "function" ? value.bind(remote.extensionRunner) : value;
      },
    });
    return new Proxy(remote, {
      get: (target, key) => {
        if (key === "extensionRunner") return runner;
        if (key === "navigateTree") return async () => this.warning(String(key));
        if (key === "bindExtensions") return async (bindings: Native) => {
          const actions = { ...bindings.commandContextActions };
          for (const name of ["newSession", "fork", "switchSession", "navigateTree"]) {
            actions[name] = async () => this.warning(name);
          }
          actions.reload = () => target.reload();
          await target.bindExtensions({ ...bindings, commandContextActions: actions });
        };
        const value = Reflect.get(target, key, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  }

  async attach(remoteSession: unknown, cancellationScope?: string): Promise<void> {
    if (this.changing) throw failure("a session replacement is already in progress.");
    if (this.remote === remoteSession) return;
    if (this.remote || this.local) throw failure("disconnect the current remote session before attaching another.");
    this.checkHost();
    this.checkScreen();
    if (!this.mode.isInitialized) throw failure("the interactive UI has not finished starting.");
    const remote = object(remoteSession, "RemoteSession");
    const local = object(this.host.session, "local session");
    if (remote === local || remote.agent === local.agent || remote.sessionManager === local.sessionManager) {
      throw failure("RemoteSession must not reuse the local executor or session manager.");
    }
    methods(remote, requiredSession, "RemoteSession");
    for (const name of ["sessionManager", "settingsManager", "resourceLoader", "modelRuntime", "extensionRunner", "agent", "state"]) object(remote[name], `RemoteSession.${name}`);
    for (const name of ["messages", "scopedModels", "promptTemplates"]) {
      if (!Array.isArray(remote[name])) throw failure(`RemoteSession.${name} must be native synchronous array state.`);
    }
    writable(remote, "settingsManager");
    methods(remote.sessionManager, ["getCwd", "getSessionName", "getSessionId", "getEntryCount", "getEntries", "getLeafId", "buildContextEntries"], "RemoteSession.sessionManager");
    methods(remote.extensionRunner, ["hasHandlers", "emit", "getRegisteredCommands", "getShortcuts"], "RemoteSession.extensionRunner");
    methods(local, ["abort", "abortBash", "dispose", "prompt", "executeBash"], "local session");
    const editor = object(this.mode.defaultEditor, "InteractiveMode.defaultEditor");
    methods(editor, ["onSubmit", "setText"], "InteractiveMode.defaultEditor");
    writable(editor, "onSubmit");
    for (const target of [local, object(local.agent, "local agent")]) {
      for (const name of executionEntrypoints) {
        if (typeof target[name] === "function") writable(target, name);
      }
    }
    if (local.isBashRunning) throw failure("wait for the local ! command to finish before connecting.");
    this.endBrowse?.();
    this.local = { manager: local.sessionManager, cwd: this.host.cwd, agentDir: this.host.services.agentDir };
    this.changing = true;
    this.guard();
    this.detachUi();
    try {
      // Native teardown aborts/settles tools, emits session_shutdown, resets
      // extension UI synchronously, invalidates extension contexts, and disposes
      // retries, bash, cache warming and the agent subscription, in that order.
      await this.host.teardownCurrent("resume");
      this.retire(local);
      // Theme, keybindings and terminal preferences belong to this local UI;
      // borrowing these settings does not borrow its agent or tool executor.
      remote.settingsManager = local.settingsManager;
      this.remote = remote;
      this.cancellationScope = cancellationScope;
      this.host.apply({ session: this.remoteView(remote), services: this.host.services, diagnostics: [], modelFallbackMessage: undefined });
      this.state.managers.set(remote.sessionManager, this);
      await this.host.finishSessionReplacement();
      this.mode.ui.requestRender(true);
    } catch (error) {
      // Teardown can fail before its final dispose (for example during UI
      // cleanup). Never leave that outgoing executor live during recovery.
      local.dispose();
      this.retire(local);
      try { await this.restoreLocal(); }
      catch (recovery) {
        // Fail closed: never unguard or resume a disposed local executor.
        throw failure(`attach failed (${String(error)}); local recovery failed (${String(recovery)}). Restart Pi to resume the original history.`);
      }
      throw error;
    } finally {
      this.changing = false;
    }
    void this.recoverCancellations();
  }

  private retire(local: Native): void {
    // Pi dispose invalidates extension APIs but direct AgentSession/Agent
    // references remain callable. This executor is never resurrected on return.
    for (const target of [local, local.agent]) {
      for (const name of executionEntrypoints) {
        if (typeof target[name] === "function") {
          Object.defineProperty(target, name, {
            configurable: true, writable: true,
            value: () => Promise.reject(failure("the outgoing local executor is disposed; use the current session.")),
          });
        }
      }
    }
  }

  private async restoreLocal(): Promise<void> {
    const saved = this.local;
    if (!saved) return;
    this.detachUi();
    if (this.remote) {
      // Disconnect is a client detach, not an abort of the hosted agent. The
      // native host teardown would call remote.abort(), so only run its UI
      // invalidation callback before disposing the remote client bindings.
      try { this.host.beforeSessionInvalidate(); }
      finally { await this.remote.dispose(); }
    }
    const result = await this.host.createRuntime({
      cwd: saved.cwd,
      agentDir: saved.agentDir,
      sessionManager: saved.manager,
      sessionStartEvent: { type: "session_start", reason: "resume", previousSessionFile: this.remote?.sessionFile },
    });
    this.host.apply(result);
    this.remote = undefined;
    this.cancellationScope = undefined;
    // Native binding must run without the remote wrappers so local extension
    // shortcuts and command actions belong to the newly created runtime.
    this.unguard();
    this.state.managers.set(result.session.sessionManager, this);
    try {
      await this.host.finishSessionReplacement();
      this.local = undefined;
      this.mode.ui.requestRender(true);
    } catch (error) {
      this.guard();
      await this.host.teardownCurrent("resume");
      throw error;
    }
  }

  async disconnect(): Promise<void> {
    if (this.changing) throw failure("a session replacement is already in progress.");
    if (!this.local) return;
    this.changing = true;
    try { await this.restoreLocal(); }
    finally { this.changing = false; }
  }
}
