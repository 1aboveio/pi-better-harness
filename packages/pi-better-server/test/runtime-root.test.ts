import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { readRuntimeRegistration, runtimeRoot } from "../src/runtime/root.ts";

test("only startup recreates the registered transport after directory cleanup", { skip: process.platform === "win32" }, t => {
  const agent = realpathSync(mkdtempSync("/tmp/pi-root-"));
  t.after(() => rmSync(agent, { recursive: true, force: true }));
  const transport = join(agent, "transport");
  const other = join(agent, "other");
  const root = runtimeRoot(agent, transport);
  const registration = join(agent, "server-registration-v1.json");
  const original = readFileSync(registration, "utf8");

  for (const requested of [transport, other]) {
    rmSync(transport, { recursive: true });
    assert.throws(() => readRuntimeRegistration(agent), { code: "ENOENT" });
    assert.equal(existsSync(transport), false);
    assert.deepEqual(runtimeRoot(agent, requested), root);
    assert.deepEqual(readRuntimeRegistration(agent), root);
    assert.equal(existsSync(other), false);
    assert.equal(readFileSync(registration, "utf8"), original);
  }
});

test("recovery does not create a transport through a replaced parent", { skip: process.platform === "win32" }, t => {
  const agent = realpathSync(mkdtempSync("/tmp/pi-root-"));
  t.after(() => rmSync(agent, { recursive: true, force: true }));
  const parent = join(agent, "original");
  const target = join(agent, "target");
  const transport = join(parent, "transport");
  runtimeRoot(agent, transport);
  rmSync(parent, { recursive: true });
  mkdirSync(target);
  symlinkSync(target, parent);
  assert.throws(() => runtimeRoot(agent, transport), /transport parent changed/);
  assert.equal(existsSync(join(target, "transport")), false);
});
