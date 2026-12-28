import assert from "node:assert/strict";
import { once } from "node:events";
import { request } from "node:http";
import { Server } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { WebSocket } from "ws";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { installResultFollowup } from "../src/result-followup.ts";
import { installResultLinks } from "../src/result-link.ts";
import { MAX_UPDATE_ACTION_BYTES, type ResultRequest } from "../src/result-action.ts";
import type { DataRequest, ResultData } from "../src/result-data.ts";
import type { ReplacementFrame } from "../src/result-replacement.ts";
import { RESULT_TTL_MS, ResultServer, type ResultTarget } from "../src/result-server.ts";
import { jsxPage, omitNullRenderOptions, publicTable } from "../src/view.ts";

const body = publicTable({ title: "Readings", publicTable: { columns: ["Station", "Count"], rows: [["North", 12]] } });

async function publish(server: ResultServer, body: string, available: () => boolean) {
  const { reference } = await server.publish(body, available);
  const target = server.terminalTarget(reference, new URL(reference).hash.slice(1));
  assert.ok(target);
  return target;
}

function resultRequest(link: string, options: { route?: string; method?: string; headers?: Record<string, string>; body?: string } = {}) {
  const url = new URL(link);
  const [id, token] = url.hash.slice(1).split(".");
  return new Promise<{ status: number | undefined; body: string }>((resolve, reject) => {
    const req = request(new URL(options.route ?? `/result/${id}/instances`, url.origin), {
      method: options.method ?? "POST", headers: { Authorization: `Bearer ${token}`,
        ...(options.body ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(options.body) } : {}), ...options.headers }, agent: false,
    }, res => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", chunk => { body += chunk; });
      res.on("error", reject);
      res.on("end", () => resolve({ status: res.statusCode, body }));
    });
    req.on("error", reject);
    req.end(options.body);
  });
}

type Instance = ResultTarget & { label: string; token: string };
async function open(link: string) {
  const reply = await resultRequest(link);
  assert.equal(reply.status, 201);
  return JSON.parse(reply.body) as { instance: Instance; expiresIn: number; table: unknown };
}

function tabRequest(link: string, tab: Instance, method: "POST" | "DELETE", body?: unknown, credential = tab.token) {
  const suffix = method === "POST" ? "/selection" : "";
  return resultRequest(link, { method, route: `/result/${tab.resultId}/instances/${tab.instanceId}${suffix}`,
    headers: { Authorization: `Bearer ${credential}` }, body: body === undefined ? undefined : JSON.stringify(body) });
}

function connect(t: TestContext, link: string, tab: Instance, token = tab.token, origin = new URL(link).origin) {
  const url = new URL(`/result/${tab.resultId}/instances/${tab.instanceId}/events`, link);
  url.protocol = "ws:";
  const socket = new WebSocket(url, ["pi-result-v1", `tab.${token}`], { origin });
  t.after(() => socket.terminate());
  const events: (ResultTarget & { kind: string })[] = [];
  socket.on("message", bytes => events.push(JSON.parse(bytes.toString())));
  const ready = once(socket, "message");
  return { socket, events, ready };
}

function change(target: ResultTarget, rows: number[] | null) {
  const { viewVersion, selectionVersion, connectionVersion } = target;
  return { viewVersion, selectionVersion, connectionVersion, rows };
}

function actionRequest(link: string, tab: Instance, target: ResultTarget, requestId: number, extra: object = {}, token = tab.token) {
  const { resultId, instanceId, viewVersion, selectionVersion, connectionVersion } = target;
  return resultRequest(link, { route: `/result/${tab.resultId}/instances/${tab.instanceId}/action`, headers: { Authorization: `Bearer ${token}` },
    body: JSON.stringify({ resultId, instanceId, viewVersion, selectionVersion, connectionVersion, component: "table", requestId, action: "explain", ...extra }) });
}

test("update POST bounds account for UTF-8 and JSON escapes without enlarging other actions", async t => {
  const admitted: ResultRequest[] = [];
  const server = new ResultServer(undefined, { onExplain: work => { admitted.push(work); return true; } });
  t.after(() => server.close());
  const { reference } = await server.publish(body, () => true, undefined, undefined, undefined,
    { code: "fixture", reset: false, actions: ["update", "explain"] });
  const link = server.terminalTarget(reference, new URL(reference).hash.slice(1))!;
  const { instance: tab } = await open(link);
  const connected = connect(t, link, tab);
  await connected.ready;
  const { resultId, instanceId, viewVersion, selectionVersion, connectionVersion } = connected.events[0];
  const address = { resultId, instanceId, viewVersion, selectionVersion, connectionVersion, component: "table" };
  const post = (raw: string, token = tab.token) => resultRequest(link, {
    route: `/result/${resultId}/instances/${instanceId}/action`, headers: { Authorization: `Bearer ${token}` }, body: raw,
  });
  const action = (requestId: number, instruction: string) => ({ ...address, requestId, action: "update", instruction });
  const controls = ["界".repeat(512), '"\\'.repeat(256), "\ud800".repeat(512)];
  for (const [index, instruction] of controls.entries()) {
    const requestId = Number.MAX_SAFE_INTEGER - controls.length + index;
    const raw = JSON.stringify(action(requestId, instruction));
    assert.ok(Buffer.byteLength(raw) > 1024 && Buffer.byteLength(raw) <= MAX_UPDATE_ACTION_BYTES);
    assert.equal((await post(raw, "invalid")).status, 404);
    assert.equal((await post(raw)).status, 202);
    assert.equal(admitted.length, index + 1);
    const work = admitted[index];
    assert.equal(work.mode, "update");
    assert.equal(JSON.parse(work.prompt.split("\n").at(-1)!).instruction, instruction);
    assert.equal(work.current(), true);
    assert.equal((await post(JSON.stringify({ ...address, requestId, action: "cancel" }))).status, 204);
    assert.equal(work.current(), false);
    work.finish({ kind: "failed" });
  }
  const next = action(Number.MAX_SAFE_INTEGER, "界".repeat(512));
  const malformed = [
    JSON.stringify({ ...next, instruction: next.instruction + "界" }),
    JSON.stringify({ ...next, instruction: next.instruction.slice(1) + "\n" }),
    JSON.stringify({ ...next, extra: "unexpected" }),
    JSON.stringify(next).slice(0, -1),
    JSON.stringify(next).padEnd(MAX_UPDATE_ACTION_BYTES + 1),
    JSON.stringify({ ...address, requestId: next.requestId, action: "explain" }).padEnd(1025),
  ];
  for (const raw of malformed) assert.equal((await post(raw)).status, 400);
  assert.equal(admitted.length, controls.length);
  assert.deepEqual(connected.events.map(frame => frame.kind), ["ready"]);
});

const snapshot = { type: "linked-issues", source: "issues", version: "v1", readAt: "2026-01-01T00:00:00Z", completeness: "complete",
  units: { estimateHours: "h" }, issues: [], statuses: [], blocks: [] } satisfies ResultData;

