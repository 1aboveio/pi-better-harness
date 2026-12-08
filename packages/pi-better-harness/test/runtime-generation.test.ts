import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { retainInstalledGeneration } from "../extensions/runtime-generation/generation.ts";
import { observeTaskRecord, taskRecordWriter } from "../extensions/runtime-generation/task-record.ts";

const posix = process.platform === "darwin" || process.platform === "linux";

test("retains the npm module closure once per process and excludes npm configuration", { skip: !posix }, t => {
  const agent = realpathSync(mkdtempSync(join(tmpdir(), "wave0-generation-")));
  t.after(() => rmSync(agent, { recursive: true, force: true }));
  const installed = join(agent, "npm", "node_modules", "pi-better-harness");
  mkdirSync(installed, { recursive: true, mode: 0o700 });
  writeFileSync(join(agent, "npm", "package-lock.json"), "{}");
  writeFileSync(join(agent, "npm", ".npmrc"), "fixture only");
  const marker = join(installed, "lazy.js");
  writeFileSync(marker, "A");
  symlinkSync(marker, join(installed, "absolute-link"));
  assert.throws(() => retainInstalledGeneration(agent, installed), /escapes the npm tree/);
  rmSync(join(installed, "absolute-link"));
  symlinkSync("lazy.js", join(installed, "relative-link"));
  const retained = retainInstalledGeneration(agent, installed);
  writeFileSync(marker, "B");
  assert.equal(retainInstalledGeneration(agent, installed), retained);
  assert.equal(readFileSync(join(retained, "relative-link"), "utf8"), "A");
  assert.equal(existsSync(join(retained, "../../.npmrc")), false);
});

test("task observation is scoped, versioned and owned by a single producer", { skip: !posix }, t => {
  const agent = mkdtempSync(join(tmpdir(), "wave0-task-"));
  t.after(() => rmSync(agent, { recursive: true, force: true }));
  const id = "bg_direct_abc_def_1";
  const task = { id, workspace: "/private/work", sessionId: "owner-session", status: "running" };
  const publish = taskRecordWriter(agent);
  assert.deepEqual(observeTaskRecord(agent, task.workspace, id), { status: "unavailable" });
  publish(task);
  assert.throws(() => taskRecordWriter(agent)({ ...task, sessionId: "other" }), /EEXIST/);
  assert.deepEqual(observeTaskRecord(agent, "/foreign", id), { status: "unavailable" });
  assert.deepEqual(observeTaskRecord(agent, task.workspace, id), { ...task, version: 1, exitCode: null });
  publish({ ...task, status: "succeeded", exitCode: 0 });
  assert.deepEqual(observeTaskRecord(agent, task.workspace, id), { ...task, version: 1, status: "succeeded", exitCode: 0 });
  const path = join(agent, "runtime-task-records-wave0", `${id}.json`);
  writeFileSync(path, JSON.stringify({ ...task, version: 2, exitCode: 0 }));
  assert.throws(() => observeTaskRecord(agent, task.workspace, id), /Unsupported task record/);
  assert.throws(() => publish({ ...task, status: "failed", exitCode: 1 }), /changed outside its owner/);
  writeFileSync(path, JSON.stringify({ ...task, version: 1, status: "future-state", exitCode: null }));
  assert.throws(() => observeTaskRecord(agent, task.workspace, id), /Unsupported task record/);
  chmodSync(path, 0o644);
  assert.throws(() => observeTaskRecord(agent, task.workspace, id), /Unsafe task record/);
});
