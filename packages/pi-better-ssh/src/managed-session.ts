import { randomUUID } from "node:crypto";
import { isIPv6 } from "node:net";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { keepInteractiveLogin, requireUserRequestedClose, userRequestedClose } from "./login-policy.js";
import { SshLoginTimeout, startManagedTerminal, type ManagedTerminal, type SshIdentity } from "./managed-terminal.js";
import type { RunManagedCommand } from "./remote-bash.js";
import type { CommandResult, ResolvedSshIdentity } from "./shared-ssh-core/index.js";

const PROVIDER_ID = "managed-ssh";
const REGISTER_PROVIDER = "pi-better-background-tasks:register-session-provider";
const CHECK_PERMISSION = "pi-better-ssh:check-managed-terminal";
const RESOLVE_BACKGROUND_CHANNEL = "pi-better-ssh:resolve-background-channel";
const SANDBOX_POLICY = "pi-better-sandbox:policy";
const REQUEST_SANDBOX_POLICY = "pi-better-sandbox:policy-request";
// Aliases are not DNS names. Keep terminal control and tmux format syntax
// out of the label, while allowing literal aliases such as prod+blue.
const TARGET_USER = /^(?!-)[\p{L}\p{N}\p{M}_.+=-]+\$?$/u;
const TARGET_ALIAS = /^(?!-)[\p{L}\p{N}\p{M}_.+=,:-]+$/u;
function validTarget(target: string) {
  if (target.length > 253) return false;
  const at = target.indexOf("@");
  if (at !== -1 && !TARGET_USER.test(target.slice(0, at))) return false;
  const host = target.slice(at + 1);
  return TARGET_ALIAS.test(host) || isIPv6(host);
}

const MAX_CONNECTIONS = 16;
const MAX_BACKGROUND_CHANNELS = 4;
const MAX_TIMEOUT_MS = 2_147_483_647;
const MENU_LIMIT = "Shared menus are unsupported. Use a target SSH alias with ProxyJump in SSH config.";
const Parameters = Type.Object({
  action: Type.Union([Type.Literal("open"), Type.Literal("identity"), Type.Literal("disk"), Type.Literal("terminal"), Type.Literal("disconnect")]),
  host: Type.Optional(Type.String({ description: "Requested target alias or user@host. Required for open only." })),
  new_connection: Type.Optional(Type.Boolean({ description: "For open only. Set true only when the user explicitly wants a separate login to the same target." })),
  user_requested: userRequestedClose,
  session_id: Type.Optional(Type.String({ description: "ID returned by ssh_session open. Required for actions on an existing connection." })),
}, { additionalProperties: false });

type Connection = {
  id: string;
  connectionKey: string;
  started: number;
  host: string;
  interactiveLogin: boolean;
  identity?: SshIdentity;
  diagnosticTargetConfirmed?: boolean;
  state: "waiting for login" | "connected" | "disconnecting" | "closed";
  busy: boolean;
  handingOff: boolean;
  backgroundChannels: number;
  backgroundTasks: Set<symbol>;
  backgroundIdentity?: Promise<SshIdentity>;
  backgroundLifetime: AbortController;
  terminal?: ManagedTerminal;
};

export interface ManagedSshBackgroundChannel {
  readonly target: string;
  retain(): () => void;
  identity(): Promise<SshIdentity>;
  run(expected: SshIdentity, command: string, maxBufferBytes?: number, timeoutMs?: number): Promise<CommandResult>;
}

interface ResolveBackgroundChannelRequest {
  cwd: string;
  ownerSessionId: string;
  sessionId: string;
  reply(channel: ManagedSshBackgroundChannel): void;
}

const scopeKey = (cwd: string, sessionId: string) => JSON.stringify([cwd, sessionId]);
const connectionKey = (host: string, ssh?: ResolvedSshIdentity) =>
  JSON.stringify([host, ssh?.port, ssh?.identityFile, ssh?.jump]);

function sameIdentity(a: SshIdentity, b: SshIdentity) {
  return a.hostname === b.hostname && a.account === b.account;
}

function isUnconfined(policy: unknown) {
  if (!policy || typeof policy !== "object") return false;
  const { state, permissions } = policy as { state?: unknown; permissions?: { enabled?: unknown } };
  return (state === "disabled" || state === "inactive") && (permissions === undefined || permissions?.enabled === false);
}