test("approved generated Data reads unicast once with 1 or 16 unrelated tabs and sessions", async t => {
  for (const count of [1, 16]) await t.test(String(count), async t => {
    let checks = 0;
    let unrelatedChecks = 0;
    let reads = 0;
    let approvals = 0;
    const server = new ResultServer(undefined, { approveData: async () => { approvals++; return true; } });
    t.after(() => server.close());
    const { reference } = await server.publish(body, () => { checks++; return true; }, undefined, undefined, undefined,
      { code: "fixture", reset: false, actions: ["select"] }, {
      descriptor: { action: "refresh", scope: "issues", publicView: "linked-issues" },
      async read(work) {
        if (!await work.approve()) return;
        reads++;
        work.finish({ data: snapshot });
      },
    });
    const link = server.terminalTarget(reference, new URL(reference).hash.slice(1))!;
    const otherLink = await publish(server, body, () => { unrelatedChecks++; return true; });
    const { instance: tab } = await open(link);
    const active = connect(t, link, tab);
    await active.ready;
    const tabs = await Promise.all(Array.from({ length: count }, async () => {
      const { instance } = await open(otherLink);
      const connected = connect(t, otherLink, instance);
      await connected.ready;
      return connected;
    }));
    const sessions = await Promise.all(Array.from({ length: count }, async () => {
      const separate = new ResultServer();
      t.after(() => separate.close());
      const separateLink = await publish(separate, body, () => { unrelatedChecks++; return true; });
      const { instance: unrelated } = await open(separateLink);
      const separateTab = connect(t, separateLink, unrelated);
      await separateTab.ready;
      return separateTab;
    }));
    checks = unrelatedChecks = 0;
    assert.equal(reads, 0);
    const target = active.events[0];
    const data = once(active.socket, "message");
    const start = performance.now();
    assert.equal((await actionRequest(link, tab, target, 1, { action: "refresh" })).status, 202);
    const [frame] = await data;
    t.diagnostic(`Data at ${count} unrelated tabs and sessions: ${(performance.now() - start).toFixed(2)} ms, ${checks} target checks`);
    assert.deepEqual(JSON.parse(frame.toString()).data, snapshot);
    assert.equal(checks, 5);
    assert.equal(unrelatedChecks, 0);
    assert.equal(reads, 1);
    assert.equal(approvals, 1);
    assert.ok([...tabs, ...sessions].every(other => other.events.length === 1));
  });
});

test("a generated tab interleaves directed Text, Data and UI without retargeting its copy", async t => {
  let selected: string | undefined;
  let text!: ResultRequest;
  let releaseRead!: () => void;
  const gate = new Promise<void>(resolve => { releaseRead = resolve; });
  const server = new ResultServer(undefined, {
    approveData: async () => true, onExplain(request) { text = request; return true; },
    onSelection(selection) { selected = selection.label; },
  });
  t.after(() => server.close());
  const jsx = { code: "fixture", reset: false, actions: ["select", "explain", "update"] } as const;
  const { reference } = await server.publish(body, () => true, undefined, undefined, undefined, { ...jsx, actions: [...jsx.actions] }, {
    descriptor: { action: "refresh", scope: "issues" },
    async read(request) {
      if (!await request.approve()) return;
      await gate;
      request.finish({ data: snapshot });
    },
  });
  const link = server.terminalTarget(reference, new URL(reference).hash.slice(1))!;
  const { instance: a } = await open(link);
  const { instance: b } = await open(link);
  const first = connect(t, link, a);
  const copy = connect(t, link, b);
  await Promise.all([first.ready, copy.ready]);
  const target = first.events[0];
  assert.equal((await actionRequest(link, a, target, 1)).status, 202);
  assert.equal((await tabRequest(link, b, "POST", change(copy.events[0], [0]))).status, 200);
  const answer = once(first.socket, "message");
  text.finish({ kind: "text", text: "North has 12." });
  assert.equal(JSON.parse(String((await answer)[0])).text, "North has 12.");
  assert.equal((await actionRequest(link, a, target, 1, { action: "refresh" })).status, 409);
  assert.equal((await actionRequest(link, a, target, 2, { action: "refresh" })).status, 202);
  assert.equal((await tabRequest(link, b, "POST", change(copy.events[1], null))).status, 200);
  const data = once(first.socket, "message");
  releaseRead();
  assert.deepEqual(JSON.parse(String((await data)[0])).data, snapshot);
  assert.equal((await actionRequest(link, a, target, 3, { action: "update", instruction: "Change the layout" })).status, 202);
  const prepare = once(first.socket, "message");
  text.finish({ kind: "ui", replacement: { title: "New layout", jsx: { ...jsx, actions: [...jsx.actions] } } });
  const { updateId } = JSON.parse(String((await prepare)[0]));
  const commit = once(first.socket, "message");
  assert.equal((await resultRequest(link, { route: `/result/${a.resultId}/instances/${a.instanceId}/replacement`,
    headers: { Authorization: `Bearer ${a.token}` }, body: JSON.stringify({ updateId, ready: true }) })).status, 204);
  assert.equal(JSON.parse(String((await commit)[0])).kind, "commit-ui");
  assert.equal(selected, b.label);
  assert.ok(copy.events.every(frame => frame.kind === "ready" || frame.kind === "selection"));
});

test("Data rejects a page credential, scope overrides, duplicates and late returns", async t => {
  for (const cause of ["revocation", "selection", "disconnect", "denial"]) await t.test(cause, async t => {
    let grant = true;
    let reads = 0;
    let work!: DataRequest;
    let release!: () => void;
    let markStaged!: () => void;
    const staged = new Promise<void>(resolve => { markStaged = resolve; });
    const server = new ResultServer(undefined, { approveData: async () => cause !== "denial" });
    t.after(() => server.close());
    const { reference } = await server.publish(body, () => grant, undefined, undefined, { binding: {
      descriptor: { action: "refresh", scope: "issues" }, async read(request) {
        work = request;
        if (!await request.approve()) {
          request.finish({ failure: "declined" });
          return;
        }
        reads++;
        await new Promise<void>(resolve => { release = resolve; markStaged(); });
        request.finish({ data: snapshot });
      },
    } });
    const link = server.terminalTarget(reference, new URL(reference).hash.slice(1))!;
    const token = new URL(link).hash.split(".")[1];
    const { instance: tab } = await open(link);
    const active = connect(t, link, tab);
    await active.ready;
    const target = active.events[0];
    assert.equal(await server.prepareReplacement(target, { title: "Unapproved view", jsx: { code: "fixture", reset: false } }), false);
    assert.equal(server.currentTarget(target)?.target.viewVersion, target.viewVersion);
    assert.deepEqual(active.events.map(event => event.kind), ["ready"]);
    assert.equal((await actionRequest(link, tab, target, 1, { action: "refresh" }, token)).status, 404);
    assert.equal((await actionRequest(link, tab, target, 1, { action: "refresh", workspace: "other", limit: 4 })).status, 400);
    assert.equal((await actionRequest(link, tab, target, 1, { action: "sample" })).status, 403);
    assert.equal(reads, 0);
    const frame = cause === "denial" ? once(active.socket, "message") : undefined;
    assert.equal((await actionRequest(link, tab, target, 2, { action: "refresh" })).status, 202);
    if (frame) {
      assert.equal(JSON.parse((await frame)[0].toString()).failure, "declined");
      assert.equal(reads, 0);
      return;
    }
    await staged;
    assert.equal((await actionRequest(link, tab, target, 2, { action: "refresh" })).status, 409);
    if (cause === "revocation") grant = false;
    if (cause === "selection") assert.equal((await tabRequest(link, tab, "POST", change(target, []))).status, 200);
    if (cause === "disconnect") {
      const closed = once(active.socket, "close");
      active.socket.close();
      await closed;
    }
    release();
    await delay(10);
    assert.ok(work.signal.aborted);
    assert.equal(reads, 1);
    assert.ok(active.events.every(event => event.kind !== "data"));
  });
});

