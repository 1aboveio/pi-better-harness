import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { mock } from "node:test";
import { pathToFileURL } from "node:url";

assert.equal(`${process.platform}-${process.arch}`, "win32-x64");
assert.doesNotMatch(execFileSync("whoami.exe", ["/groups", "/fo", "csv"], { encoding: "utf8" }), /S-1-5-32-544/);
const [root] = process.argv.slice(2);
assert.ok(root);
const require = createRequire(import.meta.url);
const runtime = new URL("./src/runtime/", pathToFileURL(require.resolve("pi-better-server/package.json")));
const { ensureWindowsDirectory, checkWindowsFile } = await import(new URL("windows-directory.ts", runtime));
const { openStore, SHARED_BACKGROUND_DIRECTORY, SHARED_BACKGROUND_DATABASE } = await import(new URL("domain/coordinator/index.mjs", runtime));
const { windowsApi, windowsProcessStart } = await import(new URL("windows-native.ts", runtime));

// Configure the test double before the verifier captures the native bindings.
// Only an explicitly selected fixture handle can return a synthetic access denial.
const os = windowsApi();
const finalPath = os.kernel.func("uint32_t GetFinalPathNameByHandleW(void *handle, void *path, uint32_t size, uint32_t flags)");
const handleSecurity = os.handleSecurity;
let deniedPath, injected = 0;
const security = mock.method(os, "handleSecurity", (handle, ...args) => {
  if (deniedPath) {
    const buffer = Buffer.alloc(65536);
    const size = finalPath(handle, buffer, buffer.length / 2, 0);
    assert.ok(size > 0 && size < buffer.length / 2, "Resolve the inspected fixture handle");
    if (buffer.toString("utf16le", 0, size * 2).slice(4).toLowerCase() === deniedPath.toLowerCase()) {
      injected++;
      return 5; // ERROR_ACCESS_DENIED
    }
  }
  return handleSecurity(handle, ...args);
});

const ancestor = join(root, "windows-embedded-state");
const agent = join(ancestor, "agent");
const state = join(agent, SHARED_BACKGROUND_DIRECTORY);
const path = join(state, SHARED_BACKGROUND_DATABASE);
const open = () => openStore({ path, sharedBackground: true });
function assertDaclReadRefused(path) {
  const before = injected;
  deniedPath = path;
  try {
    assert.throws(open, { path, reason: "unreadable owner or DACL" });
    assert.equal(injected, before + 1);
  } finally { deniedPath = undefined; }
}
try {
  ensureWindowsDirectory(state);
  const start = windowsProcessStart(process.pid);
  assert.match(start, /^\d+$/);

  assertDaclReadRefused(state);
  assert.equal(existsSync(path), false);

  const store = open();
  try {
    assert.equal(store.coordinationStatus().storageSchema, 4);
    const peerStore = open();
    try {
      const owner = { instance: "fixture-a", pid: process.pid, start };
      const other = { ...owner, instance: "fixture-b" };
      const budget = { capacity: 1 };
      assert.equal(store.backgroundRequests().accept("a", "request", "digest", owner, budget).prior, false);
      assert.equal(peerStore.backgroundRequests().accept("a", "request", "digest", other, budget).prior, true);
      assert.throws(() => peerStore.backgroundRequests().accept("b", "request", "digest", other, budget), /execution capacity reached/);
    } finally { peerStore.close(); }
  } finally { store.close(); }
  checkWindowsFile(path);
  const before = readFileSync(path);
  const sidecar = `${path}-wal`;
  writeFileSync(sidecar, "synthetic sidecar");
  assertDaclReadRefused(sidecar);
  assert.deepEqual(readFileSync(path), before);
  assert.equal(readFileSync(sidecar, "utf8"), "synthetic sidecar");
  rmSync(sidecar);

  const reopened = open();
  try { assert.equal(reopened.coordinationStatus().storageSchema, 4); }
  finally { reopened.close(); }
  console.log(JSON.stringify({ windowsEmbeddedState: "passed", privateCoordinator: true,
    simulatedDaclReadDenials: injected, protectedBytesUnchanged: true, nativeProcessIdentity: true, sharedReservationCapacity: true,
    node: process.version }));
} finally {
  security.mock.restore();
  rmSync(ancestor, { recursive: true, force: true, maxRetries: 5 });
}
