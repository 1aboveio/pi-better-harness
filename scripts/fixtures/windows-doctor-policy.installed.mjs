import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { verifyDoctorPolicyEvidence } from "./windows-doctor-policy.mjs";

const harnessManifest = join(process.cwd(), "node_modules", "pi-better-harness", "package.json");
const agentDir = process.env.PI_CODING_AGENT_DIR;
assert.ok(agentDir, "Installed Doctor fixture needs an isolated agent directory");
const installed = createRequire(harnessManifest);
const engine = await import(pathToFileURL(installed.resolve("pi-better-server/dist/doctor.mjs")).href);
await verifyDoctorPolicyEvidence(engine, { harnessManifest, agentDir });
