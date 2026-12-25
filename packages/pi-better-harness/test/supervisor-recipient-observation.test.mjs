import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs, { mkdtempSync, realpathSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as flush } from "node:timers/promises";
import { test } from "node:test";
import { SUPERVISOR_RECIPIENT_EVENT, supervisorRecipientHintPath } from "pi-better-server/src/runtime/supervisor-recipient.ts";
import { registerSupervisorRecipient } from "../extensions/supervisor/recipient.ts";

const repairMs = 4500;
const watched = process.platform !== "win32";

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pbh-supervisor-repair-")));
  const directory = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = root;
  const settingsPath = join(root, "settings.json");
  function settings(sessionIds, scenarios = ["outcome-recovery"]) {
    const pending = `${settingsPath}.pending`;
    writeFileSync(pending, JSON.stringify({ piBetterHarness: { supervisorMode: { enabled: true,
      scenarios, ...(sessionIds && { scope: "selected", sessionIds }) } } }));
    renameSync(pending, settingsPath);
  }
  settings();
  let settingsStats = 0, settingsReads = 0;
  const { statSync, readFileSync } = fs;
  t.mock.method(fs, "statSync", (path, ...args) => {
    if (path === settingsPath) settingsStats++;
    return statSync(path, ...args);
  });
  t.mock.method(fs, "readFileSync", (path, ...args) => {
    if (path === settingsPath) settingsReads++;
    return readFileSync(path, ...args);
  });
  const watches = new Map();
  t.mock.method(fs, "watch", (path, _opts, notify) => {
    assert.ok(!watches.has(path), `duplicate watch for ${path}`);
    const handle = Object.assign(new EventEmitter(), { close: () => watches.delete(path), notify });
    watches.set(path, handle);
    return handle;
  });
  syncBuiltinESMExports();
  const intervals = new Map();
  const setInterval = t.mock.method(globalThis, "setInterval", (tick, ms) => {
    assert.equal(ms, repairMs);
    const handle = { unref() {} };
    intervals.set(handle, tick);
    return handle;
  });
  t.mock.method(globalThis, "clearInterval", handle => intervals.delete(handle));
  let timerCallbacks = 0;
  async function tick() {
    for (const callback of intervals.values()) { timerCallbacks++; callback(); }
    await settle();
  }
  async function settle() {
    // The fake transport replies in microtasks. Scheduling and the attach drain each use setImmediate.
    await flush();
    await flush();
    await flush();
  }
  const owners = [];
  function start(sessionId, { marker = watched, versioned = true } = {}) {
    const calls = [], listeners = new Map();
    const path = supervisorRecipientHintPath(root, { workspace: root, sessionId });
    const file = join(root, `${sessionId}.jsonl`);
    writeFileSync(file, "");
    const ctx = { cwd: root, isIdle: () => true, sessionManager: {
      getSessionFile: () => file, getSessionId: () => sessionId, getLeafId: () => "owner-branch",
    } };
    const state = { revision: 0, closed: 0, settingsChanges: 0, calls, path, sessionId, shutdown() {
      listeners.get("session_shutdown")({ reason: "reload" }, ctx);
    } };
    ownsStart();
    owners.push(state);
    return state;

    function ownsStart() {
      const pi = { on: (event, listener) => listeners.set(event, listener) };
      const host = {
        root, instanceId: "test-embedded",
        connect(wake) {
          state.wake = wake;
          return {
            ready: Promise.resolve({ instanceId: host.instanceId, capabilities: ["runtime-supervisor-review-recipient-v1"] }),
            async request(type, fields) {
              if (type === "runtime_bind_catalog_host") return;
              calls.push(fields.reviewId ? [fields.action, fields.reviewId] : fields.action);
              if (fields.action === "attach") {
                assert.equal(fields.authority.sessionId, sessionId);
                if (marker) writeFileSync(path, "", { mode: 0o600 });
                return { status: "attached", writerId: sessionId, ...(versioned && { recipientRevision: state.revision }) };
              }
              if (fields.action === "revision") return { revision: state.revision };
              if (fields.action === "event-requests") return { events: [] };
              assert.equal(fields.action, "list");
              return { reviews: [] };
            },
            close() { state.closed++; },
          };
        },
      };
      registerSupervisorRecipient(pi, undefined, { verify: () => false, settingsChanged: () => state.settingsChanges++, async requested() {} }, host)(ctx);
    }
  }
  t.after(() => {
    try { for (const owner of owners) owner.shutdown(); }
    finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
      if (directory === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = directory;
      rmSync(root, { recursive: true, force: true });
    }
  });
  return { start, settings, tick, settle, root, watches, intervals, intervalStarts: () => setInterval.mock.callCount(),
    counts: () => ({ settingsStats, settingsReads, timerCallbacks }) };
}

