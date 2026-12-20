import assert from "node:assert/strict";
import { lstatSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { hintSubagentRecipient, watchSubagentRecipient } from "../src/runtime/subagent-wake.ts";

const origin = { workspace: "project", sessionId: "wanted" };
function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "recipient-wake-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, verify() {} };
}

for (const count of [1, 16]) test(`only the target receives a hint with ${count} unrelated sessions`,
  { skip: process.platform === "win32", timeout: 5000 }, async t => {
    const shared = fixture(t);
    const unrelated = t.mock.fn();
    const stop = Array.from({ length: count }, (_, i) => watchSubagentRecipient(shared,
      i === 0 ? { ...origin, workspace: "other" } : { ...origin, sessionId: String(i) }, unrelated));
    const listen = () => new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("No hint delivered")), 4000);
      t.after(() => clearTimeout(timer));
      stop.push(watchSubagentRecipient(shared, origin, () => { clearTimeout(timer); resolve(); }));
    });
    const both = Promise.all([listen(), listen()]);
    t.after(() => { for (const close of stop) close?.(); });
    // kqueue arms file descriptors at the poll phase, after watch() returns.
    await nextTurn();
    await nextTurn();
    hintSubagentRecipient(shared, origin);
    await both;
    assert.equal(unrelated.mock.callCount(), 0);
    for (const close of stop.reverse()) close?.();
    assert.deepEqual(readdirSync(shared.root), []);
  });

test("a completion between attachment and the first poll still wakes the session",
  { skip: process.platform === "win32" }, async t => {
    const shared = fixture(t);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Registration lost the hint")), 4000);
      const stop = watchSubagentRecipient(shared, origin, resolve);
      t.after(() => { clearTimeout(timer); stop?.(); });
      hintSubagentRecipient(shared, origin);
    });
  });

test("a replaced marker cannot cause a write through a symlink or removal of the replacement",
  { skip: process.platform === "win32" }, t => {
    const shared = fixture(t);
    const stop = watchSubagentRecipient(shared, origin, () => {});
    const path = join(shared.root, readdirSync(shared.root)[0]!);
    const target = join(shared.root, "other");
    writeFileSync(target, "unrelated", { mode: 0o600 });
    const before = lstatSync(target, { bigint: true });
    rmSync(path);
    symlinkSync(target, path);
    hintSubagentRecipient(shared, origin);
    stop?.();
    assert.equal(lstatSync(target, { bigint: true }).mtimeNs, before.mtimeNs);
    assert.equal(lstatSync(path).isSymbolicLink(), true);
  });
