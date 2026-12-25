import { execFileSync, spawn } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Windows keeps native modules locked until the loading process exits. Run
// the bundled installer with its own addon so npm can replace the package.
function prepareWindows(packageDir, agentDir, npmConfigCwd) {
  const binding = createRequire(import.meta.url).resolve("@koromix/koffi-win32-x64/win32_x64/koffi.node");
  const work = mkdtempSync(join(homedir(), ".pi-server-install-"));
  try {
    const addon = join(work, "node_modules", "@koromix", "koffi-win32-x64");
    mkdirSync(addon, { recursive: true });
    copyFileSync(binding, join(addon, "index.node"));
    copyFileSync(join(packageDir, "dist", "install.mjs"), join(work, "install.mjs"));
    // prepareInstalledRuntime cancels cooperatively. A second timeout here
    // can kill the caller before the installer releases its build lock.
    execFileSync(process.execPath, ["--input-type=module", "-e",
      'import { prepareInstalledRuntime } from "./install.mjs"; await prepareInstalledRuntime(...process.argv.slice(1));',
      packageDir, agentDir, npmConfigCwd], { cwd: work, windowsHide: true, stdio: "ignore" });
  } finally {
    rmSync(work, { recursive: true, force: true, maxRetries: 5 });
  }
}

// Keep the lifecycle process independent of the installer, npm's pipes and
// the working directory that a subsequent npm update can retire.
async function postinstall() {
  if (process.env.PI_SERVER_COMMAND || process.env.PI_OFFLINE === "1" ||
      process.env.npm_config_offline === "true" || process.env.npm_config_dry_run === "true") return;
  const script = fileURLToPath(import.meta.url);
  const packageDir = dirname(dirname(script));
  if (process.argv[2] === "--prepare") {
    const npmConfigCwd = process.argv[3] ?? process.cwd();
    const agentDir = resolve(process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent"));
    if (process.platform === "win32") return prepareWindows(packageDir, agentDir, npmConfigCwd);
    const { prepareInstalledRuntime } = await import("../dist/install.mjs");
    await prepareInstalledRuntime(packageDir, agentDir, npmConfigCwd);
    return;
  }
  // Workspace installs build the archives later, in the repository postinstall.
  if (!packageDir.split(/[/\\]/).includes("node_modules")) return;
  const env = { ...process.env };
  for (const name of Object.keys(env)) {
    if (["NODE_OPTIONS", "NODE_CHANNEL_FD", "PI_SERVER_INSTALLER_PRELOAD"].includes(name.toUpperCase())) delete env[name];
  }
  if (env.PI_CODING_AGENT_DIR) env.PI_CODING_AGENT_DIR = resolve(env.PI_CODING_AGENT_DIR);
  // Let npm expand variables and relative config paths in the original directory.
  const child = spawn(process.execPath, [script, "--prepare", process.cwd()], {
    cwd: homedir(), env, detached: true, windowsHide: true, stdio: "ignore",
  });
  child.on("error", () => {});
  child.unref();
}

// The explicit installer reports failures. A failed warmup never fails npm.
postinstall().catch(() => {});
