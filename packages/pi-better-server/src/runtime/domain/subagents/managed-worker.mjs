// Generated fixed launch domain from packages/pi-better-subagents/managed-worker.mjs. Do not edit directly.
/** Fixed SDK bootstrap for server-owned workers; never executes a PATH-selected launcher. */
import "./managed-launch-bootstrap.mjs";
import preflight from "./child-preflight.mjs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { assertManagedSubagentNode } from "./managed-node-version.mjs";
assertManagedSubagentNode();
if (!process.env.PI_MANAGED_SUBAGENT)
    throw new Error("Managed worker has no admitted launch intent");
const sdk = fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"));
const { main } = await import(pathToFileURL(join(dirname(sdk), "main.js")).href);
await main(process.argv.slice(2), { extensionFactories: [{ name: "managed-subagent-preflight", factory: preflight }] });
