import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("./ci-test-partition.mjs", import.meta.url));
const expected = readdirSync(new URL("../test/", import.meta.url))
  .filter(name => name.endsWith(".test.ts")).map(name => `test/${name}`).sort();
const standalone = ["test/runtime-standalone.test.ts", "test/runtime-embedded-observation-io.test.ts"];
const recovery = ["test/runtime-result-supervision.test.ts", "test/startup-ensure.test.ts"];

function select(suite, partition) {
  return execFileSync(process.execPath, [script, suite, partition], { encoding: "utf8" }).trim().split("\n");
}

for (const [suite, count] of [["server", 7], ["compat", 6]]) {
  test(`${suite} runs every Server file once across its partitions`, () => {
    const files = Array.from({ length: count }, (_, i) => select(suite, `${i + 1}/${count}`)).flat();
    assert.deepEqual(select(suite, "standalone"), standalone);
    files.push(...standalone);
    if (suite === "compat") {
      assert.deepEqual(select(suite, "recovery"), recovery);
      files.push(...recovery);
    }
    assert.deepEqual(files.sort(), expected);
  });
}

test("an unknown partition fails without reading tests from the fallback glob", () => {
  const child = spawnSync(process.execPath, [script, "compat", "1/4"], { encoding: "utf8" });
  assert.equal(child.status, 1);
  assert.equal(child.stdout, "");
  assert.match(child.stderr, /Unknown compat partition: 1\/4/);
});