test("a generated replacement advances only its ready target and rejects old, foreign and withdrawn acknowledgments", async t => {
  for (const count of [1, 16]) await t.test(`${count} unrelated tabs and sessions`, async t => {
    let ownChecks = 0;
    let unrelatedChecks = 0;
    const server = new ResultServer();
    t.after(() => server.close());
    const jsx = { code: "fixture", reset: false, actions: ["select", "update"] as const };
    const compiled = { ...jsx, actions: [...jsx.actions] };
    const { reference } = await server.publish(body, () => { ownChecks++; return true; }, undefined, undefined, undefined, compiled);
    const link = server.terminalTarget(reference, new URL(reference).hash.slice(1))!;
    const { instance: tab } = await open(link);
    const owner = connect(t, link, tab);
    await owner.ready;
    const siblingLink = await publish(server, body, () => { unrelatedChecks++; return true; });
    const others = await Promise.all(Array.from({ length: count }, async () => {
      const session = new ResultServer();
      t.after(() => session.close());
      const foreignLink = await publish(session, body, () => { unrelatedChecks++; return true; });
      const { instance: sibling } = await open(siblingLink);
      const { instance: foreign } = await open(foreignLink);
      const pair = [connect(t, siblingLink, sibling), connect(t, foreignLink, foreign)];
      await Promise.all(pair.map(connection => connection.ready));
      return pair;
    }));
    const ack = (updateId: string, ready: boolean, token = tab.token) => resultRequest(link, {
      route: `/result/${tab.resultId}/instances/${tab.instanceId}/replacement`, headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify({ updateId, ready }),
    });
    const stage = async (target: ResultTarget) => {
      const frame = once(owner.socket, "message");
      const result = server.prepareReplacement(target, { title: "Next", jsx: compiled });
      const [message] = await frame;
      const prepared = JSON.parse(message.toString()) as Extract<ReplacementFrame, { kind: "prepare-ui" }>;
      assert.equal(prepared.kind, "prepare-ui");
      return { result, prepared };
    };
    await tabRequest(link, tab, "POST", change(owner.events[0], [0]));
    const target = server.targetForLabel(tab.label)!.target;
    const start = performance.now();
    ownChecks = unrelatedChecks = 0;
    const { result, prepared } = await stage(target);
    assert.deepEqual(prepared.rows, [0]);
    assert.equal(prepared.cleared, false);
    assert.equal((await ack(prepared.updateId, true, "invalid")).status, 404);
    assert.equal(server.publicSummary(target)?.title, "Readings");
    assert.equal((await ack(prepared.updateId, true)).status, 204);
    assert.equal(await result, true);
    assert.equal(ownChecks, 4);
    assert.equal(unrelatedChecks, 0);
    assert.deepEqual(owner.events.map(frame => frame.kind), ["ready", "selection", "prepare-ui", "commit-ui"]);
    assert.ok(others.flat().every(connection => connection.events.length === 1));
    t.diagnostic(`one prepare and one commit, 4 owner authority checks, zero unrelated work, ${(performance.now() - start).toFixed(2)} ms loopback`);
    assert.equal((await ack(prepared.updateId, true)).status, 409);
    assert.equal((await tabRequest(link, tab, "POST", change(target, null))).status, 409);
    assert.equal((await actionRequest(link, tab, target, 1, { action: "update", instruction: "Change chart" })).status, 409);
    const current = server.targetForLabel(tab.label)!.target;
    const failed = await stage(current);
    assert.equal((await ack(failed.prepared.updateId, false)).status, 204);
    assert.equal(await failed.result, false);
    assert.deepEqual(server.targetForLabel(tab.label)?.target, current);
    const changed = await stage(current);
    assert.equal((await tabRequest(link, tab, "POST", change(current, null))).status, 200);
    assert.equal(await changed.result, false);
    assert.equal((await ack(changed.prepared.updateId, true)).status, 409);
    const disconnected = await stage(server.targetForLabel(tab.label)!.target);
    const closed = once(owner.socket, "close");
    owner.socket.close();
    await closed;
    assert.equal(await disconnected.result, false);
    const reconnect = connect(t, link, tab);
    await reconnect.ready;
    assert.equal((await ack(disconnected.prepared.updateId, true)).status, 409);
    assert.equal(reconnect.events[0].viewVersion, current.viewVersion);
    assert.equal(reconnect.events[0].connectionVersion, current.connectionVersion + 1);
    const revoked = server.prepareReplacement(reconnect.events[0], { title: "Denied", jsx: compiled });
    server.revoke(tab.resultId);
    assert.equal(await revoked, false);
    assert.equal((await ack(disconnected.prepared.updateId, true)).status, 404);
    const copy = await resultRequest(siblingLink);
    assert.equal(JSON.parse(copy.body).table.title, "Readings");
  });
});

test("result actions validate the exact address, reserve one run, and unicast with 1 or 16 other tabs and sessions", async t => {
  for (const tabs of [1, 16]) await t.test(String(tabs), async t => {
    let permitted = true;
    let calls = 0;
    let authority = 0;
    let unrelatedAuthority = 0;
    let otherSessionAuthority = 0;
    let work!: ResultRequest;
    const server = new ResultServer(undefined, { canExplain: () => permitted, onExplain: request => { calls++; work = request; return true; } });
    t.after(() => server.close());
    const link = await publish(server, body, () => { authority++; return true; });
    const otherLink = await publish(server, body, () => { unrelatedAuthority++; return true; });
    const { instance: tab } = await open(link);
    const active = connect(t, link, tab);
    await active.ready;
    const others = await Promise.all(Array.from({ length: tabs }, async () => {
      const { instance } = await open(otherLink);
      const connected = connect(t, otherLink, instance);
      await connected.ready;
      return { instance, ...connected };
    }));
    const sessions = await Promise.all(Array.from({ length: tabs }, async () => {
      const unrelated = new ResultServer();
      t.after(() => unrelated.close());
      const link = await publish(unrelated, body, () => { otherSessionAuthority++; return true; });
      const { instance } = await open(link);
      const connected = connect(t, link, instance);
      await connected.ready;
      return connected;
    }));
    const target = active.events[0];
    const other = others[0];
    for (const extra of [{ component: "other" }, { prompt: "arbitrary" }, { action: "read" }, { tool: "read" }, { url: "https://example.invalid" }]) {
      assert.equal((await actionRequest(link, tab, target, 1, extra)).status, 400);
    }
    assert.equal((await actionRequest(link, tab, other.events[0], 1)).status, 400);
    assert.equal((await actionRequest(link, tab, target, 1, {}, other.instance.token)).status, 404);
    permitted = false;
    assert.equal((await actionRequest(link, tab, target, 1)).status, 423);
    permitted = true;
    assert.equal((await actionRequest(link, tab, target, 1)).status, 409);
    authority = unrelatedAuthority = otherSessionAuthority = 0;
    const started = performance.now();
    assert.equal((await actionRequest(link, tab, target, 2)).status, 202);
    const admitted = performance.now();
    assert.equal(calls, 1);
    assert.match(work.prompt, /North/);
    assert.equal(authority, 2);
    assert.equal(unrelatedAuthority, 0);
    const reply = once(active.socket, "message");
    work.finish({ kind: "text", text: "North reading" });
    await reply;
    t.diagnostic(`loopback admission ${(admitted - started).toFixed(2)} ms, completion through socket ${(performance.now() - admitted).toFixed(2)} ms`);
    assert.equal(authority, 3);
    assert.equal(unrelatedAuthority, 0);
    assert.equal(otherSessionAuthority, 0);
    assert.equal((await actionRequest(link, tab, target, 2)).status, 409);
    assert.equal((await actionRequest(link, tab, target, 3)).status, 202);
    assert.equal((await actionRequest(otherLink, other.instance, other.events[0], 1)).status, 423);
    assert.equal((await actionRequest(otherLink, other.instance, other.events[0], 1, { action: "cancel" })).status, 409);
    assert.equal((await actionRequest(link, tab, target, 3, { action: "cancel" })).status, 204);
    work.finish({ kind: "text", text: "cancelled" });
    assert.equal((await actionRequest(otherLink, other.instance, other.events[0], 1)).status, 409);
    assert.deepEqual(active.events.map(frame => frame.kind), ["ready", "action"]);
    assert.ok([...others, ...sessions].every(socket => socket.events.length === 1));
    assert.equal(otherSessionAuthority, 0);
  });
});

