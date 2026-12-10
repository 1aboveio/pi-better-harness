import assert from "node:assert/strict";
import test from "node:test";

import { packedResults, selectPackedResult } from "./npm-pack-result.mjs";

const packed = { filename: "pi-better-goal-0.1.9.tgz", files: [] };

test("selectPackedResult accepts npm pack JSON output shapes", () => {
  assert.deepEqual(selectPackedResult(JSON.stringify([packed])), packed);
  assert.deepEqual(selectPackedResult(JSON.stringify(packed)), packed);
  assert.deepEqual(selectPackedResult(JSON.stringify({ package: packed })), packed);
});

test("packedResults preserves both reports in workspace output", () => {
  const other = { filename: "pi-better-harness-0.73.1.tgz", files: [] };
  assert.deepEqual(packedResults(JSON.stringify([packed, other])), [packed, other]);
  assert.deepEqual(packedResults(JSON.stringify({ goal: packed, harness: other })), [packed, other]);
});