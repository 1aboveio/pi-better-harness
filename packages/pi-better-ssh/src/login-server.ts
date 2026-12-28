import { execFile, spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";

const exec = promisify(execFile);
const LOGIN_LIFETIME_SECONDS = 24 * 60 * 60;

// Only Pi owns the write end. It can send one identity after authentication.
// The second read keeps the original deadline. EOF means Pi died or closed it.
// A multiplexing master can survive a hangup, so close its private socket too.
const guardLogin = `
seconds=$1 control=$2 host=$3 node=$4 helper=$5
shift 5
tmux "$@" </dev/null >/dev/null || exit 1
SECONDS=0
trap '' PIPE
printf 'ready\\n'
if IFS= read -r -t "$seconds" identity; then
  remaining=$((seconds - SECONDS))
  if [ "$remaining" -gt 0 ]; then IFS= read -r -t "$remaining"; fi
else
  identity=
fi
if [ -n "$control" ] && [ -e "$control" ]; then
  "$node" --input-type=module -e "$helper" -- close "$control" "$host" "$identity" </dev/null >/dev/null 2>&1
fi
exec tmux "$1" "$2" kill-server </dev/null >/dev/null
`;

export async function startLoginServer(base: string[], name: string, args: string[], cwd: string, lost: () => void,
  master?: { control: string; host: string }, lifetimeSeconds = LOGIN_LIFETIME_SECONDS) {
  const env = { ...process.env, TMUX: "" };
  // Pin the cleanup code for this login, even if Pi is upgraded while it runs.
  const helper = master ? await readFile(new URL("./master-guard.mjs", import.meta.url), "utf8") : "";
  const guard = spawn("/bin/bash", ["-pc", guardLogin, "pi-ssh-owner", String(lifetimeSeconds),
    master?.control ?? "", master?.host ?? "", process.execPath, helper, ...base, "new-session", "-d", "-s", name, ...args],
    { cwd, env, detached: true, stdio: ["pipe", "pipe", "ignore"] });
  const exited = new Promise<void>(resolve => guard.once("close", () => resolve()));
  const release = () => guard.stdin.end();
  guard.stdin.on("error", release);
  guard.stdout.on("error", release);
  await new Promise<void>((resolve, reject) => {
    const fail = () => {
      clearTimeout(timer);
      release();
      reject(new Error("Could not start the private SSH terminal. Check that tmux 3.2 or later is installed."));
    };
    const timer = setTimeout(fail, 3000);
    guard.once("error", fail);
    guard.once("close", fail);
    guard.stdout.once("data", () => {
      clearTimeout(timer);
      guard.off("close", fail);
      resolve();
    });
  });

  // A wait-for client can outlive the last session on a fast login failure.
  // Follow the exact session without forwarding pane output or resizing it.
  const observer = spawn("tmux", [...base, "-C", "attach-session", "-f", "no-output,ignore-size", "-t", `=${name}`],
    { cwd, env, stdio: ["pipe", "ignore", "ignore"] });
  observer.stdin.on("error", release);
  observer.once("error", release);
  observer.once("close", release);
  void exited.then(lost);
  let recording: Promise<void> | undefined;
  async function checkMaster(signal?: AbortSignal) {
    if (!master) throw new Error("No managed SSH master.");
    const { control, host } = master;
    const { stderr } = await exec("ssh", ["-F", "/dev/null", "-S", control, "-O", "check", "--", host],
      { cwd, env, signal, timeout: 1000, killSignal: "SIGKILL" });
    const pid = /^Master running \(pid=(\d+)\)$/m.exec(stderr.replaceAll("\r", ""))?.[1];
    if (!pid) return;
    recording ??= exec(process.execPath, ["--input-type=module", "-e", helper, "--", "capture", control, host, pid],
      { cwd, env, timeout: 3000, killSignal: "SIGKILL" }).then(({ stdout }) => {
      if (stdout && guard.stdin.writable) guard.stdin.write(`${stdout}\n`);
    }).catch(() => { /* A graceful disconnect remains available without a verified PID. */ });
    await recording;
  }
  return { exited, release, checkMaster };
}