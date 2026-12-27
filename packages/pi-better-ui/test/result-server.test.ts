import assert from "node:assert/strict";
import { request } from "node:http";
import { test } from "node:test";
import { requestsResultPage } from "../src/command.ts";
import { installResultLinks } from "../src/result-link.ts";
import { RESULT_TTL_MS, ResultServer } from "../src/result-server.ts";
import { publicTable } from "../src/view.ts";

const body = publicTable({ title: "Readings", publicTable: { columns: ["Station", "Count"], rows: [["North", 12]] } });

async function publish(server: ResultServer, body: string, available: () => boolean) {
  const reference = await server.publish(body, available);
  const target = server.terminalTarget(reference, new URL(reference).hash.slice(1));
  assert.ok(target);
  return target;
}

function resultRequest(link: string, options: { method?: string; headers?: Record<string, string> } = {}) {
  const url = new URL(link);
  const [id, token] = url.hash.slice(1).split(".");
  return new Promise<{ status: number | undefined; body: string }>((resolve, reject) => {
    const req = request(new URL(`/result/${id}`, url.origin), {
      ...options, headers: { Authorization: `Bearer ${token}`, ...options.headers }, agent: false,
    }, res => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", chunk => { body += chunk; });
      res.on("error", reject);
      res.on("end", () => resolve({ status: res.statusCode, body }));
    });
    req.on("error", reject);
    req.end();
  });
}

test("result publication requires an explicit request in the current prompt", () => {
  for (const text of ["/ui-gen readings", "/skill:ui-gen readings", "Please show this in a filterable browser table.",
    "Which is highest? Show a local result page.", "Please display these public readings in an interactive table.",
    "Could you give me an interactive view of the readings?", "Please open an interactive result page.",
    "Show the readings with an interactive table.", "请把这些数据做成一个交互式表格。", "请用可筛选的表格展示读数。"])
    assert.equal(requestsResultPage(text), true, text);
  for (const text of ["Which station is highest?", "How would a filterable browser table work?", "Do not open a browser page.",
    "Explain what `/ui-gen` means.", "Show me how to build an interactive table.", "Show a code sample for a web server.",
    "Give me a text explanation of a browser page.", "Show me a screenshot of a local result page.", "请给我浏览器页面的文字说明。"])
    assert.equal(requestsResultPage(text), false, text);
});

for (const [label, text] of [
  ["text explanation about an existing table", "Give me a text explanation of the sorting behavior in this interactive table."],
  ["controls in an existing table", "Show me where the sorting controls are in this interactive table."],
  ["instructions about a table", "Give me instructions for filtering in an interactive table."],
  ["a reference to an existing page", "Open this interactive table."],
  ["quoted request", 'Translate this: "These are public readings. Show these readings in an interactive table."'],
  ["quoted request with escaped quotes", String.raw`Translate this: "Example: \"These are public readings. Show these readings in an interactive table.\""`],
  ["quoted Markdown example", "> These are public readings. Show these readings in an interactive table."],
  ["inline code example", "Explain `With these readings, try this. Show these readings in an interactive table.`"],
  ["fenced example", "Explain this example:\n```text\nShow these readings in an interactive table.\n```"],
  ["Chinese instructions about an existing table", "请用交互式表格里的排序说明回答。"],
  ["quoted Chinese transformation", "请把示例里的“做成交互式表格”翻译成英文。"],
]) {
  test(`result publication declines ${label}`, () => {
    assert.equal(requestsResultPage(text), false, text);
  });
}

test("result publication accepts direct requests to render output", () => {
  assert.equal(requestsResultPage("Show these public sample readings in a filterable browser table: North 12, South 19, West 15. Which is highest?"), true);
  assert.equal(requestsResultPage("Please create an interactive table of quarterly sales by region."), true);
  assert.equal(requestsResultPage("请生成一个交互式表格来展示这些读数。"), true);
  assert.equal(requestsResultPage("请用可筛选的表格展示读数。"), true);
  assert.equal(requestsResultPage('The label says "plain text only". Show these readings in an interactive table.'), true);
});

for (const [label, text] of [
  ["English negated format", "Show these readings in plain text, not in an interactive table."],
  ["English replacement format", "Show these readings in plain text instead of in an interactive table."],
  ["English later opt-out", "Show these readings in an interactive table. Actually, don't make a browser page."],
  ["English text only", "Show these readings in an interactive table. Plain text only, please."],
  ["English request without a page", "Show these readings in an interactive table. Please display them without a browser page."],
  ["Chinese negated format", "请把读数用纯文本展示，不要做成交互式表格。"],
  ["Chinese later opt-out", "请用交互式表格展示读数。改用纯文本，不要生成交互式表格。"],
  ["Chinese text only", "请用交互式表格展示读数。仅用纯文本。"],
]) {
  test(`result publication respects ${label}`, () => {
    assert.equal(requestsResultPage(text), false, text);
  });
}

test("result publication preserves a requested page when the user declines text", () => {
  assert.equal(requestsResultPage("Show these readings in an interactive table, not in plain text."), true);
  assert.equal(requestsResultPage("Show these readings in an interactive table. Without an interactive table, I can't compare them."), true);
  assert.equal(requestsResultPage("不要只给纯文本；请用交互式表格展示读数。"), true);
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
  const another = await publish(server, "{}", () => true);
  assert.equal(new URL(another).origin, origin);
  const check = async (status: number, options?: Parameters<typeof resultRequest>[1]) => {
    assert.deepEqual(await resultRequest(link, options), { status, body: status === 200 ? body : "" });
  };
  await check(403, { headers: { Host: "outside.invalid" } });
  await check(403, { headers: { Origin: "http://outside.invalid" } });
  await check(403, { headers: { "Sec-Fetch-Site": "cross-site" } });
  await check(405, { method: "POST" });
  await check(404, { headers: { Authorization: "" } });
  await check(404, { headers: { Authorization: `Bearer ${another.split(".").at(-1)}` } });
  now += RESULT_TTL_MS - 1;
  await check(200, { headers: { Origin: origin } });
  now++;
  await check(404);
  assert.equal(RESULT_TTL_MS, 15 * 60 * 1000);

  now = 200;
  const revoked = await publish(server, body, () => allowed);
  allowed = false;
  assert.deepEqual(await resultRequest(revoked), { status: 404, body: "" });
  allowed = true;
  assert.equal((await resultRequest(revoked)).status, 404);
  assert.equal((await resultRequest(another)).status, 200);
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
    assert.equal((await resultRequest(link)).body, body);
    assert.deepEqual(counts, [1, 0], `${size} unrelated sessions`);
  }
});

test("the renderer and its diagnostics see a reference while the terminal writer receives a clickable credential", async t => {
  const server = new ResultServer();
  t.after(() => server.close());
  const reference = await server.publish(body, () => true);
  assert.match(reference, /#[a-f0-9-]{36}$/);
  const differentOrigin = new URL(reference);
  differentOrigin.port = differentOrigin.port === "8000" ? "8001" : "8000";
  const id = differentOrigin.hash.slice(1);
  assert.equal(server.terminalTarget(differentOrigin.href, id), undefined);
  assert.equal(server.terminalTarget(reference.replace("/#", "/result#"), id), undefined);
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
  const unissued = rendered.replace(reference, differentOrigin.href);
  terminal.write(unissued);
  assert.equal(writes[1] === unissued, true, "The terminal writer must pass an unissued destination through unchanged");
  stop();
  assert.equal(terminal.write, original);
});
