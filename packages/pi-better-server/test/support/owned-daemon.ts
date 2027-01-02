import { startDaemon } from "../../src/server.ts";
import { WorkClient } from "../../src/runtime/work-client.mjs";
import { realpathSync } from "node:fs";
import { startSourceRuntime } from "./source-runtime.ts";
import { startHostedContractServer } from "./hosted-contract-server.ts";

// Legacy session/transfer fixtures own the server itself, not its recovery parent.
const caseId = process.env.PI_HOSTED_CONTRACT_CASE;
const start = process.argv.includes("--installed-background-fixture") ? startSourceRuntime :
  caseId ? (options: Parameters<typeof startDaemon>[0]) => startHostedContractServer(options, caseId) : startDaemon;
const daemon = await start({ serverDir: process.env.PI_SERVER_DIR,
  log: message => process.stderr.write(`[owned-daemon] ${message}\n`) });
const client = new WorkClient(daemon.socketPath, realpathSync(process.env.PI_CODING_AGENT_DIR!));
await client.ready;
const stop = () => { client.close(); void daemon.stop(); };
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
await daemon.closed;
client.close();
process.off("SIGTERM", stop);
process.off("SIGINT", stop);