test("pending public question takes a visible row once between two connected pages", async t => {
  let selected: number | undefined;
  const server = new ResultServer();
  t.after(() => server.close());
  const question = { id: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee", text: "Which public row?", pending: () => selected === undefined,
    answer: (row: number) => { selected = row; return true; } };
  const { reference } = await server.publish(body, () => true, undefined, question);
  const link = server.terminalTarget(reference, new URL(reference).hash.slice(1))!;
  const { instance: a } = await open(link);
  const { instance: b } = await open(link);
  const first = connect(t, link, a);
  const second = connect(t, link, b);
  await Promise.all([first.ready, second.ready]);
  const input = { action: "answer", questionId: question.id, row: 0 };
  assert.equal((await actionRequest(link, a, first.events[0], 1, { ...input, row: 1 })).status, 400);
  const replies = await Promise.all([actionRequest(link, a, first.events[0], 2, input), actionRequest(link, b, second.events[0], 1, input)]);
  assert.deepEqual(replies.map(reply => reply.status).sort(), [204, 410]);
  assert.equal(selected, 0);
});

test("timeouts, changed selection, reconnection, close and revocation suppress late text", async t => {
  for (const cause of ["timeout", "selection", "disconnect", "close", "revoke", "expiry"]) await t.test(cause, async t => {
    let now = 0;
    let work!: ResultRequest;
    const server = new ResultServer(() => now, { actionTimeoutMs: cause === "timeout" ? 20 : 1000,
      onExplain: request => { work = request; return true; } });
    t.after(() => server.close());
    const link = await publish(server, body, () => true);
    const { instance: tab } = await open(link);
    const first = connect(t, link, tab);
    await first.ready;
    const target = first.events[0];
    assert.equal((await actionRequest(link, tab, target, 1)).status, 202);
    let expectedFrames = 1;
    if (cause === "timeout") {
      await once(first.socket, "message");
      assert.equal((first.events[1] as unknown as { status: string }).status, "timeout");
      assert.equal((await actionRequest(link, tab, target, 2)).status, 423);
      expectedFrames++;
    } else if (cause === "selection") {
      const changed = once(first.socket, "message");
      assert.equal((await tabRequest(link, tab, "POST", change(target, []))).status, 200);
      await changed;
      expectedFrames++;
    } else if (cause === "disconnect") {
      const closed = once(first.socket, "close");
      first.socket.close();
      await closed;
      const next = connect(t, link, tab);
      await next.ready;
      assert.equal((await actionRequest(link, tab, target, 2)).status, 409);
      assert.equal(next.events.length, 1);
    } else if (cause === "close") {
      assert.equal((await tabRequest(link, tab, "DELETE")).status, 204);
    } else if (cause === "revoke") server.revoke(tab.resultId);
    else now += RESULT_TTL_MS;
    assert.equal(work.current(), false);
    work.finish({ kind: "text", text: "late" });
    await delay(15);
    assert.equal(first.events.length, expectedFrames);
  });
});

test("public table projects only bounded scalar cells", () => {
  assert.deepEqual(JSON.parse(body), { title: "Readings", columns: ["Station", "Count"], rows: [["North", "12"]] });
  const table = (rows: unknown[], extra = {}) => publicTable({ title: "Readings", publicTable: { columns: ["Value"], rows }, ...extra });
  assert.throws(() => table([[12]], { ref: "legacy" }), /only.*public table/);
  assert.throws(() => table([[12, 13]]), /match/);
  assert.throws(() => table([[{ html: "no" }]]), /short text/);
  assert.throws(() => table([[Infinity]]), /finite numbers/);
  assert.throws(() => table(Array.from({ length: 2000 }, () => ["x".repeat(512)])), /512 KiB/);
});

test("local JSX accepts null omissions and the registered reset action", () => {
  const params = { title: "Total", jsx: "export default () => <p>Total</p>", actions: ["reset"] };
  const omitted = omitNullRenderOptions({ ...params, ref: null, columns: null, publicTable: null });
  assert.deepEqual(jsxPage(omitted), { title: "Total", source: params.jsx, table: undefined, actions: ["reset"] });
  assert.throws(() => jsxPage({ ...params, ref: "current" }), /Supply only title/);
  assert.throws(() => jsxPage({ ...params, actions: ["read"] }), /registered JSX actions/);
});

test("loopback requires the exact Host, allowed origin, and publication credential before delivering", async t => {
  let now = 100;
  let allowed = true;
  const server = new ResultServer(() => now);
  t.after(() => server.close());
  const link = await publish(server, body, () => allowed);
  const origin = new URL(link).origin;
  const another = await publish(server, body, () => true);
  assert.equal(new URL(another).origin, origin);
  const check = async (status: number, options?: Parameters<typeof resultRequest>[1]) => {
    const response = await resultRequest(link, options);
    assert.equal(response.status, status);
    if (status === 201) assert.deepEqual(JSON.parse(response.body).table, JSON.parse(body));
    else assert.equal(response.body, "");
  };
  await check(403, { headers: { Host: "outside.invalid" } });
  await check(403, { headers: { Origin: "http://outside.invalid" } });
  await check(403, { headers: { "Sec-Fetch-Site": "cross-site" } });
  await check(405, { method: "GET" });
  await check(404, { headers: { Authorization: "" } });
  await check(404, { headers: { Authorization: `Bearer ${another.split(".").at(-1)}` } });
  now += RESULT_TTL_MS - 1;
  await check(201, { headers: { Origin: origin } });
  now++;
  await check(404);
  assert.equal(RESULT_TTL_MS, 15 * 60 * 1000);

  now = 200;
  const revoked = await publish(server, body, () => allowed);
  allowed = false;
  assert.deepEqual(await resultRequest(revoked), { status: 404, body: "" });
  allowed = true;
  assert.equal((await resultRequest(revoked)).status, 404);
  assert.equal((await resultRequest(another)).status, 201);
  server.close();
  await assert.rejects(resultRequest(another), { code: "ECONNREFUSED" });
});

test("clearing during startup cannot leave a listener or publish a stale result", async () => {
  const server = new ResultServer();
  const publication = server.publish(body, () => true);
  server.close();
  await assert.rejects(publication);
  await assert.rejects(server.publish(body, () => true), /unavailable/);
});

