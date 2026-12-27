import { execFile, spawn, type ChildProcess } from "node:child_process";
import { existsSync, watch, type FSWatcher } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { createProcessRemoteRunner } from "./process-runner.js";
import type { CommandResult, CommandSpec, ResolvedSshIdentity } from "./shared-ssh-core/index.js";

const exec = promisify(execFile);
const backgroundRunner = createProcessRemoteRunner({ retainFullOutput: false });
const BACKGROUND_CHANNEL_TIMEOUT_MS = 30_000;
const LOGIN_TIMEOUT_MS = 30_000;

export class SshLoginTimeout extends Error {
  constructor() { super(`SSH login timed out after ${LOGIN_TIMEOUT_MS / 1000} seconds without an input prompt.`); }
}

// Only an empty marker reaches Pi. The private pane supplies the answer
// directly to OpenSSH via its askpass pipe, including for ProxyJump.
const askpass = `#!/bin/bash -p
# An interrupted read otherwise looks like an empty answer to OpenSSH.
cancel() {
  [ "$PPID" -gt 1 ] && kill -TERM "$PPID" 2>/dev/null
  exit 1
}
trap cancel HUP INT TERM
exec 3<>/dev/tty || cancel
printf '%s' "$1" >&3 || cancel
if [ "$SSH_ASKPASS_PROMPT" = none ]; then
  printf '\\n' >&3
  : > "$0.notice" || exit 1
  exit 0
fi
trap '/bin/rm -f "$0.request"' EXIT
: > "$0.request" || cancel
unset answer
IFS= read -rs answer <&3 || cancel
printf '\\n' >&3
printf '%s\\n' "$answer"
`;
// ProxyCommand can bypass askpass and read /dev/tty itself. Job control
// stops the SSH process group on that read. Give it the pane immediately,
// but don't request UI for the remote shell switching to raw mode after auth.
// macOS Bash 3.2 only returns from wait on stop in interactive mode.
const monitorLogin = `
set +o history
exec 2>/dev/null
control=$1
shift
"$@" </dev/tty 2>/dev/tty &
pid=$!
trap 'kill -HUP -- "-$pid" 2>/dev/null; exit 1' HUP TERM
wait %1
status=$?
case $status in
  $((128 + $(kill -l TTIN)))|$((128 + $(kill -l TTOU))))
    if [ ! -e "$control" ]; then
      # Only a read (TTIN) is evidence that the proxy needs user input.
      if [ "$status" -eq $((128 + $(kill -l TTIN))) ]; then : > "$SSH_ASKPASS.request"
      else : > "$SSH_ASKPASS.notice"; fi
    fi
    fg %1 >/dev/null 2>&1 ;;
  *) exit "$status" ;;
esac
`;
const config = `set-option -g history-limit 0
set-option -g status 3
set-option -g status-interval 0
set-hook -g client-detached 'set-option -g status-interval 0'
set-option -g status-style bg=green,fg=black
set-option -g status-format[0] 'Done at the shell? SSH stays connected.'
set-option -g status-format[1] 'Return to Pi   #[bold]F12'
set-option -g status-format[2] 'or #[bold]Ctrl+B#[nobold], release, then #[bold]D'
bind-key -n F12 detach-client
`;

export interface ManagedTerminal {
  needsLoginInput(signal?: AbortSignal): Promise<boolean>;
  login(signal?: AbortSignal): Promise<void>;
  attach(signal?: AbortSignal): Promise<void>;
  view(): Promise<void>;
  readIdentity(signal?: AbortSignal): Promise<string>;
  readDisk(identity: SshIdentity, signal?: AbortSignal): Promise<string>;
  commandSpec(identity: SshIdentity, command: string): CommandSpec;
  runBackground(identity: SshIdentity, command: string, maxBufferBytes: number | undefined,
    timeoutMs: number | undefined, signal: AbortSignal): Promise<CommandResult>;
  close(): Promise<void>;
}

export type SshIdentity = { hostname: string; account: string };

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function verifyTarget(identity: SshIdentity) {
  return `test "$(hostname)" = ${shellQuote(identity.hostname)} && test "$(id -un)" = ${shellQuote(identity.account)}`;
}

