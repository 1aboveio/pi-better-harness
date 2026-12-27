import assert from "node:assert/strict";
import { once } from "node:events";
import { request } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { WebSocket } from "ws";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { requestsResultPage } from "../src/command.ts";
import { installResultFollowup } from "../src/result-followup.ts";
import { installResultLinks } from "../src/result-link.ts";
import { RESULT_TTL_MS, ResultServer, type ResultTarget } from "../src/result-server.ts";
import { publicTable } from "../src/view.ts";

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

test("result publication requires an explicit request in the current prompt", () => {
  for (const text of ["/ui-gen readings", "/skill:ui-gen readings", "Please show this in a filterable browser table.",
    "Which is highest? Show a local result page.", "请把这些数据做成交互式表格。"])
    assert.equal(requestsResultPage(text), true, text);
  for (const text of ["Which station is highest?", "How would a filterable browser table work?", "Do not open a browser page.",
    "Explain what `/ui-gen` means.", "Show me how to build an interactive table.", "Show a code sample for a web server."])
    assert.equal(requestsResultPage(text), false, text);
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
  }
});

test("one commit reaches only its owning TUI with 1 or 16 unrelated sessions", { timeout: 5000 }, async t => {
  function session() {
    const counts = { callbacks: 0, status: 0, draftReads: 0, authority: 0, historyScans: 0, tools: 0 };
    const handlers = new Map<string, Function>();
    const pi = {
      on(name: string, handler: Function) { handlers.set(name, handler); },
      registerCommand() {},
      getAllTools() { counts.tools++; throw new Error("unexpected tool lookup"); },
    };
    const emit = (name: string, event = {}, context = ctx) => handlers.get(name)!(event, context);
    const ctx = { mode: "tui", hasUI: true, isIdle: () => true,
      ui: { setStatus() { counts.status++; }, getEditorText() { counts.draftReads++; return ""; } },
      sessionManager: { getBranch() { counts.historyScans++; throw new Error("unexpected history scan"); } },
    };
    let allowed = true;
    const followup = installResultFollowup(pi as unknown as ExtensionAPI, () => server);
    const server = new ResultServer(undefined, {
      onSelection(selection) { counts.callbacks++; followup.selected(selection); },
      onDisconnect: followup.disconnected,
      onTab(label, open) { if (!open) followup.disconnected(label); },
    });
    t.after(() => server.close());
    emit("session_start");
    return { counts, emit, server, allow: (value: boolean) => { allowed = value; }, available: () => { counts.authority++; return allowed; } };
  }

  const own = session();
  const link = await publish(own.server, body, own.available);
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
    const changed = await tabRequest(link, instance, "POST", change(target, size === 1 ? [] : null));
    assert.equal(changed.status, 200);
    const stale = target;
    target = JSON.parse(changed.body);
    const increments = Object.fromEntries(Object.entries(own.counts).map(([key, value]) => [key, value - before[key as keyof typeof before]]));
    assert.deepEqual(increments, { callbacks: 1, status: 1, draftReads: 1, authority: 2, historyScans: 0, tools: 0 });
    assert.deepEqual(others.map(session => session.counts), unrelated);
    t.diagnostic(`${size} unrelated sessions: ${JSON.stringify(increments)} in the owner, all increments zero elsewhere`);
    assert.equal(await tabRequest(link, instance, "POST", change(stale, [0])).then(reply => reply.status), 409);
    assert.equal(own.counts.callbacks, before.callbacks + 1);
  }

  const prompt = "What is in this selection?";
  assert.equal(own.emit("input", { text: prompt, source: "interactive" }), undefined);
  own.emit("before_agent_start", { prompt });
  const messages = [{ role: "user", content: prompt, timestamp: 1 }];
  const first = own.emit("context", { messages });
  assert.match(first.messages[0].content[1].text, /"sample":\[\["North","12"\]\]/);
  assert.equal((await tabRequest(link, instance, "POST", change(target, []))).status, 200);
  assert.deepEqual(own.emit("context", { messages }), first, "a later commit replaced the submitted selection");
  assert.equal(own.emit("context", { messages: [...messages, { ...messages[0], timestamp: 2 }] }), undefined);
  own.allow(false);
  assert.match(own.emit("context", { messages }).messages[0].content[1].text, /no longer available/);
  assert.equal(own.server.targetForLabel(instance.label), undefined);
  assert.equal(messages[0].content, prompt, "provider context mutated the saved user message");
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

test("the renderer and its diagnostics see a reference while the terminal writer receives a clickable credential", async t => {
  const server = new ResultServer();
  t.after(() => server.close());
  const { reference } = await server.publish(body, () => true);
  assert.match(reference, /#[a-f0-9-]{36}$/);
  const writes: string[] = [];
  const terminal = { write(data: string) { writes.push(data); } };
  type UI = Parameters<typeof installResultLinks>[0];
  let widget: { dispose(): void } | undefined;
  const ui = { setWidget(_key: string, create?: (tui: { terminal: typeof terminal }) => typeof widget) {
    widget?.dispose();
    widget = create?.({ terminal });
  } } as UI;
  const original = terminal.write;
  const stop = installResultLinks(ui, (url, id) => server.terminalTarget(url, id));
  t.after(stop);
  const rendered = `\x1b]8;;${reference}\x1b\\Open local result\x1b]8;;\x1b\\`;
  terminal.write(rendered);
  assert.match(writes[0], /#[a-f0-9-]{36}\.[A-Za-z0-9_-]{43}/);
  assert.doesNotMatch(rendered, /#[a-f0-9-]{36}\.[A-Za-z0-9_-]{43}/);
  stop();
  assert.equal(terminal.write, original);
});
