import { chmodSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import assert from "node:assert/strict";
import { inspectDaemonOwner } from "../../packages/pi-better-server/src/daemon-owner.ts";
import { BUNDLED_NODE_VERSIONS, PINNED_NODE_VERSION, digest, nodeDistribution } from "../../packages/pi-better-server/scripts/private-runtime/format.ts";
import { createServerArtifact } from "../../packages/pi-better-server/src/startup/artifact.ts";
import { checkLocalRuntimeRoot, prepareLocalRuntimeRoot, stageLocalRuntime } from "../../packages/pi-better-server/src/startup/stage-local.ts";

/** Allocate a private fixture root for a managed runtime. The caller owns cleanup. */
export function makeOwnedRuntimeFixture(prefix) {
  // The runtime registers its canonical socket path. On macOS, TMPDIR plus
  // registry isolation can already consume most of the 103-byte path budget.
  const base = process.platform === "darwin" ? realpathSync("/tmp") : tmpdir();
  return mkdtempSync(join(base, prefix));
}

export function seedFixtureNodeArchive(rootOptions, version) {
  if (!process.env.PI_TEST_NODE_ARCHIVE) return;
  const platform = `${process.platform}-${process.arch}`;
  const dist = nodeDistribution(platform, version);
  const archive = readFileSync(process.env.PI_TEST_NODE_ARCHIVE);
  assert.equal(digest(archive), dist.archiveSha256, `fixture Node archive must match ${dist.url}`);
  const cache = prepareLocalRuntimeRoot(rootOptions);
  const extension = basename(dist.url).slice(dist.directory.length);
  writeFileSync(join(cache, `${dist.directory}-${dist.archiveSha256}${extension}`), archive, { mode: 0o600 });
}

/** Stage in a fresh, canonical suite-owned directory. Return undefined for unbundled variants. */
export async function prepareRuntimeTemplate(installRoot) {
  const nodeVersion = process.env.PI_SERVER_NODE_VERSION ?? PINNED_NODE_VERSION;
  // Offline startup can select a bundled build before an agent has an active runtime.
  if (!BUNDLED_NODE_VERSIONS.includes(nodeVersion)) return undefined;
  const root = checkLocalRuntimeRoot(installRoot);
  assert.ok(root && readdirSync(root).length === 0, "runtime template requires an empty suite-owned directory");
  // A nested template test runs after the suite coordinator has built the clients.
  if (!process.env.PI_TEST_RUNTIME_TEMPLATE) await import("../sync-runtime-client.mjs");
  seedFixtureNodeArchive({ installRoot: root }, nodeVersion);
  const artifact = createServerArtifact({ platform: `${process.platform}-${process.arch}`, nodeVersion });
  await stageLocalRuntime({ artifact, installRoot: root });
  return root;
}

export async function prepareOwnedRuntime(agentDir) {
  const template = process.env.PI_TEST_RUNTIME_TEMPLATE;
  if (template === undefined) {
    seedFixtureNodeArchive({ agentDir }, process.env.PI_SERVER_NODE_VERSION);
    await import("../sync-runtime-client.mjs");
  } else {
    assert.ok(checkLocalRuntimeRoot(template), `PI_TEST_RUNTIME_TEMPLATE directory is missing: ${template}`);
  }
  // Cleanup-only entry points do not require the generated standalone client.
  const { ensureRuntime } = await import("../../packages/pi-better-subagents/runtime-client/src/runtime/client.mjs");
  // The installer verifies the existing release in place and fails on a cache miss.
  await ensureRuntime(template === undefined ? { agentDir } : { agentDir, installRoot: template, offline: true });
  const owner = inspectDaemonOwner(join(agentDir, "server"));
  assert.equal(owner.status, "live", "fixture runtime must have a verified owner");
  return owner.owner;
}

/** The caller captures the daemon identity when its private runtime becomes ready. */
export async function stopOwnedRuntime(serverDir, expectedOwner) {
  const owner = inspectDaemonOwner(serverDir);
  if (owner.status === "missing" || owner.status === "dead") return;
  assert.equal(owner.status, "live", "fixture runtime ownership must be known before cleanup");
  assert.deepEqual(owner.owner, expectedOwner, "cleanup must not stop a replacement runtime");
  try { process.kill(owner.owner.pid, "SIGTERM"); }
  catch (error) { if (error.code !== "ESRCH") throw error; }
  const deadline = Date.now() + 10000;
  for (;;) {
    const current = inspectDaemonOwner(serverDir);
    if (current.status === "missing" || current.status === "dead") return;
    // Release unlinks the token before removing its directory. An ambiguous
    // observation is not exit proof; wait within the existing deadline.
    if (current.status !== "ambiguous") assert.deepEqual(current, owner, "runtime ownership changed during fixture shutdown");
    assert.ok(Date.now() < deadline, `fixture runtime ${owner.owner.pid} did not stop`);
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}

/** Only for a fixture created by this test, after its processes have stopped. */
export function removeOwnedFixture(root) {
  function unsealDirectories(directory) {
    let entries;
    try {
      chmodSync(directory, 0o700);
      entries = readdirSync(directory, { withFileTypes: true });
    } catch (error) {
      // A retiring guardian can remove its own directory during teardown.
      if (error.code === "ENOENT") return;
      throw error;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) unsealDirectories(join(directory, entry.name));
    }
  }
  // File modes and symlink targets are never changed, including sealed artifacts.
  unsealDirectories(root);
  // Retry transient ENOTEMPTY on the private tree after process teardown.
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}
