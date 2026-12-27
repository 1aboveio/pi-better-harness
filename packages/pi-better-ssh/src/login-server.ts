import { spawn } from "node:child_process";

const LOGIN_LIFETIME_SECONDS = 24 * 60 * 60;

// Only Pi owns the write end. A single blocking read ends on parent death,
// deliberate closure or the deadline, even when Pi's event loop is stopped.
// A multiplexing master can survive a hangup, so close its private socket too.
const guardLogin = `
seconds=$1 control=$2 host=$3 node=$4
shift 4
tmux "$@" </dev/null >/dev/null || exit 1
trap '' PIPE
printf 'ready\\n'
IFS= read -r -t "$seconds"
if [ -n "$control" ] && [ -e "$control" ]; then
  # A wedged master can accept the socket and never reply. Bound this local
  # request without depending on a platform-specific timeout executable.
  "$node" --input-type=commonjs -e '
    require("node:child_process").spawnSync("ssh", process.argv.slice(1), {
      stdio: "ignore", timeout: 1000, killSignal: "SIGKILL"
    });
  ' -- -F /dev/null -S "$control" -O exit -- "$host" </dev/null >/dev/null 2>&1
fi
exec tmux "$1" "$2" kill-server </dev/null >/dev/null
`;

export async function startLoginServer(base: string[], session: string[], cwd: string, lost: () => void,
  master?: { control: string; host: string }, lifetimeSeconds = LOGIN_LIFETIME_SECONDS) {
  const env = { ...process.env, TMUX: "" };
  const guard = spawn("/bin/bash", ["-pc", guardLogin, "pi-ssh-owner", String(lifetimeSeconds),
    master?.control ?? "", master?.host ?? "", process.execPath, ...base, "new-session", "-d", ...session],
    { cwd, env, detached: true, stdio: ["pipe", "pipe", "ignore"] });
  const exited = new Promise<void>(resolve => guard.once("close", () => resolve()));
  const release = () => guard.stdin.destroy();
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

  // Observe remote logout without attaching to the pane or reading its output.
  const observer = spawn("tmux", [...base, "wait-for", "pi-ssh-closed"], { cwd, env, stdio: "ignore" });
  observer.once("error", release);
  observer.once("close", release);
  void exited.then(lost);
  return { exited };
}