export async function startManagedTerminal(host: string, cwd: string, lost: () => void, overrides?: ResolvedSshIdentity): Promise<ManagedTerminal> {
  const directory = await mkdtemp(join(process.env.TMUX_TMPDIR || "/tmp", "pi-ssh-"));
  const configPath = join(directory, "tmux.conf");
  const base = ["-S", join(directory, "socket"), "-f", configPath];
  const control = join(directory, "control");
  const askpassPath = join(directory, "askpass");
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
    "-o", "EscapeChar=none", "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=2",
    ...(overrides?.port ? ["-p", String(overrides.port)] : []),
    ...(overrides?.identityFile ? ["-i", overrides.identityFile] : []),
    ...(overrides?.jump ? ["-J", overrides.jump] : []),
    "--", host];
  try {
    await writeFile(configPath, config, { mode: 0o600 });
    await writeFile(askpassPath, askpass, { mode: 0o700 });
    await tmux("new-session", "-d", "-s", "ssh", "-x", "90", "-y", "24",
      "-e", `SSH_ASKPASS=${askpassPath}`, "-e", "SSH_ASKPASS_REQUIRE=force",
      "-e", "HISTFILE=/dev/null", "/bin/bash", "--noprofile", "--norc", "-pic", monitorLogin, "pi-ssh", control, ...ssh);
  } catch (error) {
    await tmux("kill-server").catch(() => undefined);
    await rm(directory, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }

  // Observe connection lifetime without receiving any terminal output.
  const observer = spawn("tmux", [...base, "-C", "attach-session", "-f", "no-output,ignore-size", "-t", "=ssh"], {
    cwd, env, stdio: ["pipe", "ignore", "ignore"],
  });
  const observerExited = new Promise<void>(resolve => observer.once("exit", () => resolve()));
  const closed = new AbortController();
  let closing = false;
  let closure: Promise<void> | undefined;

  function close(): Promise<void> {
    if (closure) return closure;
    closing = true;
    closed.abort();
    closure = (async () => {
      // The master can survive its tmux pane. Stop it before removing the socket.
      if (existsSync(control)) await controlCommand("exit").catch(() => undefined);
      try { await tmux("kill-server"); }
      catch {
        // The last pane can exit before kill-server runs. Its observer may
        // report that exit just after the tmux client reports no server.
        let timer: NodeJS.Timeout | undefined;
        try {
          await Promise.race([observerExited, new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error("Could not confirm that the local SSH terminal closed.")), 3000);
          })]);
        } finally { clearTimeout(timer); }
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
  observer.on("exit", disconnected);
  observer.stdin.on("error", disconnected);
  observer.stdin.write("set-option -s exit-unattached on\n");

  // ProxyCommand=false blocks a fresh connection if this master disappears.
  function channelArgs(command: string) {
    if (closing) throw new Error("The SSH terminal is unavailable.");
    return ["-F", "/dev/null", "-n", "-T", "-S", control, "-o", "ControlMaster=no",
      "-o", "ProxyCommand=false", "--", host, command];
  }

  function commandSpec(identity: SshIdentity, command: string): CommandSpec {
    const guarded = `${verifyTarget(identity)} || exit 255; ${command}`;
    return { argv: ["ssh", ...channelArgs(guarded)], shell: false, cwd, env };
  }

  async function readDirect(command: string, signal?: AbortSignal): Promise<string> {
    signal?.throwIfAborted();
    try {
      const result = await exec("ssh", channelArgs(command), { cwd, env, signal, timeout: 8_000, maxBuffer: 4096 });
      if (closing) throw new Error();
      return result.stdout.trim();
    } catch {
      throw new Error("SSH outcome unknown. No diagnostic was retried.");
    }
  }

  async function controlCommand(action: "check" | "exit", signal?: AbortSignal) {
    await exec("ssh", ["-F", "/dev/null", "-S", control, "-O", action, "--", host],
      { cwd, env, signal, timeout: 1000, maxBuffer: 4096 });
  }

  // Keep the same deadline when a notice moves login into the foreground.
  let loginExpiresAt: number | undefined;
  async function waitForLogin(signal: AbortSignal, allowPrompt: boolean): Promise<"prompt" | "ready"> {
    signal.throwIfAborted();
    const event = await new Promise<"prompt" | "ready">((resolve, reject) => {
      let watcher: FSWatcher | undefined;
      let fallback: NodeJS.Timeout | undefined;
      let deadline: NodeJS.Timeout | undefined;
      const stop = () => {
        watcher?.close();
        clearInterval(fallback);
        clearTimeout(deadline);
        signal.removeEventListener("abort", cancel);
      };
      const cancel = () => { stop(); reject(new Error("SSH login cancelled or disconnected.")); };
      const check = (expired = false) => {
        if (existsSync(control)) { stop(); resolve("ready"); return; }
        // Only an outstanding read suspends the deadline. A notice (e.g. a
        // security key hint) opens the pane but does not wait for typed input.
        if (existsSync(`${askpassPath}.request`)) {
          clearTimeout(deadline);
          deadline = undefined;
          loginExpiresAt = undefined;
          if (allowPrompt) { stop(); resolve("prompt"); }
          return;
        }
        if (expired) { stop(); reject(new SshLoginTimeout()); return; }
        if (!deadline) {
          const now = performance.now();
          loginExpiresAt ??= now + LOGIN_TIMEOUT_MS;
          deadline = setTimeout(() => check(true), Math.max(0, Math.ceil(loginExpiresAt - now)));
        }
        if (allowPrompt && existsSync(`${askpassPath}.notice`)) {
          stop(); resolve("prompt");
        }
      };
      const useFallback = () => {
        watcher?.close();
        fallback ??= setInterval(check, 250);
      };
      signal.addEventListener("abort", cancel, { once: true });
      // FSEvents can miss the first marker in a newly created tmux directory.
      if (process.platform === "darwin") useFallback();
      else {
        try { watcher = watch(directory, () => check()).once("error", useFallback); }
        catch { useFallback(); }
      }
      check();
    });
    if (event === "prompt") return event;
    // The socket can appear before the listener is ready. Only this local
    // check is retried, never the detach or a remote diagnostic.
    for (let remaining = 5; remaining > 0; remaining--) {
      signal.throwIfAborted();
      try {
        await controlCommand("check", signal);
        return "ready";
      } catch {
        if (remaining === 1) break;
        await delay(50, undefined, { signal });
      }
    }
    throw new Error("Could not verify the authenticated SSH connection.");
  }

  let authenticated = false;
  async function returnAfterLogin(client: ChildProcess, signal: AbortSignal) {
    await waitForLogin(signal, false);
    authenticated = true;
    // Authentication can finish before the foreground client registers.
    await exec("tmux", [...base, "wait-for", "login-attached"], { cwd, env, signal });
    if (closing || signal.aborted) return;
    const clients = await tmux("list-clients", "-F", "#{client_pid} #{client_name}");
    const row = clients.split("\n").find(line => line.startsWith(`${client.pid} `));
    if (row && !closing && !signal.aborted && client.exitCode === null && !client.signalCode) {
      await tmux("detach-client", "-t", row.slice(row.indexOf(" ") + 1));
    }
  }

  async function attach(mode: "login" | "view" | "interactive", signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (closing) throw new Error("The SSH terminal is unavailable.");
    const args = [...base, "attach-session", "-t", "=ssh"];
    if (mode === "login") {
      // Animate in tmux's own status line. Keep the host fixed as the dots change.
      const dots = "#{?#{m:*[02468],%S},.. ,#{?#{m:*[159],%S},.  ,...}}";
      args.push(";", "set-option", "-g", "status-interval", "1",
        ";", "set-option", "-g", "status-format[0]", `Connecting${dots}  ${host}`,
        ";", "wait-for", "-S", "login-attached");
    }
    if (mode === "view") {
      // Enforce read-only input at the tmux client. No pane text crosses into Pi.
      args.push("-r", ";", "bind-key", "-n", "Escape", "detach-client",
        ";", "set-option", "-g", "status-format[0]", `Read-only  |  SSH ${host}`,
        ";", "set-option", "-g", "status-format[1]", "Esc  Return to Pi",
        ";", "set-option", "-g", "status-format[2]", "SSH stays connected");
    }
    if (mode === "interactive") {
      args.push(";", "unbind-key", "-n", "Escape", ";", "source-file", configPath);
    }
    const client = spawn("tmux", args, { cwd, env, signal, stdio: "inherit" });
    const lifetime = new AbortController();
    const checkSignal = signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal;
    try {
      await new Promise<void>((resolve, reject) => {
        // Abort can emit error before tmux has released the real terminal.
        let failed = false;
        let loginFailure: SshLoginTimeout | undefined;
        client.on("error", () => { failed = true; });
        client.once("close", code => {
          if (loginFailure) reject(loginFailure);
          else if (failed || code !== 0) reject(new Error("Could not attach to the local SSH terminal."));
          else resolve();
        });
        if (mode === "login") void returnAfterLogin(client, checkSignal).catch(error => {
          if (checkSignal.aborted || authenticated) return;
          if (error instanceof SshLoginTimeout) loginFailure = error;
          else failed = true;
          client.kill();
        });
      });
    } finally {
      lifetime.abort();
    }
    // Manual detach can precede authentication. Verify the local socket
    // before reporting a connection, without opening a remote command channel.
    if (mode === "login" && !authenticated) await controlCommand("check", signal);
  }

  return {
    async needsLoginInput(signal) {
      const pending = signal ? AbortSignal.any([signal, closed.signal]) : closed.signal;
      return await waitForLogin(pending, true) === "prompt";
    },
    login(signal) { return attach("login", signal); },
    attach(signal) { return attach("interactive", signal); },
    view() { return attach("view"); },
    readIdentity(signal) { return readDirect("hostname && id -un", signal); },
    readDisk(identity, signal) {
      return readDirect(`${verifyTarget(identity)} && LC_ALL=C df -Pk /`, signal);
    },
    commandSpec,
    async runBackground(identity, command, maxBufferBytes, timeoutMs, signal) {
      const result = await backgroundRunner.runOnce(commandSpec(identity, command), maxBufferBytes,
        timeoutMs ?? BACKGROUND_CHANNEL_TIMEOUT_MS, signal);
      // OpenSSH diagnostics can include its local control path.
      return { ...result, stdout: result.stdout.replaceAll(directory, "[private SSH directory]"),
        stderr: result.stderr.replaceAll(directory, "[private SSH directory]") };
    },
    close,
  };
}
