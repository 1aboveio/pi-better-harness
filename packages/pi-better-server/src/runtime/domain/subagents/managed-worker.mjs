// Generated fixed launch domain from packages/pi-better-subagents/managed-worker.mjs. Do not edit directly.
/** Fixed SDK bootstrap for server-owned workers; never executes a PATH-selected launcher. */
import { admittedSdkMain } from "./managed-launch-bootstrap.mjs";
import preflight from "./child-preflight.mjs";
import { SUPERVISOR_PREFLIGHT_NAME } from "./child-supervisor-evidence.mjs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { assertManagedSubagentNode } from "./managed-node-version.mjs";
assertManagedSubagentNode();
if (!process.env.PI_MANAGED_SUBAGENT)
    throw new Error("Managed worker has no admitted launch intent");
const launch = JSON.parse(process.env.PI_MANAGED_SUBAGENT);
// Only this process passed bootstrap. Child processes do not inherit the marker.
if (launch.shared === undefined)
    globalThis[Symbol.for("pi-better-subagents.managed-worker.v1")] = true;
const mainPath = admittedSdkMain ?? join(dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"))), "main.js");
const { main } = await import(pathToFileURL(mainPath).href);
await main(process.argv.slice(2), { extensionFactories: [{ name: SUPERVISOR_PREFLIGHT_NAME, factory: preflight }] });
