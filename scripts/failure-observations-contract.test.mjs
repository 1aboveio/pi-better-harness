import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";

const root = resolve(import.meta.dirname, "..");
const targets = [
  "packages/pi-better-subagents/shared-failure-observations.ts",
  "packages/pi-better-background-tasks/src/shared-failure-observations.ts",
];

test("both failure consumer copies match the canonical observation implementation", () => {
  const expected = "// Generated from packages/failure-observations/index.ts. Do not edit directly.\n" +
    readFileSync(resolve(root, "packages/failure-observations/index.ts"), "utf8").replaceAll('"./permission-blocker.ts"', '"./shared-permission-blocker.ts"');
  for (const target of targets) assert.equal(readFileSync(resolve(root, target), "utf8"), expected, target);
});
