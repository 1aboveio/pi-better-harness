import { execFile, spawn } from "node:child_process";
import { existsSync, watch } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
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
  login(signal?: AbortSignal): Promise<void>;
  attach(signal?: AbortSignal): Promise<void>;
  readIdentity(signal?: AbortSignal): Promise<string>;
  readDisk(identity: SshIdentity, signal?: AbortSignal): Promise<string>;
  close(): Promise<void>;
}

export type SshIdentity = { hostname: string; account: string };

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

export async function startManagedTerminal(host: string, cwd: string, lost: () => void): Promise<ManagedTerminal> {
  const directory = await mkdtemp(join(process.env.TMUX_TMPDIR || "/tmp", "pi-ssh-"));
  const configPath = join(directory, "tmux.conf");
  const base = ["-S", join(directory, "socket"), "-f", configPath];
  const control = join(directory, "control");
  const env = { ...process.env, TMUX: "" };
  const tmux = async (...args: string[]) => {
    try {
      const { stdout } = await exec("tmux", [...base, ...args], { cwd, env, timeout: 3_000, maxBuffer: 4096 });
      return stdout;
    } catch {
      throw new Error("Could not control the local SSH terminal. Check that tmux and OpenSSH are installed.");
    }
  };
  const ssh = ["ssh", "-tt", "-M", "-S", control, "-o", "ControlPersist=no", "-o", "ClearAllForwardings=yes",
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

  // Observe connection lifetime without receiving any terminal output.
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
    if (closing) throw new Error("The SSH terminal is unavailable.");
    // Use a command channel on the existing master. ProxyCommand=false blocks
    // fallback to a fresh connection if the master goes away.
    try {
      const result = await exec("ssh", ["-F", "/dev/null", "-n", "-T", "-S", control, "-o", "ControlMaster=no",
        "-o", "ProxyCommand=false", "--", host, command], { cwd, env, signal, timeout: 8_000, maxBuffer: 4096 });
      if (closing) throw new Error();
      return result.stdout.trim();
    } catch {
      throw new Error("SSH outcome unknown. No diagnostic was retried.");
    }
  }

  async function attach(signal?: AbortSignal, login = false) {
    signal?.throwIfAborted();
    if (closing) throw new Error("The SSH terminal is unavailable.");
    const client = spawn("tmux", [...base, "attach-session", "-t", "=ssh"], { cwd, env, signal, stdio: "inherit" });
    let checking = false;
    async function check() {
      if (checking || closing || !existsSync(control)) return;
      checking = true;
      try {
        // -O check is local to the control socket. It cannot initiate a login.
        await exec("ssh", ["-F", "/dev/null", "-S", control, "-O", "check", "--", host],
          { cwd, env, signal, timeout: 3000, maxBuffer: 4096 });
        // A key login may finish before tmux registers the attaching client.
        for (let attempt = 0; attempt < 5 && !closing && client.exitCode === null; attempt++) {
          const clients = await tmux("list-clients", "-F", "#{client_pid} #{client_name}");
          const row = clients.split("\n").find(line => line.startsWith(`${client.pid} `));
          if (row && client.exitCode === null && !client.signalCode) {
            await tmux("detach-client", "-t", row.slice(row.indexOf(" ") + 1));
            return;
          }
          await delay(50, undefined, { signal });
        }
      } catch {
        // The manual shortcuts remain available if the local check fails.
      }
    }
    const watcher = login ? watch(directory, () => void check()) : undefined;
    watcher?.on("error", () => watcher.close());
    if (login) void check();
    try {
      await new Promise<void>((resolve, reject) => {
        const failed = () => reject(new Error("Could not attach to the local SSH terminal."));
        client.on("error", failed);
        client.on("exit", code => code === 0 ? resolve() : failed());
      });
    } finally {
      watcher?.close();
    }
  }

  return {
    login(signal) { return attach(signal, true); },
    attach,
    readIdentity(signal) { return readDirect("hostname && id -un", signal); },
    readDisk(identity, signal) {
      return readDirect(`test "$(hostname)" = ${shellQuote(identity.hostname)} && test "$(id -un)" = ${shellQuote(identity.account)} && LC_ALL=C df -Pk /`, signal);
    },
    close,
  };
}