test("superseding a pending publication leaves delivered pages available", async t => {
  const server = new ResultServer();
  t.after(() => server.close());
  const bind = t.mock.method(Server.prototype, "listen");
  let current = true;
  const stale = server.publish(body, () => true, () => current);
  current = false;
  await assert.rejects(stale, /unavailable/);
  assert.equal(bind.mock.callCount(), 0, "An obsolete call must not start the listener");

  let firstCurrent = true;
  const first = server.publish(body, () => true, () => firstCurrent);
  firstCurrent = false;
  current = true;
  const replacement = server.publish(body, () => true, () => current);
  await assert.rejects(first, /unavailable/);
  const { reference, label } = await replacement;
  assert.equal(label, "R1", "Only the replacement was published");
  assert.equal(bind.mock.callCount(), 1, "Pending calls share one listener startup");
  const address = server.terminalTarget(reference, new URL(reference).hash.slice(1));
  assert.ok(address);
  current = false;
  assert.equal((await resultRequest(address)).status, 201);
});

test("one delivery checks one authority with 1 or 16 unrelated sessions", async t => {
  const counts = [0, 0];
  const primary = new ResultServer();
  t.after(() => primary.close());
  const link = await publish(primary, body, () => { counts[0]++; return true; });
  for (let size = 1; size <= 16; size++) {
    const other = new ResultServer();
    t.after(() => other.close());
    await other.publish(body, () => { counts[1]++; return true; });
    if (size !== 1 && size !== 16) continue;
    counts.fill(0);
    assert.deepEqual((await open(link)).table, JSON.parse(body));
    assert.deepEqual(counts, [1, 0], `${size} unrelated sessions`);
    console.log(`${size} unrelated sessions: 1 owner and 0 unrelated publication authority checks per open`);
  }
});

test("one commit reaches only its owning TUI with 1 or 16 unrelated sessions", { timeout: 5000 }, async t => {
  function session() {
    const counts = { callbacks: 0, status: 0, draftReads: 0, authority: 0, historyScans: 0, tools: 0 };
    const statuses: (string | undefined)[] = [];
    const handlers = new Map<string, Function>();
    const pi = {
      on(name: string, handler: Function) { handlers.set(name, handler); },
      registerCommand() {},
      getAllTools() { counts.tools++; throw new Error("unexpected tool lookup"); },
    };
    const emit = (name: string, event = {}, context = ctx) => handlers.get(name)!(event, context);
    const ctx = { mode: "tui", hasUI: true, isIdle: () => true,
      ui: { setStatus(_key: string, status?: string) { counts.status++; statuses.push(status); }, getEditorText() { counts.draftReads++; return ""; } },
      sessionManager: { getBranch() { counts.historyScans++; throw new Error("unexpected history scan"); } },
    };
    let allowed = true;
    const followup = installResultFollowup(pi as unknown as ExtensionAPI, () => server);
    const server = new ResultServer(undefined, {
      onSelection(selection) { counts.callbacks++; followup.selected(selection); },
      onDisconnect: followup.disconnected,
      onReconnect: followup.reconnected,
      onTab(label, open) { if (!open) followup.disconnected(label); },
    });
    t.after(() => server.close());
    emit("session_start");
    return { counts, statuses, emit, followup, server, allow: (value: boolean) => { allowed = value; }, available: () => { counts.authority++; return allowed; } };
  }

  const own = session();
  const { reference } = await own.server.publish(body, own.available, undefined, undefined, undefined,
    { code: "fixture", reset: false, actions: ["select"] });
  const link = own.server.terminalTarget(reference, new URL(reference).hash.slice(1))!;
  const { instance } = await open(link);
  const tab = connect(t, link, instance);
  const [ready] = await tab.ready;
  let target = JSON.parse(ready.toString()) as ResultTarget;
  const others: ReturnType<typeof session>[] = [];
  for (let size = 1; size <= 16; size++) {
    const other = session();
    const otherLink = await publish(other.server, body, other.available);
    const { instance: otherInstance } = await open(otherLink);
    await connect(t, otherLink, otherInstance).ready;
    others.push(other);
    if (size !== 1 && size !== 16) continue;
    const before = { ...own.counts };
    const unrelated = others.map(session => ({ ...session.counts }));
    const changed = await tabRequest(link, instance, "POST", change(target, [0]));
    assert.equal(changed.status, 200);
    const stale = target;
    target = JSON.parse(changed.body);
    const increments = Object.fromEntries(Object.entries(own.counts).map(([key, value]) => [key, value - before[key as keyof typeof before]]));
    assert.deepEqual(increments, { callbacks: 1, status: 1, draftReads: 1, authority: 2, historyScans: 0, tools: 0 });
    assert.equal(own.statuses.at(-1), `Result target ${instance.label} · 1 selected · North`);
    assert.deepEqual(others.map(session => session.counts), unrelated);
    t.diagnostic(`${size} unrelated sessions: ${JSON.stringify(increments)} in the owner, all increments zero elsewhere`);
    const namedQuestion = `/ui-ask ${instance.label} Which reading is selected?`;
    own.emit("input", { text: namedQuestion, source: "interactive" });
    own.emit("before_agent_start", { prompt: namedQuestion });
    const beforeInspect = own.counts.authority;
    assert.match(own.followup.resolve("inspect") ?? "", /"sample":\[\["North","12"\]\]/);
    assert.equal(own.counts.authority - beforeInspect, 1);
    assert.deepEqual(others.map(session => session.counts), unrelated);
    t.diagnostic(`${size} unrelated sessions: one owner authority check per named inspection, zero checks elsewhere`);
    assert.equal(await tabRequest(link, instance, "POST", change(stale, [0])).then(reply => reply.status), 409);
    assert.equal(own.counts.callbacks, before.callbacks + 1);
    if (size === 1) {
      const cleared = await tabRequest(link, instance, "POST", change(target, null));
      assert.equal(cleared.status, 200);
      target = JSON.parse(cleared.body);
    }
  }

  const natural = "What is in this selection?";
  own.emit("input", { text: natural, source: "interactive" });
  own.emit("before_agent_start", { prompt: natural });
  assert.equal(own.emit("context", { messages: [{ role: "user", content: natural, timestamp: 0 }] }), undefined);
  assert.equal((await tabRequest(link, instance, "POST", change(target, []))).status, 200);
  assert.match(own.followup.resolve("inspect")!, /"sample":\[\["North","12"\]\]/);
  assert.equal(own.followup.resolve("update"), undefined, "a captured turn authorizes at most one operation");
  target = JSON.parse((await tabRequest(link, instance, "POST", change(tab.events.at(-1)!, [0]))).body);

  const prompt = "/ui-ask current What is in this selection?";
  assert.equal(own.emit("input", { text: prompt, source: "interactive" }), undefined);
  own.emit("before_agent_start", { prompt });
  const messages = [{ role: "user", content: prompt, timestamp: 1 }];
  const first = own.emit("context", { messages });
  assert.match(first.messages[0].content[1].text, /"sample":\[\["North","12"\]\]/);
  assert.equal((await tabRequest(link, instance, "POST", change(target, []))).status, 200);
  assert.deepEqual(own.emit("context", { messages }), first, "a later commit replaced the submitted selection");
  assert.equal(own.emit("context", { messages: [...messages, { ...messages[0], timestamp: 2 }] }), undefined);
  const callbacks = own.counts.callbacks;
  const closed = once(tab.socket, "close");
  tab.socket.close();
  await closed;
  await connect(t, link, instance).ready;
  assert.equal(own.counts.callbacks, callbacks, "reconnect emitted a selection");
  assert.match(own.emit("context", { messages }).messages[0].content[1].text, /no longer available/);
  assert.equal(own.followup.resolve("inspect"), undefined, "a stale connection cannot inspect the previous capture");
  assert.equal(own.emit("input", { text: prompt, source: "interactive" }), undefined);
  own.emit("before_agent_start", { prompt });
  assert.match(own.emit("context", { messages }).messages[0].content[1].text, /"selectedRows":0/);
  assert.equal(messages[0].content, prompt, "provider context mutated the saved user message");

  const named = own.server.targetForLabel(instance.label)!;
  assert.equal((await tabRequest(link, instance, "POST", change(named.target, [0]))).status, 200);
  let otherChecks = 0;
  const second = await publish(own.server, JSON.stringify({ title: "Other readings", columns: ["Site", "Value"], rows: [["East", "99"]] }),
    () => { otherChecks++; return true; });
  const { instance: secondTab } = await open(second);
  const secondConnection = connect(t, second, secondTab);
  await secondConnection.ready;
  assert.equal((await tabRequest(second, secondTab, "POST", change(secondConnection.events.at(-1)!, [0]))).status, 200);
  assert.ok(own.statuses.at(-1)?.includes(secondTab.label));

  const explicit = `/ui-ask ${instance.label} How much is selected?`;
  const explicitMessages = [{ role: "user", content: explicit, timestamp: 3 }];
  const submitExplicit = () => {
    own.emit("input", { text: explicit, source: "interactive" });
    own.emit("before_agent_start", { prompt: explicit });
  };
  submitExplicit();
  const attached = own.emit("context", { messages: explicitMessages }).messages[0].content[1].text;
  const [summary] = JSON.parse(attached.split("\n", 2)[1]);
  assert.equal(summary.tab, instance.label);
  assert.deepEqual(summary.sample, [["North", "12"]]);
  assert.equal(own.followup.resolve("update"), undefined, "a question cannot become an update");
  const beforeInspect = own.counts.authority;
  otherChecks = 0;
  const inspected = own.followup.resolve("inspect");
  assert.ok(inspected, "named inspection must disclose the already-authorized summary");
  assert.deepEqual(JSON.parse(inspected), summary);
  assert.equal(own.counts.authority - beforeInspect, 1);
  assert.equal(otherChecks, 0);
  assert.equal(own.followup.resolve("inspect"), undefined);
  assert.equal(own.followup.resolve("update"), undefined);
  assert.equal(own.followup.replacement(), undefined);
  assert.equal(others[0].followup.resolve("inspect"), undefined);

  submitExplicit();
  const revokedContext = own.emit("context", { messages: explicitMessages });
  assert.match(revokedContext.messages[0].content[1].text, /"North","12"/);
  own.allow(false);
  assert.equal(own.followup.resolve("inspect"), undefined, "execution rechecks authority after submission");
  assert.match(own.emit("context", { messages: explicitMessages }).messages[0].content[1].text, /no longer available/);
  assert.equal(own.server.targetForLabel(instance.label), undefined);
  assert.equal(own.followup.resolve("inspect"), undefined, "a revoked target cannot expose cached rows");
  assert.ok(own.statuses.at(-1)?.includes(secondTab.label));
});

