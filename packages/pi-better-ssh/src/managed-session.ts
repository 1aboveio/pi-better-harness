import { randomUUID } from "node:crypto";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { RunManagedCommand } from "./remote-bash.js";
import { Type } from "typebox";
import { startManagedTerminal, type ManagedTerminal, type SshIdentity } from "./managed-terminal.js";

const PROVIDER_ID = "managed-ssh";
const REGISTER_PROVIDER = "pi-better-background-tasks:register-session-provider";
const CHECK_PERMISSION = "pi-better-ssh:check-managed-terminal";
const TARGET = /^[a-zA-Z0-9_][a-zA-Z0-9_.-]*(?:\$?@[a-zA-Z0-9][a-zA-Z0-9_.:-]*)?$/;
const MAX_CONNECTIONS = 16;
const MENU_LIMIT = "Shared menus are unsupported. Use a target SSH alias with ProxyJump in SSH config.";
const Parameters = Type.Object({
  action: Type.Union([Type.Literal("open"), Type.Literal("identity"), Type.Literal("disk"), Type.Literal("terminal"), Type.Literal("disconnect")]),
  host: Type.Optional(Type.String({ description: "Requested target alias or user@host. Required for open only." })),

  session_id: Type.Optional(Type.String({ description: "ID returned by ssh_session open. Required for actions on an existing connection." })),
}, { additionalProperties: false });

type Connection = {
  id: string;
  started: number;
  host: string;
  identity?: SshIdentity;
  state: "waiting for login" | "connected" | "disconnecting" | "closed";
  busy: boolean;
  terminal?: ManagedTerminal;
};

