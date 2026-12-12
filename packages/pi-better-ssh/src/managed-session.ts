import { randomUUID } from "node:crypto";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { startManagedTerminal, type ManagedTerminal, type SshIdentity } from "./managed-terminal.js";

const PROVIDER_ID = "managed-ssh";
const REGISTER_PROVIDER = "pi-better-background-tasks:register-session-provider";
const CHECK_PERMISSION = "pi-better-ssh:check-managed-terminal";
const TARGET = /^[a-zA-Z0-9_][a-zA-Z0-9_.-]*(?:\$?@[a-zA-Z0-9][a-zA-Z0-9_.:-]*)?$/;
const MAX_CONNECTIONS = 16;
const Parameters = Type.Object({
  action: Type.Union([Type.Literal("open"), Type.Literal("identity"), Type.Literal("disk"), Type.Literal("terminal"), Type.Literal("disconnect")]),
  host: Type.Optional(Type.String({ description: "Requested target alias or user@host. Required for open only." })),
  bastion: Type.Optional(Type.String({ description: "Interactive SSH menu bastion alias or user@host, for open only. Omit for ordinary SSH, including ProxyJump aliases." })),
  session_id: Type.Optional(Type.String({ description: "ID returned by ssh_session open. Required for actions on an existing connection." })),
}, { additionalProperties: false });

