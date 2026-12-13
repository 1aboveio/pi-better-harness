#!/usr/bin/env node
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { installLocalServer } from "../dist/install.mjs";

const packageDir = dirname(dirname(fileURLToPath(import.meta.url)));
const agentDir = resolve(process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent"));
const outcome = await installLocalServer(packageDir, agentDir);
console.log(JSON.stringify(outcome));
if (outcome.status === "recovery-required" || outcome.code === "activation-conflict") process.exitCode = 1;
