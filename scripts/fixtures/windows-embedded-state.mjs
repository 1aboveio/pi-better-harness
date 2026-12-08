import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

assert.equal(`${process.platform}-${process.arch}`, "win32-x64");
assert.doesNotMatch(execFileSync("whoami.exe", ["/groups", "/fo", "csv"], { encoding: "utf8" }), /S-1-5-32-544/);
const [root] = process.argv.slice(2);
assert.ok(root);
const require = createRequire(import.meta.url);
const runtime = new URL("./src/runtime/", pathToFileURL(require.resolve("pi-better-server/package.json")));
const { ensureWindowsDirectory, checkWindowsFile } = await import(new URL("windows-directory.ts", runtime));
const { openStore, SHARED_BACKGROUND_DIRECTORY, SHARED_BACKGROUND_DATABASE } = await import(new URL("domain/coordinator/index.mjs", runtime));
const { windowsProcessStart } = await import(new URL("windows-native.ts", runtime));

const peer = "*S-1-5-21-111111111-222222222-333333333-5555";
function acl(path, ...args) {
  return execFileSync("icacls.exe", [path, ...args], { encoding: "utf8", windowsHide: true, timeout: 10000 });
}

const ancestor = join(root, "windows-embedded-state");
const agent = join(ancestor, "agent");
const state = join(agent, SHARED_BACKGROUND_DIRECTORY);
const path = join(state, SHARED_BACKGROUND_DATABASE);
const open = () => openStore({ path, sharedBackground: true });
try {
  ensureWindowsDirectory(ancestor);
  // Creation rights apply only to this disposable ancestor. Its private
  // children retain their own ACLs. No production directory is modified.
  acl(ancestor, "/grant", `${peer}:(RD,WD,AD,REA,WEA,X,RA,WA,RC,S)`);
  const ancestorAcl = acl(ancestor);
  ensureWindowsDirectory(state);
  const start = windowsProcessStart(process.pid);
  assert.match(start, /^\d+$/);

  acl(state, "/grant", `${peer}:(RX)`);
  const unsafeRootAcl = acl(state);
  assert.throws(open, /untrusted Allow access mask/);
  assert.equal(acl(state), unsafeRootAcl);
  assert.equal(existsSync(path), false);
  acl(state, "/remove:g", peer);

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
  acl(sidecar, "/grant", `${peer}:(R)`);
  const sidecarAcl = acl(sidecar);
  assert.throws(open, /untrusted Allow access mask/);
  assert.deepEqual(readFileSync(path), before);
  assert.equal(readFileSync(sidecar, "utf8"), "synthetic sidecar");
  assert.equal(acl(sidecar), sidecarAcl);
  assert.equal(acl(ancestor), ancestorAcl);
  rmSync(sidecar);

  const reopened = open();
  try { assert.equal(reopened.coordinationStatus().storageSchema, 4); }
  finally { reopened.close(); }
  console.log(JSON.stringify({ windowsEmbeddedState: "passed", privateCoordinator: true,
    writableAncestorAllowed: true, insecureStateRefused: true, insecureSidecarRefused: true,
    protectedBytesUnchanged: true, aclUnchanged: true, nativeProcessIdentity: true, sharedReservationCapacity: true,
    node: process.version }));
} finally {
  rmSync(ancestor, { recursive: true, force: true, maxRetries: 5 });
}
