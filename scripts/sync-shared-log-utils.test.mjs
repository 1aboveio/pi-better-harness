import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";

const root = resolve(import.meta.dirname, "..");
const source = readFileSync(resolve(root, "packages/log-utils/index.ts"), "utf8");
const banner = "// Generated from packages/log-utils/index.ts. Do not edit directly.\n";
const expected = `${banner}${source}`;
const targets = [
  "packages/pi-better-background-tasks/src/shared-log-utils.ts",
  "packages/pi-better-subagents/shared-log-utils.ts",
];

test("vendored log-utils copies match packages/log-utils/index.ts", () => {
  for (const target of targets) {
    assert.equal(readFileSync(resolve(root, target), "utf8"), expected, target);
  }
});

for (const target of [
  "packages/pi-better-subagents/shared-permission-blocker.ts",
  "packages/pi-better-sandbox/shared-permission-blocker.ts",
  "packages/pi-better-background-tasks/src/shared-permission-blocker.ts",
  "packages/pi-better-goal/src/shared-permission-blocker.js",
]) {
  test(`${target}: distributed strict permission contract`, async () => {
    const contract = await import(resolve(root, target));
    const blocker = { version: 1, kind: "permission-blocker", context: "worker", resource: "process-inspection",
      basis: "agent-reported", operation: "synthetic-census", remoteOutcome: "unknown", runId: "sa_fixture",
      incidentId: "tool:call_9Az0|fc_01aB23" };
    assert.equal(contract.isPermissionBlocker(blocker), true);
    assert.equal(contract.isPermissionBlocker({ ...blocker, command: "private command" }), false);
    assert.equal(contract.isPermissionBlocker({ ...blocker, remoteOutcome: "success" }), false);
    assert.equal(contract.permissionBlockerKey(blocker), contract.permissionBlockerKey(Object.fromEntries(Object.entries(blocker).reverse())));
    assert.notEqual(contract.permissionBlockerKey(blocker), contract.permissionBlockerKey({ ...blocker, context: "foreground" }));
  });
}
