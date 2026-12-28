import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// Only a generated checkout client may run the checkout's recovery helper.
// Installed packages must never load scripts from the application's parent.
export const ownArtifacts = fileURLToPath(new URL("../../artifacts/", import.meta.url));
const checkout = join(ownArtifacts, "../../../..");
export const workspaceClient = ["pi-better-subagents", "pi-better-background-tasks"].some(name =>
  ownArtifacts === join(checkout, "packages", name, "runtime-client", "artifacts/"));

export async function recoverPendingPublication(signal?: AbortSignal) {
  if (!workspaceClient) return;
  if (!existsSync(join(checkout, ".work/runtime-build.lock")) &&
      !existsSync(join(checkout, ".work/runtime-sync-pending/prepared"))) return;
  const server = createRequire(import.meta.url).resolve("pi-better-server/package.json");
  if (server !== join(checkout, "packages/pi-better-server/package.json")) return;
  const helper = pathToFileURL(join(checkout, "scripts/runtime-sync-lock.mjs")).href;
  const { recoverRuntimeBuild } = await import(helper);
  await recoverRuntimeBuild(checkout, signal);
}
