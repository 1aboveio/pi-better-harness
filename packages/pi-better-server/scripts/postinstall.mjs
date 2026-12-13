import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Keep the lifecycle process independent of the installer, npm's pipes and
// the working directory that a subsequent npm update can retire.
async function postinstall() {
  if (process.env.PI_SERVER_COMMAND || process.env.PI_OFFLINE === "1" ||
      process.env.npm_config_offline === "true" || process.env.npm_config_dry_run === "true") return;
  const script = fileURLToPath(import.meta.url);
  const packageDir = dirname(dirname(script));
  if (process.argv[2] === "--prepare") {
    const { prepareInstalledRuntime } = await import("../dist/install.mjs");
    await prepareInstalledRuntime(packageDir, resolve(process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent")));
    return;
  }
  // Workspace installs build the archives later, in the repository postinstall.
  if (!packageDir.split(/[/\\]/).includes("node_modules")) return;
  const env = { ...process.env };
  for (const name of Object.keys(env)) {
    if (["NODE_OPTIONS", "NODE_CHANNEL_FD", "PI_SERVER_INSTALLER_PRELOAD"].includes(name.toUpperCase())) delete env[name];
  }
  if (env.PI_CODING_AGENT_DIR) env.PI_CODING_AGENT_DIR = resolve(env.PI_CODING_AGENT_DIR);
  const child = spawn(process.execPath, [script, "--prepare"], {
    cwd: homedir(), env, detached: true, windowsHide: true, stdio: "ignore",
  });
  child.on("error", () => {});
  child.unref();
}

// The explicit installer reports failures. A failed warmup never fails npm.
postinstall().catch(() => {});