test("tabs use distinct credentials, versions, and unicast events at 1 and 16 unrelated tabs", { timeout: 5000 }, async t => {
  let ownChecks = 0;
  let otherChecks = 0;
  let observed = 0;
  const server = new ResultServer(undefined, { onSelection: () => { observed++; } });
  t.after(() => server.close());
  const link = await publish(server, body, () => { ownChecks++; return true; });
  const other = await publish(server, body, () => { otherChecks++; return true; });
  const { instance: tab } = await open(link);
  const active = connect(t, link, tab);
  await active.ready;
  const unrelated: ReturnType<typeof connect>[] = [];
  for (let size = 1; size <= 16; size++) {
    const { instance } = await open(size === 1 ? link : other);
    assert.ok(instance.token !== tab.token && instance.label !== tab.label);
    const connection = connect(t, link, instance);
    await connection.ready;
    unrelated.push(connection);
    if (size !== 1 && size !== 16) continue;
    const previous = active.events.at(-1)!;
    const update = once(active.socket, "message");
    ownChecks = otherChecks = observed = 0;
    assert.equal((await tabRequest(link, tab, "POST", change(previous, size === 1 ? [] : [0]))).status, 200);
    await update;
    // An acknowledged duplicate is a no-op and provides an ordered round trip before counting.
    const current = active.events.at(-1)!;
    assert.equal(current.selectionVersion, previous.selectionVersion + 1);
    assert.equal((await tabRequest(link, tab, "POST", change(current, size === 1 ? [] : [0]))).status, 204);
    assert.equal(observed, 1);
    assert.deepEqual([ownChecks, otherChecks], [4, 0]);
    assert.equal(unrelated.reduce((events, client) => events + client.events.length - 1, 0), 0);
    console.log(`${size} unrelated tabs: 1 target event, 0 unrelated events, 2 target and 0 unrelated authority checks per edit`);
    assert.equal((await tabRequest(link, tab, "POST", change(previous, null))).status, 409);
    assert.equal((await tabRequest(link, tab, "POST", change(current, [1]))).status, 400);
    assert.equal((await tabRequest(link, instance, "POST", change(current, []), tab.token)).status, 404);
    assert.equal((await tabRequest(link, tab, "POST", change(current, []), link.split(".").at(-1))).status, 404);
    assert.deepEqual(server.currentTarget(current)?.rows, size === 1 ? [] : [0]);
  }
  const failed = connect(t, link, tab, tab.token, "http://outside.invalid");
  await assert.rejects(failed.ready);
  const duplicate = connect(t, link, tab);
  await assert.rejects(duplicate.ready);
  const closed = [once(active.socket, "close"), once(unrelated[0].socket, "close")];
  server.revoke(tab.resultId);
  assert.deepEqual((await Promise.all(closed)).map(([code]) => code), [4001, 4001]);
  assert.ok(unrelated.slice(1).every(client => client.socket.readyState === WebSocket.OPEN && client.events.length === 1));
  assert.equal((await tabRequest(link, tab, "DELETE")).status, 404);
  assert.equal((await resultRequest(other)).status, 201);
});

