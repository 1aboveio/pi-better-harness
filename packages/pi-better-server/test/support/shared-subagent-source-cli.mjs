import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import factory from "./shared-subagent-foreground.ts";

// Source-only fixtures can use the SDK's native factory path and avoid two
// simultaneous cold extension compiles. Installed Pi still loads via -e.
const sdk = dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent")));
const host = process.env.SHARED_SUBAGENT_SDK_HOST;
const { main } = await import(pathToFileURL(join(host ? join(host, "dist") : sdk, "main.js")).href);
await main(process.argv.slice(2), host ? undefined : { extensionFactories: [{ name: "shared-subagent-fixture", factory }] });
