import { readFileSync } from "node:fs";
import { startDaemon, type DaemonOptions } from "../../src/server.ts";
import type { ServerBuild } from "../../src/startup/managed-types.ts";

/** Keep the source fixture's data plane real. Packaged suites exercise the actual build and Node pin. */
export function startSourceRuntime(options: DaemonOptions = {}) {
  const manifest = new URL(`../../../pi-better-subagents/runtime-client/artifacts/${process.platform}-${process.arch}.json`, import.meta.url);
  const { build } = JSON.parse(readFileSync(manifest, "utf8")) as { build: ServerBuild };
  return startDaemon({ ...options, fixtureRuntimeBuild: build });
}