test("late connection versions fail, leases release only the disconnected tab, and results expire from publication", { timeout: 5000 }, async t => {
  let now = 100;
  const labels = new Set<string>();
  const server = new ResultServer(() => now, { leaseMs: 150, onTab: (label, open) => open ? labels.add(label) : labels.delete(label) });
  t.after(() => server.close());
  const link = await publish(server, body, () => true);
  now += 500;
  const other = await publish(server, body, () => true);
  const { instance: tab, expiresIn } = await open(link);
  assert.equal(expiresIn, RESULT_TTL_MS - 500);
  const before = connect(t, link, tab);
  await before.ready;
  assert.equal((await tabRequest(link, tab, "POST", change(before.events[0], []))).status, 200);
  const old = before.events.at(-1)!;
  const gone = once(before.socket, "close");
  before.socket.terminate();
  await gone;
  await delay(15);
  const after = connect(t, link, tab);
  await after.ready;
  assert.equal(after.events[0].selectionVersion, old.selectionVersion);
  assert.equal(after.events[0].connectionVersion, old.connectionVersion + 1);
  assert.equal(server.currentTarget(old), undefined);
  assert.equal((await tabRequest(link, tab, "POST", change(old, null))).status, 409);
  assert.deepEqual(server.currentTarget(after.events[0])?.rows, []);
  const duplicate = await open(link);
  assert.equal(duplicate.instance.selectionVersion, 0);
  assert.equal(duplicate.expiresIn, expiresIn);
  after.socket.terminate();
  await delay(200);
  assert.equal(labels.size, 0, "disconnected and unopened tabs were leased out");
  assert.equal((await tabRequest(link, tab, "DELETE")).status, 404);
  assert.equal((await resultRequest(link)).status, 201);
  now = 100 + RESULT_TTL_MS;
  assert.equal((await resultRequest(link)).status, 404);
  assert.equal((await resultRequest(other)).status, 201);
  server.revoke(new URL(other).hash.slice(1).split(".")[0]);
  await assert.rejects(resultRequest(other), { code: "ECONNREFUSED" });
});

test("failed publications leave healthy links and a new session rejects old result and tab credentials", async t => {
  const first = new ResultServer();
  const second = new ResultServer();
  t.after(() => { first.close(); second.close(); });
  const old = await publish(first, body, () => true);
  const { instance } = await open(old);
  for (let i = 1; i < 16; i++) await publish(first, body, () => true);
  await assert.rejects(first.publish(body, () => true), /limit/);
  assert.equal((await resultRequest(old)).status, 201);
  const next = await publish(second, body, () => true);
  const replay = new URL(old);
  replay.host = new URL(next).host;
  assert.equal((await resultRequest(replay.href)).status, 404);
  assert.equal((await tabRequest(next, instance, "DELETE")).status, 404);
});

test("capacity reserves generated tab and replacement Workers without evicting open tabs", async t => {
  let now = 0;
  const server = new ResultServer(() => now);
  t.after(() => server.close());
  const jsx = { code: "fixture", reset: true };
  const generated = async () => {
    const { reference } = await server.publish(body, () => true, undefined, undefined, undefined, jsx);
    return server.terminalTarget(reference, new URL(reference).hash.slice(1))!;
  };
  const original = await generated();
  const { instance: old } = await open(original);
  now++;
  const link = await generated();
  const fixed = await publish(server, body, () => true);
  const active = await open(link);
  const fixedTab = await open(fixed);
  const fixedSocket = connect(t, fixed, fixedTab.instance);
  const activeSocket = connect(t, link, active.instance);
  await Promise.all([fixedSocket.ready, activeSocket.ready]);
  await Promise.all(Array.from({ length: 14 }, () => open(link)));
  const full = async (limit: string, url = link) => {
    const response = await resultRequest(url);
    assert.equal(response.status, 429);
    assert.deepEqual(JSON.parse(response.body), { limit });
  };
  const stage = async (tab: Instance, connection: ReturnType<typeof connect>, url: string, ready: boolean,
    whileStaged: () => Promise<void>) => {
    const nextFrame = once(connection.socket, "message");
    const outcome = server.prepareReplacement(server.targetForLabel(tab.label)!.target, { title: "Next", jsx });
    const [frame] = await nextFrame;
    const { kind, updateId } = JSON.parse(frame.toString());
    assert.equal(kind, "prepare-ui");
    await whileStaged();
    assert.equal((await resultRequest(url, {
      route: `/result/${tab.resultId}/instances/${tab.instanceId}/replacement`, headers: { Authorization: `Bearer ${tab.token}` },
      body: JSON.stringify({ updateId, ready }),
    })).status, 204);
    assert.equal(await outcome, ready);
  };
  await stage(fixedTab.instance, fixedSocket, fixed, false, () => full("workers"));
  const seventeenth = await open(link);
  await connect(t, link, seventeenth.instance).ready;
  await full("workers");
  assert.equal(await server.prepareReplacement(fixedSocket.events[0], { title: "Next", jsx }), "capacity");
  await stage(active.instance, activeSocket, link, true, () => full("workers"));
  assert.equal(server.publicSummary(server.targetForLabel(active.instance.label)!.target)?.title, "Next");

  // Expiring just one publication returns its Worker reservation without closing newer tabs.
  now = RESULT_TTL_MS;
  assert.equal((await resultRequest(original)).status, 404);
  assert.equal((await tabRequest(original, old, "DELETE")).status, 404);
  await stage(fixedTab.instance, fixedSocket, fixed, true, () => full("workers"));
  await full("workers");
  assert.equal((await tabRequest(link, seventeenth.instance, "DELETE")).status, 204);
  const recovered = await open(link);

  const fallback = await server.publish(body, () => true, undefined, undefined, undefined, { failure: "invalid" });
  const fallbackLink = server.terminalTarget(fallback.reference, new URL(fallback.reference).hash.slice(1))!;
  await open(fallbackLink);
  await Promise.all(Array.from({ length: 14 }, () => open(fixed)));
  await full("tabs", fixed);
  assert.equal((await tabRequest(link, recovered.instance, "DELETE")).status, 204);
  await open(link);
  assert.ok(server.targetForLabel(active.instance.label));
  assert.ok(server.targetForLabel(fixedTab.instance.label));
});

test("generated Data bindings count toward payload and session memory limits", async t => {
  const server = new ResultServer();
  t.after(() => server.close());
  const jsx = { code: "fixture", reset: false };
  const publishBound = (scope: string) => server.publish(body, () => true, undefined, undefined, undefined, jsx, {
    descriptor: { action: "refresh", scope },
    async read() {},
  });
  await assert.rejects(publishBound("\u754c".repeat(3000)), /payload is too large/);
  const { reference } = await publishBound("Public fixture");
  const link = server.terminalTarget(reference, new URL(reference).hash.slice(1))!;
  const first = await resultRequest(link);
  assert.equal(first.status, 201);
  assert.deepEqual(JSON.parse(first.body).binding, { action: "refresh", scope: "Public fixture" });
  let next = await resultRequest(link);
  for (let count = 2; count < 18 && next.status === 201; count++) next = await resultRequest(link);
  assert.deepEqual(next, { status: 429, body: '{"limit":"memory"}' });
  assert.equal((await tabRequest(link, JSON.parse(first.body).instance, "DELETE")).status, 204);
  assert.equal((await resultRequest(link)).status, 201);
});

