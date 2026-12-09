import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdtempSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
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
// The packed coordinator and the source directory verifier cache separate bindings.
const { windowsApi, windowsProcessStart, windowsSystemRoot } = await import(new URL("domain/background/shared-windows-native.mjs", runtime));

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

const ancestor = mkdtempSync(join(root, "windows-embedded-state-"));
const agent = join(ancestor, "agent");
const state = join(agent, SHARED_BACKGROUND_DIRECTORY);
const path = join(state, SHARED_BACKGROUND_DATABASE);
const open = () => openStore({ path, sharedBackground: true });
function withStore(run) {
  const store = open();
  let failed = false;
  try { return run(store); }
  catch (error) { failed = true; throw error; }
  finally {
    try { store.close(); }
    catch (error) {
      if (!failed) throw error;
      console.error("Secondary fixture store close failure", error);
    }
  }
}
function assertDaclReadRefused(path) {
  const before = injected;
  deniedPath = path;
  try {
    assert.throws(() => withStore(() => {}), { path, reason: "unreadable owner or DACL" });
    assert.equal(injected, before + 1);
  } finally { deniedPath = undefined; }
}
function cleanup() {
  for (const file of [`${path}-wal`, `${path}-shm`, `${path}-journal`, path]) {
    const info = lstatSync(file, { throwIfNoEntry: false });
    if (!info) continue;
    assert.ok(info.isFile() && info.nlink === 1, `Unexpected fixture file: ${file}`);
    unlinkSync(file);
  }
  for (const directory of [state, agent, ancestor]) {
    const info = lstatSync(directory, { throwIfNoEntry: false });
    if (!info) continue;
    assert.ok(info.isDirectory(), `Unexpected fixture directory: ${directory}`);
    rmdirSync(directory);
  }
}

let phase = "private-directory", bodyError, cleanupError;
try {
  ensureWindowsDirectory(agent);
  ensureWindowsDirectory(state);
  const start = windowsProcessStart(process.pid);
  assert.match(start, /^\d+$/);

  phase = "reject-unreadable-directory";
  assertDaclReadRefused(state);
  assert.equal(existsSync(path), false);

  phase = "peer-coordination";
  withStore(store => {
    assert.equal(store.coordinationStatus().storageSchema, 4);
    withStore(peerStore => {
      const owner = { instance: "fixture-a", pid: process.pid, start };
      const other = { ...owner, instance: "fixture-b" };
      const budget = { capacity: 1 };
      assert.equal(store.backgroundRequests().accept("a", "request", "digest", owner, budget).prior, false);
      assert.equal(peerStore.backgroundRequests().accept("a", "request", "digest", other, budget).prior, true);
      assert.throws(() => peerStore.backgroundRequests().accept("b", "request", "digest", other, budget), /execution capacity reached/);
    });
  });
  phase = "reject-unreadable-sidecar";
  checkWindowsFile(path);
  const before = readFileSync(path);
  const sidecar = `${path}-wal`;
  writeFileSync(sidecar, "synthetic sidecar", { flag: "wx" });
  assertDaclReadRefused(sidecar);
  assert.deepEqual(readFileSync(path), before);
  assert.equal(readFileSync(sidecar, "utf8"), "synthetic sidecar");
  unlinkSync(sidecar);

  phase = "reopen-coordinator";
  withStore(reopened => assert.equal(reopened.coordinationStatus().storageSchema, 4));
  console.log(JSON.stringify({ windowsEmbeddedStateBody: "passed", privateCoordinator: true,
    simulatedDaclReadDenials: injected, protectedBytesUnchanged: true, nativeProcessIdentity: true, sharedReservationCapacity: true,
    node: process.version }));
} catch (error) {
  bodyError = error;
  console.error(JSON.stringify({ windowsEmbeddedStateBody: "failed", phase, simulatedDaclReadDenials: injected }), error);
}
try {
  security.mock.restore();
  cleanup();
  console.log(JSON.stringify({ windowsEmbeddedStateCleanup: "passed" }));
} catch (error) {
  cleanupError = error;
  console.error(JSON.stringify({ windowsEmbeddedStateCleanup: "failed", fixture: ancestor }), error);
  // Inspect only the fixture object that failed removal. DELETE with all share
  // flags distinguishes a sharing violation from denied deletion access.
  const target = error.path;
  if ([path, `${path}-wal`, `${path}-shm`, `${path}-journal`, state, agent, ancestor].includes(target)) {
    try {
      const handle = os.openPipe(target, 0x10000 /* DELETE */, 7, null, 3, 0x02200000, null);
      const granted = Boolean(handle && BigInt.asIntN(64, handle) !== -1n);
      const deleteOpenError = granted ? null : os.lastError();
      if (granted) os.close(handle);
      console.error(JSON.stringify({ target, deleteOpenError }));
      console.error(execFileSync(join(windowsSystemRoot(), "System32", "icacls.exe"), [target], { encoding: "utf8", timeout: 5000 }));
    } catch (diagnosticError) { console.error("Fixture cleanup diagnostics failed", diagnosticError); }
  }
}
if (bodyError) throw bodyError;
if (cleanupError) throw cleanupError;
console.log(JSON.stringify({ windowsEmbeddedState: "passed" }));
