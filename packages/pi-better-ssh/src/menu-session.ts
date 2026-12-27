import { execFile, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { keepInteractiveLogin, requireUserRequestedClose, userRequestedClose } from "./login-policy.js";
import { startLoginServer } from "./login-server.js";

const exec = promisify(execFile);
type Session = { id: string; owner: string; socket: string; identity: string; busy: boolean };

function stop(session: Session) {
  spawnSync("tmux", ["-L", session.socket, "kill-server"], { stdio: "ignore", timeout: 2000 });
}

export async function inspectMenuSession(session: Pick<Session, "id" | "socket">, action: "identity" | "disk", install = false) {
  const tmux = (...args: string[]) => exec("tmux", ["-L", session.socket, ...args], { timeout: 2000, maxBuffer: 512 * 1024 });
  const key = session.id.replaceAll("-", "");
  const tag = randomUUID().replaceAll("-", "");
  // After handoff only opaque request words enter the terminal. A closed reader
  // cannot turn a queued diagnostic into a shell command on another host.
  if (install) {
    const reader = `while read -r req; do case "$req" in ${key}I*) op=I;; ${key}D*) op=D;; *) break;; esac; printf '\\nBEGIN_%s\\n' "$req"; if [ "$op" = I ]; then hostname && id -un; else df -Pk /; fi; printf 'END_%s_%s\\n' "$req" "$?"; done`;
    await tmux("send-keys", "-t", "%0", "-l", `sh -c '${reader.replaceAll("'", "'\\''")}'`);
    await tmux("send-keys", "-t", "%0", "Enter");
  }
  const word = key + (action === "identity" ? "I" : "D") + tag;
  await tmux("send-keys", "-t", "%0", "-l", word);
  await tmux("send-keys", "-t", "%0", "Enter");
  const deadline = Date.now() + 6000;
  while (Date.now() < deadline) {
    const { stdout } = await tmux("capture-pane", "-p", "-J", "-t", "%0", "-S", "-100");
    const lines = stdout.split("\n").map(line => line.trimEnd());
    const begin = lines.indexOf(`BEGIN_${word}`);
    const end = lines.findIndex((line, i) => i > begin && line.startsWith(`END_${word}_`));
    if (begin >= 0 && end > begin) {
      if (lines[end] !== `END_${word}_0`) throw new Error("Remote diagnostic failed.");
      return lines.slice(begin + 1, end).join("\n");
    }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error("No complete response from selected host. Connection closed.");
}

export function registerMenuSession(pi: ExtensionAPI) {
  const sessions = new Map<string, Session>();
  const close = (s: Session) => { sessions.delete(s.id); stop(s); };
  pi.on("session_shutdown", async (_event, ctx) => {
    for (const s of sessions.values()) if (s.owner === ctx.sessionManager.getSessionId()) close(s);
  });
  pi.registerTool({
    name: "ssh_menu_session", label: "Bastion diagnostics",
    description: "Open an interactive bastion login, then read identity or root filesystem usage in that same session. Reuse across tasks. Close with user_requested:true only on explicit user request. Local Pi terminal with tmux required.",
    parameters: Type.Object({
      action: Type.Union([Type.Literal("open"), Type.Literal("identity"), Type.Literal("disk"), Type.Literal("close")]),
      host: Type.Optional(Type.String()), session_id: Type.Optional(Type.String()), user_requested: userRequestedClose,
    }),
    async execute(_call, params, signal, _update, ctx) {
      if (ctx.mode !== "tui" || !process.stdin.isTTY || !process.stdout.isTTY) throw new Error("A local interactive Pi terminal is required.");
      const owner = ctx.sessionManager.getSessionId();
      let s = sessions.get(params.session_id ?? "");
      const reply = (text: string) => ({ content: [{ type: "text" as const, text }], details: {} });
      if (params.action === "open") {
        const host = params.host;
        if (!host || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(host)) throw new Error("Specify one SSH host alias.");
        if (!await ctx.ui.confirm("Open SSH login", `Connect to ${host}? At the selected host shell, press F12 to return to Pi.`)) throw new Error("Login cancelled.");
        const id = randomUUID();
        s = { owner, id, socket: `pi-menu-${id}`, identity: "", busy: true };
        sessions.set(id, s);
        const socket = s.socket;
        try {
          await startLoginServer(["-L", socket, "-f", "/dev/null"], ["-s", "login", "ssh", "-tt", "-o", "ControlMaster=no", "--", host],
            ctx.cwd, () => sessions.delete(id));
          const status = await ctx.ui.custom<number | null>((tui, _theme, _keys, done) => {
            tui.stop();
            try {
              const result = spawnSync("tmux", [
                "-L", socket, "bind-key", "-n", "F12", "detach-client",
                ";", "set-option", "status-left-length", "40",
                ";", "set-option", "status-left", "[Pi SSH | F12: return to Pi] ",
                ";", "attach-session", "-t", "login",
              ], { stdio: "inherit", env: { ...process.env, TMUX: "" } });
              if (result.error) throw result.error;
              done(result.status);
            } finally { tui.start(); tui.requestRender(true); }
            return { render: () => [], invalidate() {} };
          });
          if (status !== 0 || signal?.aborted || !await ctx.ui.confirm("Verify selected server", "Did you reach the target shell? Run hostname and id -un to identify it?")) throw new Error("Handoff cancelled.");
          s.identity = await inspectMenuSession(s, "identity", true);
          if (!await ctx.ui.confirm("Confirm diagnostic target", s.identity)) throw new Error("Target declined.");
          s.busy = false;
          return reply(`Session ${id}\n${s.identity}\n${keepInteractiveLogin}`);
        } catch (error) { close(s); throw error; }
      }
      if (!s || s.owner !== owner || s.busy) throw new Error("Session missing or busy.");
      if (params.action === "close") {
        requireUserRequestedClose(params.user_requested);
        close(s);
        return reply("Connection closed.");
      }
      s.busy = true;
      try {
        const command = params.action === "disk" ? "df -Pk /" : "hostname && id -un";
        if (!await ctx.ui.confirm("Run diagnostic", `${s.identity}\n${command}`) || signal?.aborted) throw new Error("Diagnostic cancelled.");
        try { return reply(await inspectMenuSession(s, params.action)); }
        catch (error) { close(s); throw error; }
      } finally { s.busy = false; }
    },
  });
}
