import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

const LOGIN_LIFETIME_SECONDS = 24 * 60 * 60;

// Each login owns a private tmux server. The control client loses stdin when
// Pi dies, even if a separate interactive or read-only client is attached.
// The deadline runs inside tmux so a blocked Pi event loop cannot extend it.
export async function startLoginServer(base: string[], session: string[], cwd: string, lost: () => void) {
  const owner = spawn("tmux", [...base, "-C", "new-session", "-f", "no-output,ignore-size", ...session,
    ";", "set-option", "-s", "exit-unattached", "on",
    ";", "set-option", "-gF", "@pi_owner", "#{client_name}",
    ";", "set-hook", "-g", "client-detached[1]", 'if-shell -F "#{==:#{hook_client},#{@pi_owner}}" kill-server',
    ";", "run-shell", "-bC", "-d", String(LOGIN_LIFETIME_SECONDS), "kill-server",
    ";", "display-message", "-p", "pi-ssh-ready",
  ], { cwd, env: { ...process.env, TMUX: "" }, stdio: ["pipe", "pipe", "ignore"] });

  // Wait for acknowledgement of both guards before handing off the login.
  // no-output suppresses pane data. Discard all control events after startup.
  const exited = new Promise<void>(resolve => owner.once("close", () => resolve()));
  await new Promise<void>((resolve, reject) => {
    const lines = createInterface({ input: owner.stdout });
    const fail = () => {
      clearTimeout(timer);
      lines.close();
      owner.stdin.destroy();
      reject(new Error("Could not start the private SSH terminal. Check that tmux 3.2 or later is installed."));
    };
    const timer = setTimeout(fail, 3000);
    owner.once("error", fail);
    owner.stdin.once("error", fail);
    lines.once("error", fail);
    owner.once("close", fail);
    lines.on("line", line => {
      if (line.startsWith("%error ")) return fail();
      if (line !== "pi-ssh-ready") return;
      clearTimeout(timer);
      lines.close();
      owner.off("close", fail);
      owner.stdout.once("error", () => owner.stdin.destroy());
      owner.stdout.resume();
      resolve();
    });
  });
  void exited.then(lost);
  return { exited };
}