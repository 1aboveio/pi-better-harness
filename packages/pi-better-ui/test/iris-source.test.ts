import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createIrisSource, IRIS_SAMPLE_TTL_MS } from "../src/iris-source.ts";

const workspace = "iris-test";
const scope = { workspace, session: "session", target: "target" };
const request = { species: "setosa", fields: ["species"], limit: 1 };
const sink = () => { assert.fail("unexpected delivery"); };
const authenticate = (credential: string) => credential ? { subject: credential, workspace, permission: "sample" as const } : undefined;

test("source scope denies unauthenticated or cross-workspace requests without opening a file", async () => {
  const source = createIrisSource({ path: "missing-source.csv", authenticate });
  assert.equal(await source.summarize(workspace, () => undefined), undefined);
  assert.equal(await source.summarize("other", () => ({ workspace: "other", credential: "sample" })), undefined);
  assert.equal(source.bindTarget(scope, () => ({ ...scope, credential: "" }), sink).select(request), undefined);
});

test("a different sample-authorized subject and a different source instance cannot use a reference", async t => {
  const options = { path: "missing-source.csv", authenticate };
  const source = createIrisSource(options);
  const secondSource = createIrisSource(options);
  let credential = "first";
  const access = () => ({ ...scope, credential });
  const first = source.bindTarget(scope, access, sink);
  const second = secondSource.bindTarget(scope, access, sink);
  t.after(() => { first.revoke(); second.revoke(); });
  const ref = first.select(request)!;
  assert.ok(ref);
  assert.ok(second.select(request));
  assert.equal(await second.read(ref), false);
  credential = "second";
  assert.equal(await first.read(ref), false);
  credential = "first";
  assert.equal(await first.read(ref), false);
});

test("expires at the deadline and refuses malformed or oversized selections", async t => {
  let now = 0;
  const source = createIrisSource({ path: "missing-source.csv", authenticate, now: () => now });
  const target = source.bindTarget(scope, () => ({ ...scope, credential: "sample" }), sink);
  t.after(target.revoke);
  for (const input of [null, [], { ...request, extra: true }, { ...request, limit: NaN }, { ...request, limit: 0 },
    { ...request, limit: 1.5 }, { ...request, limit: 4 }, { ...request, fields: [] },
    { ...request, fields: ["species", "species"] }, { ...request, fields: ["sepal_length"] }]) {
    assert.equal(target.select(input), undefined);
  }
  const ref = target.select(request)!;
  assert.ok(ref);
  now = IRIS_SAMPLE_TTL_MS;
  assert.equal(await target.read(ref), false);
  assert.equal(target.deliver(ref), false);
});

test("a wrong source version fails closed on both aggregate and sample reads", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-iris-test-"));
  t.after(() => rm(dir, { recursive: true }));
  const path = join(dir, "wrong.csv");
  // Match the expected byte length so the pinned content check is decisive.
  await writeFile(path, Buffer.alloc(3858, "x"));
  const source = createIrisSource({ path, authenticate });
  const access = () => ({ ...scope, credential: "sample" });
  await assert.rejects(source.summarize(workspace, access), { message: "Iris source unavailable." });
  const target = source.bindTarget(scope, access, sink);
  t.after(target.revoke);
  const ref = target.select(request)!;
  assert.ok(ref);
  await assert.rejects(target.read(ref), { message: "Iris source unavailable." });
  assert.equal(target.deliver(ref), false);
});