test("the shared memory budget refuses mixed allocations before the count ceilings and recovers", { timeout: 5000 }, async t => {
  let clock = 0;
  const server = new ResultServer(() => clock);
  t.after(() => server.close());
  const table = { columns: Array.from({ length: 12 }, (_, i) => `Field ${i + 1}`),
    rows: Array.from({ length: 1800 }, (_, row) => Array.from({ length: 12 }, (_, col) => `Reading ${row}-${col}`)) };
  const denseBody = publicTable({ title: "Dense", publicTable: table });
  const dense = await publish(server, denseBody, () => true);
  clock++;
  const jsx = { code: "fixture", reset: false, actions: ["select"] as const };
  const compiled = { ...jsx, actions: [...jsx.actions] };
  const { reference } = await server.publish(body, () => true, undefined, undefined, undefined, compiled);
  const generated = server.terminalTarget(reference, new URL(reference).hash.slice(1))!;
  const active = await open(generated);
  const socket = connect(t, generated, active.instance);
  await socket.ready;
  await Promise.all(Array.from({ length: 16 }, () => open(generated)));
  const fixed = await Promise.all(Array.from({ length: 4 }, () => open(dense)));
  assert.deepEqual(await resultRequest(dense), { status: 429, body: '{"limit":"memory"}' });
  const replacement = { title: "New view", jsx: compiled };
  assert.equal(await server.prepareReplacement(socket.events[0], replacement), "memory");
  assert.equal((await tabRequest(generated, active.instance, "POST", change(socket.events[0], [0]))).status, 200);

  const target = server.targetForLabel(active.instance.label)!.target;
  const largePayload = publicTable({ title: "Larger payload", publicTable: { columns: ["Reading"],
    rows: Array.from({ length: 1000 }, () => ["x".repeat(500)]) } });
  let published = 2;
  await assert.rejects(async () => {
    for (; published < 12; published++) await publish(server, largePayload, () => true);
  }, /session memory budget/);
  assert.ok(published > 2 && published < 12);
  assert.equal((await tabRequest(dense, fixed[0].instance, "DELETE")).status, 204);

  const stage = async (ready: boolean) => {
    const frame = once(socket.socket, "message");
    const outcome = server.prepareReplacement(target, replacement);
    const [message] = await frame;
    const { kind, updateId } = JSON.parse(message.toString());
    assert.equal(kind, "prepare-ui");
    assert.deepEqual(await resultRequest(dense), { status: 429, body: '{"limit":"memory"}' });
    assert.equal((await resultRequest(generated, {
      route: `/result/${target.resultId}/instances/${target.instanceId}/replacement`,
      headers: { Authorization: `Bearer ${active.instance.token}` }, body: JSON.stringify({ updateId, ready }),
    })).status, 204);
    assert.equal(await outcome, ready);
  };
  await stage(false);
  assert.ok(server.currentTarget(target));
  const reopened = await open(dense);
  assert.equal((await tabRequest(dense, reopened.instance, "DELETE")).status, 204);
  await stage(true);
  const current = server.targetForLabel(active.instance.label)!.target;
  assert.equal(server.publicSummary(current)?.title, "New view");
  clock = RESULT_TTL_MS;
  assert.equal((await resultRequest(dense)).status, 404);
  await publish(server, largePayload, () => true);
  assert.ok(server.currentTarget(current));
});

test("the renderer and its diagnostics see a reference while the terminal writer receives a clickable credential", async t => {
  const server = new ResultServer();
  t.after(() => server.close());
  const { reference } = await server.publish(body, () => true);
  assert.match(reference, /#[a-f0-9-]{36}$/);
  const differentOrigin = new URL(reference);
  differentOrigin.port = differentOrigin.port === "8000" ? "8001" : "8000";
  const id = differentOrigin.hash.slice(1);
  assert.equal(server.terminalTarget(differentOrigin.href, id), undefined);
  assert.equal(server.terminalTarget(reference.replace("/#", "/result#"), id), undefined);
  const writes: string[] = [];
  const terminal = { write(data: string) { writes.push(data); } };
  type UI = Parameters<typeof installResultLinks>[0];
  const activated: string[] = [];
  const originalOpen = (url: string) => { activated.push(url); };
  const renderer = { terminal, openUrl: originalOpen, children: [] };
  let active = renderer;
  const tui = new Proxy({} as typeof renderer, {
    get: (_target, name, _receiver) => Reflect.get(active, name),
    set: (_target, name, value) => Reflect.set(active, name, value),
  });
  let widget: { render(): string[]; dispose(): void } | undefined;
  const ui = { setWidget(_key: string, create?: (context: typeof tui) => typeof widget) {
    widget?.dispose();
    widget = create?.(tui);
  } } as UI;
  const original = terminal.write;
  const stop = installResultLinks(ui, (url, id) => server.terminalTarget(url, id));
  t.after(stop);
  const rendered = `\x1b]8;;${reference}\x1b\\Open local result\x1b]8;;\x1b\\`;
  terminal.write(rendered);
  assert.match(writes[0], /#[a-f0-9-]{36}\.[A-Za-z0-9_-]{43}/);
  assert.doesNotMatch(rendered, /#[a-f0-9-]{36}\.[A-Za-z0-9_-]{43}/);
  const unissued = rendered.replace(reference, differentOrigin.href);
  terminal.write(unissued);
  assert.equal(writes[1] === unissued, true, "The terminal writer must pass an unissued destination through unchanged");
  renderer.openUrl(reference);
  assert.equal(activated.at(-1) === server.terminalTarget(reference, new URL(reference).hash.slice(1)), true);
  renderer.openUrl(differentOrigin.href);
  assert.equal(activated.at(-1) === differentOrigin.href, true);
  const logging = process.env.PI_TUI_WRITE_LOG;
  try {
    process.env.PI_TUI_WRITE_LOG = "1";
    terminal.write(rendered);
    renderer.openUrl(reference);
    assert.equal(writes.at(-1) === rendered, true);
    assert.equal(activated.at(-1) === reference, true);
  } finally {
    if (logging === undefined) delete process.env.PI_TUI_WRITE_LOG;
    else process.env.PI_TUI_WRITE_LOG = logging;
  }

  active = { terminal, openUrl: originalOpen, children: [] };
  widget?.render();
  active.openUrl(reference);
  assert.equal(activated.at(-1) === server.terminalTarget(reference, new URL(reference).hash.slice(1)), true);
  renderer.openUrl(reference);
  assert.equal(activated.at(-1) === reference, true, "Retired renderer must pass only the uncredentialed reference");
  server.revoke(new URL(reference).hash.slice(1));
  active.openUrl(reference);
  assert.equal(activated.at(-1) === reference, true, "Revoked link must not receive a credential");
  stop();
  assert.equal(terminal.write, original);
  assert.equal(active.openUrl, originalOpen);
});

test("disposing result links preserves a later opener and deactivates the retained wrapper", async t => {
  const server = new ResultServer();
  t.after(() => server.close());
  const { reference } = await server.publish(body, () => true);
  const opened: string[] = [];
  const renderer = { terminal: { write() {} }, children: [], openUrl: (url: string) => { opened.push(url); } };
  // Pi's stable TUI proxy creates a forwarding function for every read of a renderer method.
  const tui = new Proxy(renderer, {
    get(target, name) {
      const value = Reflect.get(target, name);
      return typeof value === "function" ? (...args: unknown[]) => Reflect.apply(value, target, args) : value;
    },
  });
  let widget: { dispose(): void } | undefined;
  const ui = { setWidget(_key: string, create?: (context: typeof tui) => typeof widget) {
    widget?.dispose();
    widget = create?.(tui);
  } } as Parameters<typeof installResultLinks>[0];
  const stop = installResultLinks(ui, (url, id) => server.terminalTarget(url, id));
  const retained = renderer.openUrl;
  renderer.openUrl(reference);
  assert.equal(opened.at(-1) !== reference, true, "active wrapper must resolve the issued reference");
  const later = (url: string) => { opened.push(url); };
  renderer.openUrl = later;
  stop();
  assert.equal(renderer.openUrl, later);
  retained.call(renderer, reference);
  assert.equal(opened.at(-1) === reference, true, "retained wrapper must not resolve after disposal");
});
