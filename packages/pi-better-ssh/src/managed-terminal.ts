import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);
const config = `set-option -g history-limit 0
set-option -g status 3
set-option -g status-style bg=green,fg=black
set-option -g status-format[0] 'Done at the shell? SSH stays connected.'
set-option -g status-format[1] 'Return to Pi   #[bold]F12'
set-option -g status-format[2] 'or #[bold]Ctrl+B#[nobold], release, then #[bold]D'
bind-key -n F12 detach-client
`;

export interface ManagedTerminal {
  attach(signal?: AbortSignal): Promise<void>;
  readIdentity(signal?: AbortSignal): Promise<string>;
  readDisk(identity: SshIdentity, signal?: AbortSignal): Promise<string>;
  prepareMenuRead(action: "verify" | "identity" | "disk", expected?: SshIdentity): {
    command: string;
    start(): Promise<void>;
    result(signal?: AbortSignal): Promise<SshIdentity & { disk?: string }>;
  };
  close(): Promise<void>;
}

export type SshIdentity = { hostname: string; account: string };

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

export async function startManagedTerminal(host: string, cwd: string, sharedTerminal: boolean, lost: () => void): Promise<ManagedTerminal> {
  const directory = await mkdtemp(join(process.env.TMUX_TMPDIR || "/tmp", "pi-ssh-"));
  const configPath = join(directory, "tmux.conf");
  const base = ["-S", join(directory, "socket"), "-f", configPath];
  const control = join(directory, "control");
  const binding = `pi_ssh_${randomUUID().replaceAll("-", "")}`;
  const env = { ...process.env, TMUX: "" };
  const tmux = async (...args: string[]) => {
    try {
      await exec("tmux", [...base, ...args], { cwd, env, timeout: 3_000, maxBuffer: 4096 });
    } catch {
      throw new Error("Could not control the local SSH terminal. Check that tmux and OpenSSH are installed.");
    }
  };
  const mux = sharedTerminal ? ["-o", "ControlMaster=no", "-o", "ControlPath=none"] : ["-M", "-S", control, "-o", "ControlPersist=no"];
  const ssh = ["ssh", "-tt", ...mux, "-o", "ClearAllForwardings=yes",
    "-o", "ForwardAgent=no", "-o", "ForwardX11=no", "-o", "PermitLocalCommand=no",
    "-o", "EscapeChar=none", "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=2", "--", host];
  try {
    await writeFile(configPath, config, { mode: 0o600 });
    await tmux("new-session", "-d", "-s", "ssh", "-x", "90", "-y", "24", ...ssh);
  } catch (error) {
    await tmux("kill-server").catch(() => undefined);
    await rm(directory, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }

  // Watch the lifetime of the outer connection. A menu can keep that
  // connection open after the selected shell exits. Only the operator can see it.
  const observer = spawn("tmux", [...base, "-C", "attach-session", "-f", "no-output,ignore-size", "-t", "=ssh"], {
    cwd, env, stdio: ["pipe", "ignore", "ignore"],
  });
  let observerExited = false;
  let closing = false;
  let closure: Promise<void> | undefined;

  function close(): Promise<void> {
    if (closure) return closure;
    closing = true;
    closure = (async () => {
      try { await tmux("kill-server"); }
      catch {
        if (!observerExited) throw new Error("Could not confirm that the local SSH terminal closed.");
      }
      await rm(directory, { recursive: true, force: true });
    })().catch(error => { closure = undefined; throw error; });
    return closure;
  }

  function disconnected() {
    if (closing) return;
    void close().catch(() => undefined);
    lost();
  }

  observer.on("error", disconnected);
  observer.on("exit", () => { observerExited = true; disconnected(); });
  observer.stdin.on("error", disconnected);
  observer.stdin.write("set-option -s exit-unattached on\n");

  async function readDirect(command: string, signal?: AbortSignal): Promise<string> {
    signal?.throwIfAborted();
    if (closing || sharedTerminal) throw new Error("This SSH connection cannot run a direct diagnostic.");
    // Use a command channel on the existing master. ProxyCommand=false blocks
    // fallback to a fresh connection if the master goes away.
    try {
      const result = await exec("ssh", ["-F", "/dev/null", "-n", "-T", "-S", control, "-o", "ControlMaster=no",
        "-o", "ProxyCommand=false", "--", host, command], { cwd, env, signal, timeout: 8_000, maxBuffer: 4096 });
      if (closing) throw new Error();
      return result.stdout.trim();
    } catch {
      throw new Error("No verified SSH result. No diagnostic was retried.");
    }
  }

  return {
    async attach(signal) {
      signal?.throwIfAborted();
      if (closing) throw new Error("The SSH terminal is unavailable.");
      // Only the attached terminal reads keystrokes or displays pane output.
      await new Promise<void>((resolve, reject) => {
        const client = spawn("tmux", [...base, "attach-session", "-t", "=ssh"], { cwd, env, signal, stdio: "inherit" });
        const failed = () => reject(new Error("Could not attach to the local SSH terminal."));
        client.on("error", failed);
        client.on("exit", code => code === 0 ? resolve() : failed());
      });
    },
    readIdentity(signal) { return readDirect("hostname && id -un", signal); },
    readDisk(identity, signal) {
      return readDirect(`test "$(hostname)" = ${shellQuote(identity.hostname)} && test "$(id -un)" = ${shellQuote(identity.account)} && LC_ALL=C df -Pk /`, signal);
    },
    prepareMenuRead(action, expected) {
      if (closing || !sharedTerminal) throw new Error("This SSH connection cannot run a menu diagnostic.");
      if (action !== "verify" && !expected) throw new Error("Verify the selected SSH target first.");
      const token = randomUUID().replaceAll("-", "");
      const destination = join(directory, `${token}.json`);
      const parser = fileURLToPath(new URL("./managed-result.mjs", import.meta.url));
      const filter = [process.execPath, parser, token, destination, action].map(shellQuote).join(" ");
      // The operator runs the whole block. Only the login shell keeps the
      // binding. Never send keys to a pane that could now be a menu.
      const verify = action === "verify";
      const command = [
        ...(verify ? ["{", `${binding}=$$ &&`, "("] : ["(", `test "\${${binding}-}" = "$$" &&`]),
        "_pi_host=$(hostname) &&", "_pi_user=$(id -un) &&",
        ...(expected ? [
          `test "$_pi_host" = ${shellQuote(expected.hostname)} &&`,
          `test "$_pi_user" = ${shellQuote(expected.account)} &&`,
        ] : []),
        ...(action === "disk" ? ["_pi_disk=$(LC_ALL=C df -Pk /) &&"] : []),
        `_pi_token=${token} &&`,
        `printf '\\nPI_SSH_BEGIN_%s\\n' "$_pi_token" &&`,
        `printf '%s\\n' "$_pi_host" "$_pi_user" &&`,
        ...(action === "disk" ? [`printf '%s\\n' "$_pi_disk" &&`] : []),
        `printf 'PI_SSH_END_%s\\n' "$_pi_token"`,
        ")",
        ...(verify ? ["}"] : []),
      ].join("\n");
      return {
        command,
        async start() { await tmux("pipe-pane", "-O", "-t", "%0", filter); },
        async result(signal) {
          try {
            // The detached client can exit before the pipe child handles the
            // last bytes already sent by the foreground command.
            for (let attempt = 0; attempt < 10 && !closing; attempt++) {
              signal?.throwIfAborted();
              try { return JSON.parse(await readFile(destination, "utf8")); }
              catch (error) {
                if ((error as NodeJS.ErrnoException).code !== "ENOENT") break;
                await delay(50, undefined, { signal });
              }
            }
            throw new Error("No complete SSH response.");
          } finally {
            if (!closing) await tmux("pipe-pane", "-t", "%0");
            await rm(destination, { force: true });
          }
        },
      };
    },
    close,
  };
}