function identityFrom(hostname: string | undefined, account: string | undefined): SshIdentity {
  if (typeof hostname !== "string" || !/^[a-zA-Z0-9_.-]{1,253}$/.test(hostname) ||
      typeof account !== "string" || account.length > 128 || !/^[a-zA-Z0-9_.@\\-]+\$?$/.test(account)) {
    throw new Error("The selected shell did not return a valid host and effective account.");
  }
  return { hostname, account };
}

export function registerManagedSsh(pi: ExtensionAPI, localTty = () => Boolean(process.stdin.isTTY && process.stdout.isTTY)) {
  // Pi scopes this extension instance to its session lifecycle. Keep ownership
  // explicit even when the same module is cached across foreground sessions.
  const scopeOf = (ctx: ExtensionContext) => scopeKey(ctx.cwd, ctx.sessionManager.getSessionId());
  const owners = new Map<string, ReturnType<typeof createOwner>>();

  let interacting = false;
  async function interact<T>(action: () => Promise<T>): Promise<T> {
    if (interacting) throw new Error("Another managed SSH interaction is in progress.");
    interacting = true;
    try { return await action(); }
    finally { interacting = false; }
  }
  function hasTerminal(ctx: ExtensionContext) {
    return process.platform !== "win32" && ctx.mode === "tui" && ctx.hasUI && localTty();
  }
  function requireTerminal(ctx: ExtensionContext, signal?: AbortSignal) {
    if (!hasTerminal(ctx)) {
      throw new Error("Managed SSH requires a local interactive Pi terminal with tmux on macOS or Linux.");
    }
    signal?.throwIfAborted();
  }
  function checkPermission() {
    let denied: string | undefined;
    pi.events?.emit(CHECK_PERMISSION, { reply: (reason: string | undefined) => { denied ??= reason; } });
    if (denied) throw new Error(denied);
  }

  function checkBackgroundPermission() {
    if (!pi.events) return;
    let published = false;
    let denied: string | undefined;
    const stop = pi.events.on(SANDBOX_POLICY, policy => {
      published = true;
      if (!isUnconfined(policy)) denied ??= "Sandbox: managed SSH requires Main confinement Off.";
      if (policy && typeof policy === "object" && "background" in policy && !isUnconfined(policy.background)) {
        denied ??= "Sandbox: managed SSH requires Background tasks confinement Off.";
      }
    });
    try { pi.events.emit(REQUEST_SANDBOX_POLICY, undefined); }
    finally { stop(); }
    if (denied) throw new Error(denied);
    if (!published) checkPermission();
  }

  function createOwner(ctx: ExtensionContext, scope: string) {
    const connections = new Map<string, Connection>();
    let notify: (() => void) | undefined;
    let disposed = false;
    let unregister: (() => void) | undefined;

    function setState(connection: Connection, state: Connection["state"]) {
      if (connection.state === state) return;
      connection.state = state;
      if (state === "closed") {
        // Keep a bounded recent history in the panel, including lost connections.
        const closed = [...connections.values()].filter(row => row.state === "closed");
        if (closed.length > MAX_CONNECTIONS) connections.delete(closed[0]!.id);
      }
      notify?.();
    }

    async function disconnect(connection: Connection) {
      if (connection.state === "closed") return;
      setState(connection, "disconnecting");
      connection.backgroundLifetime.abort();
      await connection.terminal?.close();
      setState(connection, "closed");
    }

    async function attach(connection: Connection, context: ExtensionContext, mode: "login" | "view" | "interactive", signal?: AbortSignal) {
      const attached = await context.ui.custom<boolean | SshLoginTimeout>((tui, _theme, _keys, done) => {
        // Suspend after Pi has mounted the component. Only tmux owns the real
        // terminal during login; its input and output never go through Pi.
        queueMicrotask(() => {
          tui.stop();
          process.stdout.write("\x1b[2J\x1b[H");
          const terminal = connection.terminal!;
          const attachment = mode === "login" ? terminal.login(signal) : mode === "view" ? terminal.view() : terminal.attach(signal);
          void attachment.then(() => true, error => error instanceof SshLoginTimeout ? error : false).then(ok => {
            tui.start();
            done(ok);
            tui.requestRender(true);
          });
        });
        return { render: () => [], invalidate() {} };
      });
      if (attached instanceof SshLoginTimeout) throw attached;
      if (!attached || disposed || signal?.aborted || connection.state === "closed" || connection.state === "disconnecting") {
        throw new Error("The SSH terminal closed before handoff.");
      }
    }

    async function approved(context: ExtensionContext, title: string, message: string, signal?: AbortSignal) {
      signal?.throwIfAborted();
      const answer = await context.ui.confirm(title, message, { signal });
      signal?.throwIfAborted();
      return answer;
    }

    async function readIdentity(connection: Connection, signal?: AbortSignal) {
      const [hostname, account, ...extra] = (await connection.terminal!.readIdentity(signal)).split("\n");
      if (extra.length) throw new Error("The SSH identity diagnostic returned an invalid result.");
      return identityFrom(hostname, account);
    }

    async function use<T>(connection: Connection, action: () => Promise<T>): Promise<T> {
      if (connection.busy || disposed) throw new Error("The managed SSH connection is busy or unavailable.");
      connection.busy = true;
      try { return await action(); }
      finally { connection.busy = false; }
    }

    async function handoff<T>(connection: Connection, action: () => Promise<T>): Promise<T> {
      return use(connection, async () => {
        if (connection.backgroundChannels) throw new Error("The managed SSH connection is busy with background operations.");
        connection.handingOff = true;
        try { return await action(); }
        finally { connection.handingOff = false; }
      });
    }

    async function closeOnFailure<T>(connection: Connection, action: () => Promise<T>): Promise<T> {
      try { return await action(); }
      catch (error) {
        await disconnect(connection).catch(() => ctx.ui.notify("Could not confirm the SSH disconnect. Use Disconnect to try again.", "error"));
        throw error;
      }
    }

    function requireConnected(connection: Connection) {
      if (disposed || connection.state !== "connected") throw new Error("The managed SSH connection is not connected.");
    }

    function requireBackgroundConnection(connection: Connection) {
      requireConnected(connection);
      if (scopeOf(ctx) !== scope) throw new Error("No managed SSH connection with that ID belongs to this Pi session.");
      if (connection.handingOff) throw new Error("The managed SSH terminal is in use.");
    }

    function admitBackground(connection: Connection) {
      requireBackgroundConnection(connection);
      checkBackgroundPermission();
      requireBackgroundConnection(connection);
    }

    async function useBackground<T>(connection: Connection, action: () => Promise<T>): Promise<T> {
      if (connection.backgroundChannels >= MAX_BACKGROUND_CHANNELS) {
        throw new Error("The managed SSH connection has no free background channels. Try again later.");
      }
      connection.backgroundChannels++;
      try { return await action(); }
      finally { connection.backgroundChannels--; }
    }

    async function backgroundIdentity(connection: Connection) {
      admitBackground(connection);
      // Concurrent callers can share a fresh read only within this connection.
      const pending = connection.backgroundIdentity ??= useBackground(connection, () => closeOnFailure(connection, async () => {
        const identity = await readIdentity(connection, connection.backgroundLifetime.signal);
        requireBackgroundConnection(connection);
        if (connection.identity && !sameIdentity(connection.identity, identity)) throw new Error("The SSH target changed.");
        if (!connection.identity) {
          connection.identity = identity;
          notify?.();
        }
        return identity;
      }));
      try {
        const identity = await pending;
        requireBackgroundConnection(connection);
        return { ...identity };
      } finally {
        if (connection.backgroundIdentity === pending) connection.backgroundIdentity = undefined;
      }
    }

    function target(connection: Connection) {
      const { identity, host } = connection;
      return identity ? `${identity.account}@${identity.hostname}` : host;
    }

    async function view(connection: Connection) {
      await handoff(connection, async () => {
        requireConnected(connection);
        checkPermission();
        await attach(connection, ctx, "view");
      });
    }

    async function reopen(connection: Connection, context: ExtensionContext, signal?: AbortSignal) {
      return handoff(connection, async () => {
        requireConnected(connection);
        if (!await approved(context, "Open SSH terminal",
          `Open the interactive terminal for ${target(connection)}? Typed commands will go to this host.`, signal)) {
          throw new Error("SSH reopen declined.");
        }
        requireConnected(connection);
        checkPermission();
        await closeOnFailure(connection, () => attach(connection, context, "interactive", signal));
      });
    }

    async function verify(connection: Connection, context: ExtensionContext, action: "identity" | "disk" | "command", signal?: AbortSignal) {
      const approveRead = async (what: string) => {
        if (!await approved(context, "Run read-only SSH diagnostic", `Read ${what} on ${target(connection)}?`, signal)) {
          throw new Error("SSH diagnostic declined.");
        }
        requireConnected(connection);
        checkPermission();
      };
      const confirmTarget = action !== "command" && !connection.diagnosticTargetConfirmed;
      if (!connection.identity || action === "identity" || confirmTarget) {
        if (action !== "command") await approveRead("the hostname and login account");
        const identity = await closeOnFailure(connection, () => readIdentity(connection, signal));
        requireConnected(connection);
        if (connection.identity && !sameIdentity(connection.identity, identity)) {
          await disconnect(connection);
          throw new Error("The SSH target changed.");
        }
        if (confirmTarget) {
          if (!await approved(context, "Confirm SSH diagnostic target",
            `${connection.host} reports ${identity.account}@${identity.hostname}. Confirm this SSH target?`, signal)) {
            throw new Error("SSH target declined.");
          }
          requireConnected(connection);
          if (connection.identity && !sameIdentity(connection.identity, identity)) {
            await disconnect(connection);
            throw new Error("The SSH target changed.");
          }
          connection.diagnosticTargetConfirmed = true;
        }
        if (!connection.identity) {
          connection.identity = identity;
          notify?.();
        }
        return { identity, approveRead };
      }
      return { identity: connection.identity, approveRead };
    }

    const provider = {
      id: PROVIDER_ID,
      label: "Background Tasks",
      priority: 21,
      visibleCount: () => [...connections.values()].filter(row => row.state === "connected" || row.state === "waiting for login").length,
      listRows: () => [...connections.values()].map(connection => {
        const { id, host, state, identity } = connection;
        const statusTone = state === "connected" ? "running" : state === "closed" ? "muted" : "warning";
        return {
          id, providerId: PROVIDER_ID, name: `SSH ${host}`, status: state, kind: "ssh connection", statusTone,
          enterAction: state === "connected" ? "view read-only" : undefined,
          closeAction: state === "closed" ? "dismiss" : "disconnect",
          elapsed: "", primary: [state, identity && `${identity.account}@${identity.hostname}`].filter(Boolean).join(" · "),
          sortStartedAt: connection.started,
        };
      }),
      detail: (id: string) => {
        const connection = connections.get(id);
        if (!connection) return null;
        const { host, state, identity } = connection;
        const statusTone = state === "connected" ? "running" : state === "closed" ? "muted" : "warning";
        return {
          id, providerId: PROVIDER_ID, title: `SSH ${host}`, status: state, statusTone,
          metadata: [
            { label: "target", value: host },
            ...(identity ? [{ label: "hostname", value: identity.hostname }, { label: "account", value: identity.account }] : []),
          ],
          evidence: { label: "", text: "" },
          footerActions: state === "closed" ? ["x Dismiss"] : [
            ...(state === "connected" ? ["Enter View read-only"] : []), "x Disconnect",
          ],
        };
      },
      armCloseLabel: (row: { status: string }) => row.status === "closed" ? "x again to dismiss" : "x again to disconnect",
      close: (id: string) => {
        const connection = connections.get(id);
        if (!connection || disposed) return { id, providerId: PROVIDER_ID, action: "missing" };
        if (connection.state === "closed") {
          connections.delete(id);
          notify?.();
          return { id, providerId: PROVIDER_ID, action: "dismissed" };
        }
        void disconnect(connection).catch(error => ctx.ui.notify(error.message, "error"));
        return { id, providerId: PROVIDER_ID, action: "requested" };
      },
      handleDetailInput: (id: string, key: string) => {
        const connection = connections.get(id);
        if ((key !== "enter" && key !== "o") || disposed || connection?.state !== "connected") return false;
        if (!ctx.isIdle()) {
          ctx.ui.notify("Wait for the current turn to finish before opening the SSH terminal.", "warning");
          return true;
        }
        queueMicrotask(() => void interact(() => view(connection)).catch(error => ctx.ui.notify(error.message, "error")));
        return true;
      },
      onVisibleChanged: (changed: () => void) => { notify = changed; return () => { notify = undefined; }; },
    };
    pi.events?.emit(REGISTER_PROVIDER, { ctx, provider, registered: (dispose: () => void) => { unregister = dispose; } });

    function matchingConnection(key: string) {
      const matches = [...connections.values()].filter(row => row.connectionKey === key && row.state !== "closed");
      if (matches.length > 1) throw new Error("Multiple SSH connections match this target. Choose a session_id.");
      return matches[0];
    }

    return {
      resolveBackgroundChannel(id: string): ManagedSshBackgroundChannel | undefined {
        const connection = connections.get(id);
        if (!connection) return;
        try { admitBackground(connection); }
        catch { return; }
        return Object.freeze<ManagedSshBackgroundChannel>({
          target: connection.host,
          retain() {
            requireBackgroundConnection(connection);
            const task = Symbol();
            connection.backgroundTasks.add(task);
            return () => { connection.backgroundTasks.delete(task); };
          },
          identity: () => backgroundIdentity(connection),
          async run(expected, command, maxBufferBytes, timeoutMs) {
            admitBackground(connection);
            const identity = identityFrom(expected?.hostname, expected?.account);
            if (connection.identity && !sameIdentity(connection.identity, identity)) {
              throw new Error("The expected SSH target does not match this connection.");
            }
            if (maxBufferBytes !== undefined && (!Number.isSafeInteger(maxBufferBytes) || maxBufferBytes <= 0)) {
              throw new Error("SSH maxBufferBytes must be a positive integer.");
            }
            if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_TIMEOUT_MS)) {
              throw new Error(`SSH timeoutMs must be positive and at most ${MAX_TIMEOUT_MS}.`);
            }
            return useBackground(connection, () => closeOnFailure(connection, async () => {
              const result = await connection.terminal!.runBackground(identity, command, maxBufferBytes,
                timeoutMs, connection.backgroundLifetime.signal).catch(() => {
                throw new Error("SSH outcome unknown. The command was not retried.");
              });
              if (connection.state !== "connected" || (!result.timedOut && (result.exitCode === null || result.exitCode === 255))) {
                throw new Error("SSH outcome unknown. The command was not retried.");
              }
              requireBackgroundConnection(connection);
              return result;
            }));
          },
        });
      },
      matchingId(ssh: ResolvedSshIdentity) {
        return matchingConnection(connectionKey(ssh.target, ssh))?.id;
      },
      async open(context: ExtensionContext, host: string, signal?: AbortSignal, options: { promptedSsh?: ResolvedSshIdentity; newConnection?: boolean } = {}) {
        if (!validTarget(host)) {
          throw new Error("Use an SSH Host alias or user@host for the target.");
        }
        signal?.throwIfAborted();
        if (disposed) throw new Error("SSH login cancelled.");
        checkPermission();
        const { promptedSsh, newConnection } = options;
        const key = connectionKey(host, promptedSsh);
        const existing = newConnection ? undefined : matchingConnection(key);
        if (existing) {
          requireConnected(existing);
          return { connection: existing, reused: true };
        }
        if ([...connections.values()].filter(row => row.state !== "closed").length >= MAX_CONNECTIONS) throw new Error("Disconnect an SSH connection before opening another.");
        const connection: Connection = {
          id: randomUUID(), connectionKey: key, started: Date.now(), host, state: "waiting for login", busy: true, handingOff: false,
          // remote_bash only opens a managed login after detecting an input prompt.
          interactiveLogin: promptedSsh !== undefined,
          backgroundChannels: 0, backgroundTasks: new Set(), backgroundLifetime: new AbortController(),
        };
        connections.set(connection.id, connection);
        notify?.();
        try {
          return await closeOnFailure(connection, async () => {
            connection.terminal = await startManagedTerminal(host, context.cwd, () => {
              void disconnect(connection).catch(error => {
                if (!disposed) context.ui.notify(error.message, "error");
              });
            }, promptedSsh);
            if (disposed || connection.state !== "waiting for login" || signal?.aborted) {
              await connection.terminal.close();
              throw new Error("SSH login cancelled.");
            }
            if (await connection.terminal.needsLoginInput(signal)) {
              connection.interactiveLogin = true;
              await attach(connection, context, "login", signal);
            }
            signal?.throwIfAborted();
            if (disposed || connection.state !== "waiting for login") throw new Error("SSH login cancelled.");
            setState(connection, "connected");
            return { connection, reused: false };
          });
        } finally { connection.busy = false; }
      },
      async runCommand(context: ExtensionContext, signal: AbortSignal | undefined, ...[id, command, run]: Parameters<RunManagedCommand>) {
        const connection = connections.get(id);
        if (!connection || disposed) throw new Error("No managed SSH connection with that ID belongs to this Pi session.");
        return use(connection, async () => {
          requireConnected(connection);
          const { identity } = await verify(connection, context, "command", signal);
          signal?.throwIfAborted();
          requireConnected(connection);
          checkPermission();
          return closeOnFailure(connection, async () => {
            const result = await run(connection.terminal!.commandSpec(identity, command));
            if (!result.timedOut && !signal?.aborted &&
                (connection.state !== "connected" || result.exitCode === null || result.exitCode === 255)) {
              throw new Error("SSH outcome unknown. The command was not retried.");
            }
            return { target: connection.host, result };
          });
        });
      },
      async perform(context: ExtensionContext, id: string, action: "disk" | "identity" | "terminal" | "disconnect", signal?: AbortSignal, userRequested?: boolean) {
        const connection = connections.get(id);
        if (!connection || disposed) throw new Error("No managed SSH connection with that ID belongs to this Pi session.");
        if (action === "terminal") {
          await reopen(connection, context, signal);
          return "SSH terminal handed back to Pi.";
        }
        if (action === "disconnect") {
          await handoff(connection, () => {
            if (connection.backgroundTasks.size) {
              throw new Error("Background jobs or watches still need this SSH connection. Keep it open until they finish. To disconnect manually, press x twice in Work Navigator.");
            }
            if (connection.interactiveLogin && connection.state === "connected") requireUserRequestedClose(userRequested);
            return disconnect(connection);
          });
          return "SSH connection closed.";
        }
        return use(connection, async () => {
          requireConnected(connection);
          const { identity, approveRead } = await verify(connection, context, action, signal);
          if (action === "identity") return `${identity.hostname}\n${identity.account}`;
          await approveRead("root filesystem usage");
          return closeOnFailure(connection, async () => {
            const output = await connection.terminal!.readDisk(identity, signal);
            if (!/^Filesystem +1024-blocks +Used +Available +Capacity +Mounted on\n[ -~]+ +\d+ +\d+ +-?\d+ +\d+% +\/$/.test(output)) {
              throw new Error("The SSH disk diagnostic returned an invalid result.");
            }
            return output;
          });
        });
      },
      async dispose() {
        disposed = true;
        unregister?.();
        await Promise.allSettled([...connections.values()].map(disconnect));
        connections.clear();
      },
    };
  }

  let stopResolving: (() => void) | undefined;
  function listenForBackgroundChannels() {
    stopResolving ??= pi.events?.on(RESOLVE_BACKGROUND_CHANNEL, event => {
      if (!event || typeof event !== "object") return;
      const { cwd, ownerSessionId, sessionId, reply } = event as Partial<ResolveBackgroundChannelRequest>;
      if (typeof cwd !== "string" || typeof ownerSessionId !== "string" || typeof sessionId !== "string" || typeof reply !== "function") return;
      const channel = owners.get(scopeKey(cwd, ownerSessionId))?.resolveBackgroundChannel(sessionId);
      if (channel) reply(channel);
    });
  }
  listenForBackgroundChannels();

  function ownerFor(ctx: ExtensionContext) {
    const scope = scopeOf(ctx);
    let owner = owners.get(scope);
    if (!owner) {
      owner = createOwner(ctx, scope);
      owners.set(scope, owner);
      listenForBackgroundChannels();
    }
    return owner;
  }

  pi.on("session_shutdown", async (_event, ctx) => {
    const key = scopeOf(ctx);
    const owner = owners.get(key);
    owners.delete(key);
    if (!owners.size) {
      stopResolving?.();
      stopResolving = undefined;
    }
    await owner?.dispose();
  });

  pi.registerTool({
    name: "ssh_session",
    label: "Managed SSH",
    description: "Open or reuse a persistent SSH connection to a target alias or user@host in this workspace and Pi session. Connections expire after 24 hours even during active use. OpenSSH handles ProxyJump and private authentication. Opening runs no diagnostics. Request identity or disk only when needed. The user can view the terminal read-only in Work Navigator. The terminal action requests interactive access. Shared menus are unsupported. Requires local tmux.",
    promptSnippet: "Keep an SSH connection open for ongoing work or interactive login",
    promptGuidelines: [
      "Prefer ssh_session for ongoing work on one host, even without a password. Use it for interactive authentication (password or MFA) or when asked to keep a connection open. Never request credentials in chat.",
      "Reuse a matching ssh_session or open one and keep it open while related work continues across commands and turns, including waits, background jobs, watches and verification. Pass its session_id to remote_bash for each requested command.",
      "Keep interactive SSH logins (password, passphrase, MFA or other login prompts) open across tasks, including those opened by remote_bash. Use ssh_session disconnect with user_requested:true only when the user explicitly asks to disconnect.",
      "After all related work finishes, ssh_session disconnect may clean up a silent login you opened for that task. Leave pre-existing sessions and connections the user asked to keep open until the user asks to disconnect.",
      "If the user only asks to connect, stop after connecting and leave ssh_session open. Request identity or disk only when asked. Use terminal only for the user's own interactive input.",
    ],
    parameters: Parameters,
    async execute(_call, params, signal, _update, ctx) {
      requireTerminal(ctx, signal);
      return interact(async () => {
        const scope = scopeOf(ctx);
        if ("bastion" in params || "jump_host" in params) throw new Error(MENU_LIMIT);
        const reply = (text: string, session_id: string) => ({ content: [{ type: "text" as const, text }], details: { session_id } });
        if (params.action === "open") {
          if (!params.host || params.session_id !== undefined) throw new Error("Opening SSH requires a host and no session ID.");
          const { connection, reused } = await ownerFor(ctx).open(ctx, params.host, signal, { newConnection: params.new_connection === true });
          const connected = `SSH connected to ${connection.host}. Session ID ${connection.id}.\nFor requested commands, use remote_bash with {"session_id":"${connection.id}","command":"..."}.`;
          const note = reused ? "Reused an existing SSH login. Leave it open unless the user asks to disconnect."
            : connection.interactiveLogin ? keepInteractiveLogin : "SSH login completed without input.";
          return reply(`${connected}\n${note}`, connection.id);
        }
        if (params.new_connection !== undefined) throw new Error("new_connection is only valid for ssh_session open.");
        const owner = owners.get(scope);
        const id = params.session_id;
        if (!id || params.host !== undefined) throw new Error("Use only the session ID to act on an existing SSH connection.");
        if (!(["identity", "disk", "terminal", "disconnect"] as const).includes(params.action)) throw new Error("Unsupported managed SSH action.");
        if (!owner) throw new Error("No managed SSH connection with that ID belongs to this Pi session.");
        return reply(await owner.perform(ctx, id, params.action, signal, params.user_requested), id);
      });
    },
  });

  const run = (ctx: ExtensionContext, signal: AbortSignal | undefined, ...args: Parameters<RunManagedCommand>) =>
    interact(async () => {
      requireTerminal(ctx, signal);
      checkPermission();
      const owner = owners.get(scopeOf(ctx));
      if (!owner) throw new Error("No managed SSH connection with that ID belongs to this Pi session.");
      return owner.runCommand(ctx, signal, ...args);
    });
  function automaticLogin(ctx: ExtensionContext, signal: AbortSignal | undefined, ssh: ResolvedSshIdentity) {
    // Arbitrary -o options can change the destination or run a local program.
    // Never give those overrides an interactive terminal or drop them on reuse.
    if (!hasTerminal(ctx) || !validTarget(ssh.target) || Object.keys(ssh.options ?? {}).length) return;
    checkPermission();
    const scope = scopeOf(ctx);
    return {
      existingId: owners.get(scope)?.matchingId(ssh),
      open: () => interact(async () => {
        requireTerminal(ctx, signal);
        if (scope !== scopeOf(ctx)) throw new Error("SSH login cancelled.");
        const { connection } = await ownerFor(ctx).open(ctx, ssh.target, signal, { promptedSsh: ssh });
        return connection.id;
      }),
    };
  }
  return { run, automaticLogin };
}
