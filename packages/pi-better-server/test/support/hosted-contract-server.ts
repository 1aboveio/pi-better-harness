import assert from "node:assert/strict";
import { isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";
import { startDaemon } from "../../src/server.ts";

/** A later executor can select its server here without changing the client or scenarios. */
export async function startHostedContractServer(options: Parameters<typeof startDaemon>[0], caseId?: string): ReturnType<typeof startDaemon> {
  const launcher = caseId && process.env.PI_HOSTED_CONTRACT_LAUNCHER;
  if (!launcher) return startDaemon(options);
  assert.ok(isAbsolute(launcher), "PI_HOSTED_CONTRACT_LAUNCHER must be an absolute test module path");
  const { start } = await import(pathToFileURL(launcher).href) as { start: typeof startDaemon };
  return start(options);
}
