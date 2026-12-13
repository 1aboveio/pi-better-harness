import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { packedResults } from "./npm-pack-result.mjs";

const required = {
  "pi-better-harness": [
    "bin/pi-better-harness.mjs",
    "lib/cli.mjs",
    "lib/compile-extensions.mjs",
    "dist/extensions/extensions/supervisor/index.ts.cjs",
    "dist/extensions/extensions/supervisor/index.ts.json",
    "bin/pi-remote.mjs",
    "extensions/execution-policy.ts",
    "extensions/tool-call-guard/waits.ts",
    "extensions/recap/summary.ts",
    "bin/pi-better-doctor.mjs",
    "bin/pi-agent-catalog.mjs",
    "lib/runtime-doctor.mjs",
    "extensions/harness-instructions/AGENTS.md",
    "extensions/harness-instructions/modules/communication.md",
    "extensions/harness-instructions/modules/decisions.md",
    "extensions/harness-instructions/modules/engineering.md",
    "extensions/harness-instructions/modules/ownership.md",
    "extensions/harness-instructions/modules/verification.md",
    "extensions/harness-instructions/modules/collaboration.md",
    "extensions/worktree-context.ts",
    "extensions/runtime-generation/index.ts",
    "extensions/runtime-generation/activate.ts",
    "extensions/runtime-generation/installed-build.ts",
    "extensions/runtime-generation/generation.ts"
  ],
  "pi-better-subagents": [
    "dist/extensions/index.ts.cjs",
    "dist/extensions/index.ts.json",
    "dist/extensions/support.cjs",
    "dist/extensions/support.json",
    "supervisor-client.mjs",
    "shared-navigator.ts",
    "shared-sandbox-core.ts",
    "shared-sandbox-diagnostics.ts",
    "shared-task-sandbox.ts",
    "shared-task-files.ts",
    "shared-task-exec.ts",
    "shared-task-application.ts",
    "task-runtime.mjs",
    "task-guard.ts",
    "task-policy.ts",
    "shared-failure-observations.ts",
    "shared-callback-batcher.ts",
    "shared-execution-policy.ts",
    "shared-worktree-context.ts",
    "shared-operation-coordinator/index.ts",
    "child-apply-patch.ts",
    "child-process-list.ts",
    "child-operations.ts",
    "worker-waits.ts"
  ],
  "pi-better-background-tasks": [
    "dist/extensions/src/index.ts.cjs",
    "dist/extensions/src/index.ts.json",
    "dist/extensions/support.cjs",
    "dist/extensions/support.json",
    "src/shared-navigator.ts",
    "src/shared-sandbox-core.ts",
    "src/shared-sandbox-diagnostics.ts",
    "src/shared-failure-observations.ts",
    "src/shared-callback-batcher.ts",
    "src/shared-execution-policy.ts",
    "src/shared-operation-coordinator/index.ts",
    "src/observed-waits.ts",
    "src/supervisor/generated/runner.mjs",
    "src/supervisor/generated/store.mjs"
  ]
};

const [report, ...names] = process.argv.slice(2);
assert.ok(report && names.length > 0, "Usage: node scripts/verify-runtime-pack.mjs REPORT PACKAGE [...PACKAGE]");
const packs = packedResults(readFileSync(report, "utf8"));
const manifestOf = name => JSON.parse(readFileSync(new URL(`../packages/${name}/package.json`, import.meta.url), "utf8"));
for (const name of names) {
  const pack = packs.find(pack => pack.name === name);
  assert.ok(pack, `npm pack report is missing ${name}`);
  const manifest = manifestOf(name);
  assert.equal(pack.version, manifest.version, name);
  const files = new Set(pack.files.map(({ path }) => path));
  for (const path of [...(manifest.pi?.extensions ?? []), ...required[name]]) {
    assert.ok(files.has(path.replace(/^\.\//, "")), `${name} tarball is missing ${path}`);
  }
  if (name === "pi-better-harness") {
    assert.ok(!pack.bundled?.length, "Harness tarball declares a dependency bundle");
    for (const path of files) {
      assert.ok(!path.startsWith("node_modules/"), `Harness tarball includes a dependency file: ${path}`);
    }
    for (const component of ["pi-better-background-tasks", "pi-better-subagents", "pi-better-server"]) {
      assert.equal(manifest.dependencies[component], manifestOf(component).version, `Harness must pin the workspace version of ${component}`);
    }
  }
}