for (const attachments of [1, 16, 32]) test(`${attachments} idle Supervisor attachments share a repair timer and settings checks`, async t => {
  const f = fixture(t);
  const owners = Array.from({ length: attachments }, (_, index) => f.start(`owner-${index}`));
  await f.settle();
  for (const owner of owners) assert.deepEqual(owner.calls, ["attach", "list"]);
  const initial = f.counts();
  assert.equal(f.intervalStarts(), 1);
  assert.equal(initial.settingsReads, 1);

  for (let i = 0; i < 7; i++) await f.tick();
  const idle = f.counts();
  assert.deepEqual(idle, { settingsStats: initial.settingsStats + 7, settingsReads: 1, timerCallbacks: 7 });
  for (const owner of owners) assert.deepEqual(owner.calls.slice(2), watched ? [] : Array(7).fill("revision"));

  // Neither the scoped event nor the file touch arrives. The durable sweep still finds the change.
  owners[0].revision++;
  await f.tick();
  assert.deepEqual(owners[0].calls.slice(-2), ["revision", "list"]);
  assert.ok(owners.slice(1).every(owner => owner.calls.filter(action => action === "list").length === 1));
  for (const owner of owners) owner.shutdown();
  assert.equal(f.watches.size, 0);
  assert.equal(f.intervals.size, 0);
  await f.tick();
  assert.equal(f.counts().timerCallbacks, 8);
});

test("marker, RPC, and repair wakes stay scoped and settings opt-out survives a missed notification", async t => {
  const f = fixture(t);
  const owner = f.start("owner"), sibling = f.start("sibling", { marker: false });
  const older = f.start("older", { versioned: false, marker: false });
  await f.settle();

  owner.revision++;
  if (watched) utimesSync(owner.path, new Date(1_000), new Date(1_000));
  await f.tick();
  assert.deepEqual(owner.calls, ["attach", "list", "revision", "list"]);
  assert.deepEqual(sibling.calls, ["attach", "list", "revision"]);
  assert.deepEqual(older.calls, ["attach", "list"]);

  if (watched) {
    owner.revision++;
    f.watches.get(owner.path).notify("change");
    await f.settle();
    assert.deepEqual(owner.calls.slice(-2), ["revision", "list"]);
    f.watches.get(owner.path).emit("error", new Error("watch lost"));
    await f.settle();
    const prior = owner.calls.length;
    await f.tick();
    assert.deepEqual(owner.calls.slice(prior), ["revision"]);
  }
  older.wake({ type: SUPERVISOR_RECIPIENT_EVENT, reviewId: "specific-review" });
  await f.settle();
  assert.deepEqual(older.calls.at(-1), ["list", "specific-review"]);
  assert.ok(!owner.calls.some(Array.isArray) && !sibling.calls.some(Array.isArray));

  const before = f.counts();
  f.settings([owner.sessionId]);
  await f.tick();
  assert.deepEqual(f.counts(), { settingsStats: before.settingsStats + 1, settingsReads: before.settingsReads + 1,
    timerCallbacks: before.timerCallbacks + 1 });
  assert.deepEqual([owner.closed, sibling.closed, older.closed], [0, 1, 1]);
  assert.deepEqual([owner.settingsChanges, sibling.settingsChanges, older.settingsChanges], [1, 1, 1]);

  owner.wake({ type: "runtime_supervisor_event_ready" });
  await f.settle();
  assert.ok(!owner.calls.includes("event-requests"));
  f.settings([owner.sessionId], ["outcome-recovery", "stall-diagnosis"]);
  f.watches.get(f.root).notify("rename", "settings.json");
  await f.settle();
  assert.equal(owner.calls.at(-1), "event-requests");
  assert.ok(!sibling.calls.includes("event-requests") && !older.calls.includes("event-requests"));
  owner.shutdown();
  assert.equal(f.intervals.size, 0);
});
