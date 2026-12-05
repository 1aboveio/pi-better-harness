#!/usr/bin/env node
import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const packageDir = dirname(dirname(fileURLToPath(import.meta.url)));
const agentDir = resolve(process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent"));
const piInstall = join(agentDir, "npm", "node_modules", "pi-better-server");
const automatic = process.argv[2] === "--postinstall";
const supported = ["darwin", "linux"].includes(process.platform) && ["arm64", "x64"].includes(process.arch);
if (!automatic || (supported && !process.env.PI_SERVER_COMMAND && existsSync(piInstall) && realpathSync(piInstall) === realpathSync(packageDir)
  && packageDir.split(/[\\/]/).includes("node_modules"))) {
  const { installLocalServer } = await import("../dist/install.mjs");
  const outcome = await installLocalServer(packageDir, agentDir);
  console.log(JSON.stringify(outcome));
  if (outcome.status === "recovery-required" || outcome.code === "activation-conflict") process.exitCode = 1;
}