// Only a direct, single-target interactive request can replace the open prompt.
// Quoted instructions, commands with extra arguments and ambiguous prose fall back to confirmation.
function requestedHost(text: string): string | undefined {
  const input = text.trim().replace(/^(?:请\s*|please\s+)/i, "");
  const prefix = /^(?:ssh(?:\s+to)?\s+|(?:open|start)\s+(?:a\s+)?(?:managed\s+)?ssh\s+(?:connection|session)\s+to\s+)/i;
  const chinese = /^(?:用\s*)?ssh\s*(?:到|连接到?)\s*/i;
  const command = chinese.exec(input) ?? prefix.exec(input);
  if (!command) return;
  const target = input.slice(command[0].length)
    .replace(/[。！!]$/, "")
    .replace(/[，,]? *(?:并且?)?保持(?: *ssh *)?(?:连接|链接|会话)(?:打开)?$/i, "")
    .replace(/,? +and keep (?:it|the connection) open$/i, "")
    .trim().replace(/^`([^`]+)`\.?$/, "$1");
  return TARGET.test(target) ? target : undefined;
}

function identityFrom(hostname: string | undefined, account: string | undefined): SshIdentity {
  if (!hostname || !/^[a-zA-Z0-9_.-]{1,253}$/.test(hostname) ||
      !account || account.length > 128 || !/^[a-zA-Z0-9_.@\\-]+\$?$/.test(account)) {
    throw new Error("The selected shell did not return a valid host and effective account.");
  }
  return { hostname, account };
}

export function registerManagedSsh(pi: ExtensionAPI, localTty = () => Boolean(process.stdin.isTTY && process.stdout.isTTY)) {
  // Pi scopes this extension instance to its session lifecycle. Keep ownership
  // explicit even when the same module is cached across foreground sessions.
  const scopeOf = (ctx: ExtensionContext) => JSON.stringify([ctx.cwd, ctx.sessionManager.getSessionId()]);
  const owners = new Map<string, ReturnType<typeof createOwner>>();
  let request: { scope: string; prompt: string; host: string; active: boolean } | undefined;
  pi.on("input", (event, ctx) => {
    const host = event.source === "interactive" && !event.streamingBehavior && requestedHost(event.text);
    request = host ? { scope: scopeOf(ctx), prompt: event.text, host, active: false } : undefined;
  });
  pi.on("before_agent_start", (event, ctx) => {
    if (request && !request.active && "prompt" in event && request.scope === scopeOf(ctx) && request.prompt === event.prompt) request.active = true;
    else request = undefined;
  });
  pi.on("agent_end", () => { request = undefined; });
  let interacting = false;
  async function interact<T>(action: () => Promise<T>): Promise<T> {
    if (interacting) throw new Error("Another managed SSH interaction is in progress.");
    interacting = true;
    try { return await action(); }
    finally { interacting = false; }
  }
  function requireTerminal(ctx: ExtensionContext, signal?: AbortSignal) {
    if (process.platform === "win32" || ctx.mode !== "tui" || !ctx.hasUI || !localTty()) {
      throw new Error("Managed SSH requires a local interactive Pi terminal with tmux on macOS or Linux.");
    }
    signal?.throwIfAborted();
  }
  function checkPermission() {
    let denied: string | undefined;
    pi.events?.emit(CHECK_PERMISSION, { reply: (reason: string | undefined) => { denied ??= reason; } });
    if (denied) throw new Error(denied);
  }
  function createOwner(ctx: ExtensionContext) {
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
      await connection.terminal?.close();
      setState(connection, "closed");
    }

    async function attach(connection: Connection, context: ExtensionContext, mode: "login" | "view" | "interactive", signal?: AbortSignal) {
      const attached = await context.ui.custom<boolean>((tui, _theme, _keys, done) => {
        // Suspend after Pi has mounted the component. Only tmux owns the real
        // terminal during login; its input and output never go through Pi.
        queueMicrotask(() => {
          tui.stop();
          process.stdout.write("\x1b[2J\x1b[H");
          const terminal = connection.terminal!;
          const attachment = mode === "login" ? terminal.login(signal) : mode === "view" ? terminal.view() : terminal.attach(signal);
          void attachment.then(() => true, () => false).then(ok => {
            tui.start();
            done(ok);
            tui.requestRender(true);
          });
        });
        return { render: () => [], invalidate() {} };
      });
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

    function target(connection: Connection) {
      const { identity, host } = connection;
      return identity ? `${identity.account}@${identity.hostname}` : host;
    }

    async function view(connection: Connection) {
      await use(connection, async () => {
        requireConnected(connection);
        checkPermission();
        await attach(connection, ctx, "view");
      });
    }

    async function reopen(connection: Connection, context: ExtensionContext, signal?: AbortSignal) {
      return use(connection, async () => {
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

    async function verify(connection: Connection, context: ExtensionContext, refresh: boolean, signal?: AbortSignal) {
      const approveRead = async (what: string) => {
        if (!await approved(context, "Run read-only SSH diagnostic", `Read ${what} on ${target(connection)}?`, signal)) {
          throw new Error("SSH diagnostic declined.");
        }
        requireConnected(connection);
        checkPermission();
      };
      if (!connection.identity || refresh) {
        await approveRead("the hostname and login account");
        const identity = await closeOnFailure(connection, () => readIdentity(connection, signal));
        requireConnected(connection);
        if (!connection.identity) {
          if (!await approved(context, "Confirm SSH diagnostic target",
            `${connection.host} reports ${identity.account}@${identity.hostname}. Confirm this SSH target?`, signal)) {
            throw new Error("SSH target declined.");
          }
          requireConnected(connection);
          connection.identity = identity;
          notify?.();
        } else if (identity.hostname !== connection.identity.hostname || identity.account !== connection.identity.account) {
          await disconnect(connection);
          throw new Error("The confirmed SSH diagnostic target changed.");
        }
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

    return {
      async open(context: ExtensionContext, host: string, signal?: AbortSignal) {
        if (!TARGET.test(host) || host.length > 253) {
          throw new Error("Use an SSH Host alias or user@host for the target.");
        }
        if ([...connections.values()].filter(row => row.state !== "closed").length >= MAX_CONNECTIONS) throw new Error("Disconnect an SSH connection before opening another.");
        const requested = request?.active && request.scope === scopeOf(context) && request.host === host;
        request = undefined;
        if ((!requested && !await approved(context, "Open SSH connection", `Connect to ${host} using your SSH config?`, signal)) || disposed) {
          throw new Error("SSH login cancelled.");
        }
        checkPermission();
        const connection: Connection = { id: randomUUID(), started: Date.now(), host, state: "waiting for login", busy: true };
        connections.set(connection.id, connection);
        notify?.();
        try {
          return await closeOnFailure(connection, async () => {
            connection.terminal = await startManagedTerminal(host, context.cwd, () => {
              void disconnect(connection).catch(error => {
                if (!disposed) context.ui.notify(error.message, "error");
              });
            });
            if (disposed || connection.state !== "waiting for login" || signal?.aborted) {
              await connection.terminal.close();
              throw new Error("SSH login cancelled.");
            }
            await attach(connection, context, "login", signal);
            setState(connection, "connected");
            return connection;
          });
        } finally { connection.busy = false; }
      },
      async runCommand(context: ExtensionContext, signal: AbortSignal | undefined, ...[id, command, run]: Parameters<RunManagedCommand>) {
        const connection = connections.get(id);
        if (!connection || disposed) throw new Error("No managed SSH connection with that ID belongs to this Pi session.");
        return use(connection, async () => {
          requireConnected(connection);
          const { identity } = await verify(connection, context, false, signal);
          if (!await approved(context, "Run SSH command",
            `Run on ${target(connection)} via ${connection.host} in a fresh shell?\n${command}`, signal)) {
            throw new Error("SSH command declined.");
          }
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
      async perform(context: ExtensionContext, id: string, action: "disk" | "identity" | "terminal" | "disconnect", signal?: AbortSignal) {
        const connection = connections.get(id);
        if (!connection || disposed) throw new Error("No managed SSH connection with that ID belongs to this Pi session.");
        if (action === "terminal") {
          await reopen(connection, context, signal);
          return "SSH terminal handed back to Pi.";
        }
        if (action === "disconnect") {
          if (!await approved(context, "Disconnect SSH", `Close the SSH connection to ${target(connection)}?`, signal)) throw new Error("SSH disconnect cancelled.");
          await disconnect(connection);
          return "SSH connection closed.";
        }
        return use(connection, async () => {
          requireConnected(connection);
          const { identity, approveRead } = await verify(connection, context, action === "identity", signal);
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

  pi.on("session_shutdown", async (_event, ctx) => {
    request = undefined;
    const key = scopeOf(ctx);
    const owner = owners.get(key);
    owners.delete(key);
    await owner?.dispose();
  });

  pi.registerTool({
    name: "ssh_session",
    label: "Managed SSH",
    description: "Open a persistent SSH connection to a target alias or user@host. OpenSSH handles ProxyJump and private authentication. Opening runs no diagnostics. Request identity or disk only when needed. The user can view the terminal read-only in Work Navigator. The terminal action requests interactive access. Shared menus are unsupported. Requires local tmux.",
    promptSnippet: "Keep an SSH connection open for ongoing work or interactive login",
    promptGuidelines: [
      "Prefer ssh_session for ongoing work on one host, even without a password. Use it for interactive authentication (password or MFA) or when asked to keep a connection open. Never request credentials in chat.",
      "Reuse a matching session or open one and keep it open while related work continues. Pass its session_id to remote_bash for each requested command.",
      "If the user only asks to connect, stop after connecting. Request identity or disk only when asked. Use terminal only for the user's own interactive input.",
    ],
    parameters: Parameters,
    async execute(_call, params, signal, _update, ctx) {
      requireTerminal(ctx, signal);
      return interact(async () => {
        const scope = scopeOf(ctx);
        if ("bastion" in params || "jump_host" in params) throw new Error(MENU_LIMIT);
        const reply = (text: string, session_id: string) => ({ content: [{ type: "text" as const, text }], details: { session_id } });
        let owner = owners.get(scope);
        if (params.action === "open") {
          if (!params.host || params.session_id !== undefined) throw new Error("Opening SSH requires a host and no session ID.");
          if (!owner) { owner = createOwner(ctx); owners.set(scope, owner); }
          const connection = await owner.open(ctx, params.host, signal);
        const connected = `SSH connected to ${connection.host}. Session ID ${connection.id}.\nFor requested commands, use remote_bash with {"session_id":"${connection.id}","command":"..."}.`;
          return reply(connected, connection.id);
        }
        const id = params.session_id;
        if (!id || params.host !== undefined) throw new Error("Use only the session ID to act on an existing SSH connection.");
        if (!(["identity", "disk", "terminal", "disconnect"] as const).includes(params.action)) throw new Error("Unsupported managed SSH action.");
        if (!owner) throw new Error("No managed SSH connection with that ID belongs to this Pi session.");
        return reply(await owner.perform(ctx, id, params.action, signal), id);
      });
    },
  });

  return (ctx: ExtensionContext, signal: AbortSignal | undefined, ...args: Parameters<RunManagedCommand>) =>
    interact(async () => {
      requireTerminal(ctx, signal);
      checkPermission();
      const owner = owners.get(scopeOf(ctx));
      if (!owner) throw new Error("No managed SSH connection with that ID belongs to this Pi session.");
      return owner.runCommand(ctx, signal, ...args);
    });
}
