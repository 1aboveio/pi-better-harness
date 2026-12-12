// Synchronization contract for the vendored callback batcher (#324).
//
// `scripts/sync-shared-log-utils.mjs` copies `packages/callback-batcher/index.ts`
// into both callback consumers, and both import the copy at runtime.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";

const root = resolve(import.meta.dirname, "..");
const read = (path) => readFileSync(resolve(root, path), "utf8");

test("both consumer copies match the canonical callback batcher", () => {
  const expected = "// Generated from packages/callback-batcher/index.ts. Do not edit directly.\n" +
    read("packages/callback-batcher/index.ts");
  for (const path of [
    "packages/pi-better-subagents/shared-callback-batcher.ts",
    "packages/pi-better-background-tasks/src/shared-callback-batcher.ts",
  ]) {
    assert.equal(read(path), expected, path);
  }
});
