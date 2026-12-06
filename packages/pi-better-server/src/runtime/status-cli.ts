#!/usr/bin/env node
import { homedir } from "node:os";
import { join } from "node:path";
import { readFileSync, realpathSync } from "node:fs";
import { ensureRuntime, runtimeStatus } from "./client.ts";
import { readRuntimeRegistration } from "./root.ts";
import { socketPathFor } from "./socket.ts";

try {
  const agentDir = process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
  const args = process.argv.slice(2);
  if (args.length > 1 || args.length === 1 && args[0] !== "--start") throw new Error("Usage: runtime-status [--start]");
  let status;
  if (args[0] === "--start") {
    status = await ensureRuntime({ agentDir, serverDir: process.env.PI_SERVER_DIR, offline: process.env.PI_OFFLINE === "1",
      onProgress: stage => process.stderr.write(`Runtime: ${stage}\n`) });
  } else {
    const root = readRuntimeRegistration(realpathSync(agentDir));
    const manifest = new URL(`../../artifacts/${process.platform}-${process.arch}.json`, import.meta.url);
    const artifact = JSON.parse(readFileSync(manifest, "utf8"));
    status = await runtimeStatus(socketPathFor(root.serverDir), root.agentDir, artifact);
  }
  process.stdout.write(JSON.stringify(status) + "\n");
} catch (error) { process.stderr.write(`${String(error)}\n`); process.exitCode = 1; }