type Connection = {
  id: string;
  started: number;
  host: string;
  bastion?: string;
  identity?: SshIdentity;
  state: "waiting for login" | "connected" | "disconnecting" | "closed";
  busy: boolean;
  terminal?: ManagedTerminal;
};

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
  let interacting = false;
  async function interact<T>(action: () => Promise<T>): Promise<T> {
    if (interacting) throw new Error("Another managed SSH interaction is in progress.");
    interacting = true;
    try { return await action(); }
    finally { interacting = false; }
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

    async function attach(connection: Connection, context: ExtensionContext, signal?: AbortSignal) {
      const attached = await context.ui.custom<boolean>((tui, _theme, _keys, done) => {
        // Suspend after Pi has mounted the component. Only tmux owns the real
        // terminal during login; its input and output never go through Pi.
        queueMicrotask(() => {
          tui.stop();
          process.stdout.write("\x1b[2J\x1b[H");
          void connection.terminal!.attach(signal).then(() => true, () => false).then(ok => {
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

    async function menuRead(connection: Connection, context: ExtensionContext, action: "verify" | "identity" | "disk", signal?: AbortSignal) {
      const expected = connection.identity;
      const request = connection.terminal!.prepareMenuRead(action, expected);
      const target = expected ? `${expected.account}@${expected.hostname}` : connection.host;
      const purpose = action === "verify" ? "Verify the selected shell" : action === "identity" ? "Read identity" : "Read root filesystem usage";
      if (!await approved(context, `${purpose}: ${target} via ${connection.bastion}`,
        `Copy the whole block. Choose Yes and run it once only at the original shell. Never paste at a menu or login prompt. Return with F12 after PI_SSH_END or if the shell is lost.\n\n${request.command}`, signal)) {
        throw new Error("SSH diagnostic declined.");
      }
      if (expected) requireConnected(connection);
      checkPermission();
      return closeOnFailure(connection, async () => {
        try {
          await request.start();
          await attach(connection, context, AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(120_000)]));
          const result = await request.result(signal);
          if (expected) requireConnected(connection);
          if (expected && (result.hostname !== expected.hostname || result.account !== expected.account)) throw new Error();
          if (action === "disk" && !result.disk) throw new Error();
          return result;
        } catch {
          throw new Error("SSH outcome unknown. No diagnostic was retried. Shared-menu diagnostics require the original POSIX shell and an intact response. Automatic execution is unsupported.");
        }
      });
    }

    async function handoff(connection: Connection, context: ExtensionContext, signal?: AbortSignal) {
      const terminal = connection.terminal!;
      await attach(connection, context, signal);
      let identity: SshIdentity;
      if (connection.bastion) {
        const result = await menuRead(connection, context, "verify", signal);
        identity = identityFrom(result.hostname, result.account);
      } else {
        if (!await approved(context, "Verify selected SSH host",
          "Allow Pi to read the hostname and effective SSH login account on this connection?", signal)) throw new Error("SSH handoff declined.");
        checkPermission();
        const [hostname, account, ...extra] = (await terminal.readIdentity(signal)).split("\n");
        if (extra.length) throw new Error("The SSH identity diagnostic returned an invalid result.");
        identity = identityFrom(hostname, account);
      }
      const route = connection.bastion ? ` via ${connection.bastion}` : "";
      if (!await approved(context, "Confirm SSH diagnostic target",
        `Use ${identity.account}@${identity.hostname} for ${connection.host}${route}?`, signal)) {
        throw new Error("SSH target declined.");
      }
      if (disposed || connection.state !== "waiting for login") throw new Error("The SSH terminal closed before handoff.");
      connection.identity = identity;
      setState(connection, "connected");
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
      if (connection.state !== "connected" || !connection.identity) throw new Error("The managed SSH connection is not connected.");
      return connection.identity;
    }

    async function reopen(connection: Connection, context: ExtensionContext, signal?: AbortSignal) {
      return use(connection, async () => {
        const identity = requireConnected(connection);
        if (!await approved(context, "Open SSH terminal",
          `Reopen the existing SSH terminal for ${identity.account}@${identity.hostname}?`, signal)) {
          throw new Error("SSH reopen declined.");
        }
        requireConnected(connection);
        checkPermission();
        await closeOnFailure(connection, async () => {
          setState(connection, "waiting for login");
          await attach(connection, context, signal);
          if (connection.bastion && !await approved(context, "Confirm selected SSH shell",
            `Are you still at the original ${identity.account}@${identity.hostname} shell? Choose No if the target changed or the menu returned.`, signal)) {
            throw new Error("The selected SSH shell is no longer confirmed.");
          }
          if (disposed || connection.state !== "waiting for login") throw new Error("The SSH terminal closed before handoff.");
          setState(connection, "connected");
        });
      });
    }

    const provider = {
      id: PROVIDER_ID,
      label: "Background Tasks",
      priority: 21,
      visibleCount: () => [...connections.values()].filter(row => row.state === "connected" || row.state === "waiting for login").length,
      listRows: () => [...connections.values()].map(connection => {
        const { id, host, state, identity, bastion } = connection;
        const statusTone = state === "connected" ? "running" : state === "closed" ? "muted" : "warning";
        return {
          id, providerId: PROVIDER_ID, name: `SSH ${host}`, status: state, kind: "ssh connection", statusTone,
          elapsed: "", primary: [state, identity && `${identity.account}@${identity.hostname}`, bastion && `via ${bastion}`].filter(Boolean).join(" · "),
          sortStartedAt: connection.started,
        };
      }),
      detail: (id: string) => {
        const connection = connections.get(id);
        if (!connection) return null;
        const { host, state, identity, bastion } = connection;
        const statusTone = state === "connected" ? "running" : state === "closed" ? "muted" : "warning";
        return {
          id, providerId: PROVIDER_ID, title: `SSH ${host}`, status: state, statusTone,
          metadata: [
            { label: "requested target", value: host },
            ...(bastion ? [{ label: "bastion", value: bastion }] : []),
            ...(identity ? [{ label: "selected host", value: identity.hostname }, { label: "effective account", value: identity.account }] : []),
            ...(bastion ? [{ label: "diagnostics", value: "Operator runs each approved block. Automatic execution unsupported." }] : []),
          ],
          evidence: { label: "SSH terminal", text: "Login stays in the local terminal. Pi receives validated diagnostic results only." },
          footerActions: state === "closed" ? ["x Dismiss"] : [
            ...(state === "connected" ? ["o Open terminal"] : []), "x Disconnect",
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
        if (key !== "o" || disposed || connection?.state !== "connected") return false;
        if (!ctx.isIdle()) {
          ctx.ui.notify("Wait for the current turn to finish before opening the SSH terminal.", "warning");
          return true;
        }
        queueMicrotask(() => void interact(() => reopen(connection, ctx)).catch(error => ctx.ui.notify(error.message, "error")));
        return true;
      },
      onVisibleChanged: (changed: () => void) => { notify = changed; return () => { notify = undefined; }; },
    };
    pi.events?.emit(REGISTER_PROVIDER, { ctx, provider, registered: (dispose: () => void) => { unregister = dispose; } });

    return {
      async open(context: ExtensionContext, host: string, bastion?: string, signal?: AbortSignal) {
        if (!TARGET.test(host) || host.length > 253 || (bastion !== undefined && (!TARGET.test(bastion) || bastion.length > 253))) {
          throw new Error("Use an SSH Host alias or user@host for the target and optional bastion.");
        }
        if ([...connections.values()].filter(row => row.state !== "closed").length >= MAX_CONNECTIONS) throw new Error("Disconnect an SSH connection before opening another.");
        const route = bastion ? `${host} via ${bastion}` : host;
        if (!await approved(context, "Open managed SSH connection",
          `Connect to ${route}? Complete login and return to Pi from the selected shell.`, signal) || disposed) {
          throw new Error("SSH login cancelled.");
        }
        checkPermission();
        const connection: Connection = { id: randomUUID(), started: Date.now(), host, bastion, state: "waiting for login", busy: true };
        connections.set(connection.id, connection);
        notify?.();
        try {
          return await closeOnFailure(connection, async () => {
            connection.terminal = await startManagedTerminal(bastion ?? host, context.cwd, Boolean(bastion), () => {
              void disconnect(connection).catch(error => {
                if (!disposed) context.ui.notify(error.message, "error");
              });
            });
            if (disposed || connection.state !== "waiting for login" || signal?.aborted) {
              await connection.terminal.close();
              throw new Error("SSH login cancelled.");
            }
            await handoff(connection, context, signal);
            return connection;
          });
        } finally { connection.busy = false; }
      },
      async perform(context: ExtensionContext, id: string, action: "disk" | "identity" | "terminal" | "disconnect", signal?: AbortSignal) {
        const connection = connections.get(id);
        if (!connection || disposed) throw new Error("No managed SSH connection with that ID belongs to this Pi session.");
        if (action === "terminal") {
          await reopen(connection, context, signal);
          return "SSH terminal handed back to Pi.";
        }
        if (action === "disconnect") {
          const route = connection.identity ? `${connection.identity.account}@${connection.identity.hostname}` : connection.host;
          if (!await approved(context, "Disconnect SSH", `Close the SSH connection to ${route}?`, signal)) throw new Error("SSH disconnect cancelled.");
          await disconnect(connection);
          return "SSH connection closed.";
        }
        return use(connection, async () => {
          const identity = requireConnected(connection);
          if (connection.bastion) {
            const result = await menuRead(connection, context, action, signal);
            return action === "identity" ? `${result.hostname}\n${result.account}` : result.disk!;
          }
          if (!await approved(context, "Run read-only SSH diagnostic",
            `Read ${action === "identity" ? "identity" : "root filesystem usage"} on ${identity.account}@${identity.hostname}?`, signal)) {
            throw new Error("SSH diagnostic declined.");
          }
          requireConnected(connection);
          checkPermission();
          const identityText = `${identity.hostname}\n${identity.account}`;

          return closeOnFailure(connection, async () => {
            if (action === "identity") {
              if (await connection.terminal!.readIdentity(signal) !== identityText) throw new Error("The confirmed SSH diagnostic target changed.");
              return identityText;
            }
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
    const key = scopeOf(ctx);
    const owner = owners.get(key);
    owners.delete(key);
    await owner?.dispose();
  });

  pi.registerTool({
    name: "ssh_session",
    label: "Managed SSH",
    description: "Open a persistent SSH connection in the local terminal. The user completes login and confirms the selected host and account. Use the returned ID for separately approved live identity and root filesystem reads. On shared menus the operator must run each block in the original shell; unattended execution is unsupported. Also supports terminal reattach and disconnect. Requires local tmux and a POSIX-compatible target shell.",
    promptSnippet: "Open and use a managed persistent SSH connection with user-approved read-only diagnostics",
    promptGuidelines: ["Use ssh_session by default when the user asks to open or keep an SSH connection. Use remote_bash for one-shot commands. Never request credentials in chat."],
    parameters: Parameters,
    async execute(_call, params, signal, _update, ctx) {
      if (process.platform === "win32" || ctx.mode !== "tui" || !ctx.hasUI || !localTty()) {
        throw new Error("Managed SSH requires a local interactive Pi terminal with tmux on macOS or Linux.");
      }
      signal?.throwIfAborted();
      return interact(async () => {
        const scope = scopeOf(ctx);
        const reply = (text: string, session_id: string) => ({ content: [{ type: "text" as const, text }], details: { session_id } });
        let owner = owners.get(scope);
        if (params.action === "open") {
          if (!params.host || params.session_id !== undefined) throw new Error("Opening SSH requires a host and no session ID.");
          if (!owner) { owner = createOwner(ctx); owners.set(scope, owner); }
          const connection = await owner.open(ctx, params.host, params.bastion, signal);
          const identity = connection.identity!;
          const connected = `SSH connected to ${identity.account}@${identity.hostname}. Session ID ${connection.id}.`;
          return reply(connection.bastion ? `${connected} Shared menu: operator must run each approved diagnostic in the original shell. Automatic execution unsupported.` : connected, connection.id);
        }
        const id = params.session_id;
        if (!id || params.host !== undefined || params.bastion !== undefined) throw new Error("Use only the session ID to act on an existing SSH connection.");
        if (!(["identity", "disk", "terminal", "disconnect"] as const).includes(params.action)) throw new Error("Unsupported managed SSH action.");
        if (!owner) throw new Error("No managed SSH connection with that ID belongs to this Pi session.");
        return reply(await owner.perform(ctx, id, params.action, signal), id);
      });
    },
  });
}
