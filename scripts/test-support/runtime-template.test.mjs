import assert from "node:assert/strict";
import { appendFileSync, chmodSync, existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { inspectDaemonOwner } from "../../packages/pi-better-server/src/daemon-owner.ts";
import {
  makeOwnedRuntimeFixture, prepareOwnedRuntime, prepareRuntimeTemplate, removeOwnedFixture, stopOwnedRuntime,
} from "./remove-owned-fixture.mjs";

function useTemplate(t, path) {
  const previous = process.env.PI_TEST_RUNTIME_TEMPLATE;
  process.env.PI_TEST_RUNTIME_TEMPLATE = path;
  t.after(() => {
    if (previous === undefined) delete process.env.PI_TEST_RUNTIME_TEMPLATE;
    else process.env.PI_TEST_RUNTIME_TEMPLATE = previous;
  });
}

test("an absent template cannot create a cache", async t => {
  const root = makeOwnedRuntimeFixture("pi-template-miss-");
  t.after(() => removeOwnedFixture(root));
  const missing = join(root, "missing");
  useTemplate(t, missing);
  await assert.rejects(prepareOwnedRuntime(join(root, "agent")), /PI_TEST_RUNTIME_TEMPLATE directory is missing/);
  assert.deepEqual(readdirSync(root), []);
});

test("one verified release serves isolated runtime fixtures", async t => {
  const template = makeOwnedRuntimeFixture("pi-runtime-template-");
  t.after(() => removeOwnedFixture(template));
  const staged = await prepareRuntimeTemplate(template);
  if (staged === undefined) {
    assert.deepEqual(readdirSync(template), [], "an unbundled Node version keeps its per-agent install path");
    return;
  }
  assert.equal(staged, template);
  useTemplate(t, template);
  await assert.rejects(prepareRuntimeTemplate(template), /empty suite-owned directory/);

  const releases = join(template, "releases");
  const builds = readdirSync(releases);
  assert.equal(builds.length, 1);
  assert.equal(existsSync(join(template, "server-registration-v1.json")), false);
  const first = makeOwnedRuntimeFixture("pi-template-first-");
  const second = makeOwnedRuntimeFixture("pi-template-second-");
  let firstOwner, secondOwner;
  try {
    firstOwner = await prepareOwnedRuntime(first);
    secondOwner = await prepareOwnedRuntime(second);
    assert.notEqual(firstOwner.pid, secondOwner.pid);
    for (const agentDir of [first, second]) {
      assert.deepEqual(JSON.parse(readFileSync(join(agentDir, "server-registration-v1.json"), "utf8")), {
        version: 1, agentDir, serverDir: join(agentDir, "server"),
      });
      assert.equal(existsSync(join(agentDir, "managed-runtime")), false);
    }
    assert.deepEqual(readdirSync(releases), builds);
  } finally {
    try {
      await stopOwnedRuntime(join(first, "server"), firstOwner);
      removeOwnedFixture(first);
    } finally {
      await stopOwnedRuntime(join(second, "server"), secondOwner);
      removeOwnedFixture(second);
    }
  }

  const corrupt = join(releases, builds[0], "package.json");
  const mode = statSync(corrupt).mode;
  chmodSync(corrupt, mode | 0o200);
  appendFileSync(corrupt, "\n");
  chmodSync(corrupt, mode);
  const third = makeOwnedRuntimeFixture("pi-template-third-");
  t.after(() => removeOwnedFixture(third));
  await assert.rejects(prepareOwnedRuntime(third), /runtime closure integrity mismatch/);
  assert.equal(inspectDaemonOwner(join(third, "server")).status, "missing");
});
