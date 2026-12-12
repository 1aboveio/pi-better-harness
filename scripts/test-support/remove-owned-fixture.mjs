import { chmodSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import assert from "node:assert/strict";
import { inspectDaemonOwner } from "../../packages/pi-better-server/src/daemon-owner.ts";
import { digest, nodeDistribution } from "../../packages/pi-better-server/scripts/private-runtime/format.ts";
import { prepareLocalRuntimeRoot } from "../../packages/pi-better-server/src/startup/stage-local.ts";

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

export async function prepareOwnedRuntime(agentDir) {
  seedFixtureNodeArchive({ agentDir }, process.env.PI_SERVER_NODE_VERSION);
  // Fixture setup owns the canonical build prerequisite, once per test process.
  await import("../sync-runtime-client.mjs");
  // Cleanup-only entry points do not require the generated standalone client.
  const { ensureRuntime } = await import("../../packages/pi-better-subagents/runtime-client/src/runtime/client.mjs");
  await ensureRuntime({ agentDir });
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
    chmodSync(directory, 0o700);
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.isDirectory()) unsealDirectories(join(directory, entry.name));
    }
  }
  // File modes and symlink targets are never changed, including sealed artifacts.
  unsealDirectories(root);
  // Retry transient ENOTEMPTY on the private tree after process teardown.
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}
