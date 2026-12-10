// Packaging contract for the vendored callback batcher (#324).
//
// `scripts/sync-shared-log-utils.mjs` copies `packages/callback-batcher/index.ts`
// into both callback consumers, and both import the copy at runtime.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";

import { selectPackedResult } from "./npm-pack-result.mjs";

const root = resolve(import.meta.dirname, "..");
const read = (path) => readFileSync(resolve(root, path), "utf8");

// workspace -> path of the vendored copy inside that package's tarball.
const consumers = {
  "pi-better-subagents": "shared-callback-batcher.ts",
  "pi-better-background-tasks": "src/shared-callback-batcher.ts",
};
test("the sync script vendors the batcher into exactly the guarded consumers", () => {
  const sync = read("scripts/sync-shared-log-utils.mjs");
  const targets = [...sync.matchAll(/"packages\/([^/"]+)\/([^"]*shared-callback-batcher\.ts)"/g)]
    .map(([, pkg, path]) => `${pkg}:${path}`).sort();
  assert.deepEqual(targets, Object.entries(consumers).map(([pkg, path]) => `${pkg}:${path}`).sort());
});

test("both consumers ship the same batcher implementation", () => {
  const expected = "// Generated from packages/callback-batcher/index.ts. Do not edit directly.\n" +
    read("packages/callback-batcher/index.ts");
  for (const [pkg, path] of Object.entries(consumers)) {
    assert.equal(read(`packages/${pkg}/${path}`), expected, `${pkg}/${path}`);
  }
});

for (const [pkg, path] of Object.entries(consumers)) {
  test(`packing ${pkg} includes ${path}`, () => {
    const stdout = execFileSync("npm", ["pack", "--dry-run", "--json", "-w", `packages/${pkg}`], {
      cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
    });
    const files = selectPackedResult(stdout).files.map((file) => file.path);
    assert.ok(files.includes(path), `tarball must carry ${path}; got:\n${files.join("\n")}`);
  });
}
