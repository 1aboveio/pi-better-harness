import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { WebSocketServer } from "ws";
import { startPromptWeb } from "../lib/prompt-web.mjs";

async function consoleServer(t) {
  const dir = mkdtempSync(join(tmpdir(), "pbh-supervisor-console-"));
  const previous = process.env.PI_HARNESS_WEB_UI;
  process.env.PI_HARNESS_WEB_UI = "1";
  t.after(() => {
    if (previous === undefined) delete process.env.PI_HARNESS_WEB_UI;
    else process.env.PI_HARNESS_WEB_UI = previous;
    rmSync(dir, {force:true, recursive:true});
  });
  const web = await startPromptWeb(dir);
  t.after(() => web.close());
  return web;
}

test("Supervisor route and module are served by the local console", async t => {
  const web = await consoleServer(t);
  const origin = new URL(web.url).origin;
  for (const [path, type] of [["/supervisor?review=example", "text/html"], ["/supervisor-ui.mjs", "text/javascript"]]) {
    const response = await fetch(origin + path);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), type + "; charset=utf-8");
    assert.match(response.headers.get("content-security-policy"), /script-src 'self'/);
    await response.arrayBuffer();
  }
  assert.equal((await fetch(origin + "/api", {method:"POST", body:JSON.stringify({action:"supervisor_reviews", op:"list"})})).status, 403);
});

test("Supervisor reviews use authenticated requests and explicit decisions in the browser", {skip:process.env.PI_CONSOLE_BROWSER_ACCEPTANCE !== "1", timeout:90000}, async t => {
  const web = await consoleServer(t);
  const triggeredAt = "2026-12-04T10:32:01.000Z";
  const event = {branchAnchor:"branch-entry-7", eventId:"queue-event-2", at:triggeredAt};
  const draft = "Compare the failed jobs before requeueing.\nPost the matching evidence on the PR.";
  const rows = new Map(["original", "edit", "dismiss", "older"].map((id, i) => [id, {
    id, revision:i + 2, evidenceRevision:"snapshot-" + i, workspace:"/work/checkout", repo:"fixtures/project",
    sessionId:i < 3 ? "owner" : "neighbor", triggeredAt, reason:"Review " + id,
    decision:i < 3 ? "pending" : "confirmed", delivery:i < 3 ? null : "stale", readAt:null,
    draft, approvedText:null, timing:null, advice:null,
    evidence:{reference:"https://example.com/queue", note:"<script>fixture</script>"},
    expected:"A matching failed job and tested candidate", receipt:null, attempts:[]
  }]));
  const requests = [], deliveries = [];
  let conflict = true;
  function dispatch(body) {
    if (body.action === "console_status") return {status:"Running", sessions:[
      {sessionId:"owner", name:"Owning session", cwd:"/work/checkout", status:"Running"},
      {sessionId:"neighbor", name:"Other session", cwd:"/work/checkout", status:"Idle"}
    ]};
    if (body.action === "console_frame") return {
      sessionId:body.sessionId, name:body.sessionId, screen:"Fixture console", leaf:"branch-entry-7", updatedAt:triggeredAt,
      ...(body.sessionId === "owner" ? {supervisorEvent:event} : {})
    };
    assert.equal(body.action, "supervisor_reviews");
    requests.push(body);
    if (body.op === "pending") return { pendingCount:[...rows.values()].filter(row => row.decision === "pending").length };
    if (body.op === "event") return body.sessionId === "owner" ? {sessionId:"owner", ...event} : null;
    if (body.op === "list") {
      const reviews = [...rows.values()].filter(row => body.cursor ? row.id === "older" : row.id !== "older")
        .map(({id,revision,evidenceRevision,workspace,repo,sessionId,triggeredAt,reason,decision,delivery,readAt}) =>
          ({id,revision,evidenceRevision,workspace,repo,sessionId,triggeredAt,reason,decision,delivery,readAt}));
      return {reviews, pendingCount:[...rows.values()].filter(row => row.decision === "pending").length, nextCursor:body.cursor ? undefined : "older-page"};
    }
    if (body.op === "missed") {
      assert.deepEqual(body, {action:"supervisor_reviews", op:"missed", sessionId:"owner", ...event});
      return;
    }
    const row = rows.get(body.id);
    assert.ok(row, "request refers to a known review");
    if (body.op === "open") { row.readAt ??= triggeredAt; return row; }
    if (body.op === "confirm" && row.id === "edit" && conflict) {
      conflict = false;
      row.revision++;
      row.evidenceRevision = "snapshot-current";
      throw Error("Review evidence changed.");
    }
    assert.equal(body.expectedRevision, row.revision);
    row.revision++;
    if (body.op === "rate") {
      for (const field of ["timing", "advice"]) if (Object.hasOwn(body, field)) row[field] = body[field];
    } else if (body.op === "confirm") {
      assert.equal(body.evidenceRevision, row.evidenceRevision);
      assert.equal(row.decision, "pending");
      row.decision = "confirmed";
      row.delivery = "pending";
      row.approvedText = body.editedText ?? row.draft;
      deliveries.push([row.sessionId, row.approvedText]);
    } else {
      assert.equal(body.op, "dismiss");
      row.decision = "dismissed";
    }
  }

  let origin;
  const token = "supervisor-browser-fixture";
  const proxy = createServer(async (req, res) => {
    if (req.url === "/api" && req.method === "POST") {
      try {
        assert.equal(req.headers.authorization, "Bearer " + token);
        assert.equal(req.headers.origin, origin);
        assert.equal(req.headers["content-type"], "application/json");
        const body = await Array.fromAsync(req);
        const result = dispatch(JSON.parse(Buffer.concat(body))) ?? null;
        res.writeHead(200, {"content-type":"application/json"}).end(JSON.stringify({result}));
      } catch (error) {
        res.writeHead(400, {"content-type":"application/json"}).end(JSON.stringify({error:error.message}));
      }
    } else {
      const response = await fetch(new URL(req.url, web.url));
      res.writeHead(response.status, Object.fromEntries(response.headers)).end(Buffer.from(await response.arrayBuffer()));
    }
  });
  const ws = new WebSocketServer({server:proxy, path:"/local-viewer"});
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  origin = "http://127.0.0.1:" + proxy.address().port;
  t.after(() => { for (const client of ws.clients) client.terminate(); ws.close(); proxy.closeAllConnections(); proxy.close(); });
  const browserDir = mkdtempSync(join(tmpdir(), "pbh-supervisor-browser-"));
  const browserConfig = join(browserDir, "browser.json");
  writeFileSync(browserConfig, "{}");
  const browser = async (...args) => (await promisify(execFile)("agent-browser", ["--config", browserConfig, "--session", "supervisor-" + process.pid, ...args], {timeout:20000})).stdout.trim();
  t.after(async () => {
    try { await browser("close"); }
    finally { rmSync(browserDir, {force:true, recursive:true}); }
  });
  const click = async label => {
    await browser("wait", "--fn", `[...document.querySelectorAll('button')].some(button => button.textContent === ${JSON.stringify(label)} && !button.matches(':disabled') && button.getClientRects().length)`);
    await browser("find", "role", "button", "click", "--name", label, "--exact");
  };
  const wait = text => browser("wait", "--text", text);
  const open = path => browser("open", origin + path);
  const operations = () => requests.filter(body => !["list", "open", "pending", "event"].includes(body.op));
  const badge = '.rail a[href="/supervisor"] .supervisor-count';
  const confirm = '.supervisor-confirmation button.primary';
  const captures = process.env.PI_SUPERVISOR_SCREENSHOTS;

  await open("/supervisor#" + token);
  await wait("Review original");
  assert.equal(await browser("get", "text", badge), "3");
  assert.equal(await browser("eval", `document.querySelector('${badge}').parentNode.previousElementSibling.pathname`), '"/sessions"');
  assert.deepEqual(operations(), []);
  assert.equal(requests.filter(body => body.op === "open").length, 0);
  if (captures) await browser("screenshot", join(captures, "1046-supervisor-list.png"));

  await browser("click", 'a[href="/supervisor?review=original"]');
  await wait("Original draft");
  assert.equal(rows.get("original").readAt, triggeredAt);
  await browser("click", ".supervisor-record summary");
  assert.equal(await browser("get", "count", 'a[href="https://example.com/queue"]'), "1");
  await wait("<script>fixture</script>");
  if (captures) {
    await browser("eval", "scrollTo(0,0)");
    await browser("screenshot", join(captures, "1046-supervisor-detail.png"), "--full");
  }
  await browser("select", ".supervisor-ratings label:first-of-type select", "right_time");
  await click("Save feedback");
  await wait("Feedback saved.");
  const advice = ".supervisor-ratings label:nth-of-type(2) select";
  await browser("select", advice, "use_as_written");
  await click("Save feedback");
  await wait("Feedback saved.");
  await browser("select", advice, "Unrated");
  await click("Save feedback");
  await wait("Feedback saved.");
  assert.deepEqual(operations().map(({op,expectedRevision,timing,advice}) => ({op,expectedRevision,timing,advice})), [
    {op:"rate", expectedRevision:2, timing:"right_time", advice:undefined},
    {op:"rate", expectedRevision:3, timing:undefined, advice:"use_as_written"},
    {op:"rate", expectedRevision:4, timing:undefined, advice:null}
  ]);
  assert.deepEqual(deliveries, []);
  await click("Confirm & send");
  await click("Cancel");
  assert.equal(operations().length, 3);
  await click("Confirm & send");
  await browser("eval", `document.querySelector('${confirm}').click(); document.querySelector('${confirm}').click()`);
  await wait("Confirmation recorded.");
  assert.deepEqual(deliveries, [["owner", draft]]);
  assert.equal(await browser("get", "text", badge), "2");
  assert.equal(operations().find(body => body.op === "confirm").editedText, undefined);

  await open("/supervisor?review=edit");
  await click("Edit & send");
  const editor = ".supervisor-confirmation textarea";
  if (captures) {
    await browser("set", "viewport", "390", "844");
    await browser("eval", "scrollTo(0,0)");
    await browser("screenshot", join(captures, "1046-supervisor-mobile.png"), "--full");
    assert.equal(await browser("eval", "document.documentElement.scrollWidth === innerWidth"), "true");
  }
  await browser("fill", editor, " ");
  assert.equal(await browser("is", "enabled", confirm), "false");
  const edited = "Read the last failed worker log before changing the queue.\nVerify on the same PR head.";
  await browser("fill", editor, edited);
  await click("Send to session");
  await wait("Review evidence changed.");
  assert.equal(await browser("get", "value", editor), edited);
  assert.equal(await browser("is", "enabled", confirm), "false");
  await click("Refresh");
  await click("Edit & send");
  await browser("fill", editor, edited);
  await click("Send to session");
  await wait("Approved text");
  assert.equal(rows.get("edit").draft, draft);
  assert.deepEqual(deliveries, [["owner", draft], ["owner", edited]]);

  await open("/supervisor?review=dismiss");
  await click("Dismiss");
  await click("Cancel");
  assert.equal(rows.get("dismiss").decision, "pending");
  await click("Dismiss");
  await click("Dismiss review");
  await wait("Review dismissed.");
  assert.equal(await browser("get", "text", badge), "0");
  assert.equal(deliveries.length, 2);

  await open("/sessions");
  await browser("wait", '#session-owner + a[href="/supervisor?review=original"]');
  await browser("wait", '#session-neighbor + a[href="/supervisor?sessionId=neighbor"]');
  const before = requests.filter(body => body.op === "list").length;
  await browser("check", ".check-filter input");
  await browser("uncheck", ".check-filter input");
  assert.equal(requests.filter(body => body.op === "list").length, before);
  await browser("click", "#session-neighbor + a");
  await click("Load more");
  await wait("Review older");
  assert.equal(requests.findLast(body => body.op === "list").cursor, "older-page");
  await browser("click", 'a[href="/supervisor?review=older"]');
  await wait("Stale");
  assert.equal(await browser("get", "count", ".supervisor-decisions button"), "0");

  await open("/sessions/neighbor");
  await wait("Fixture console");
  assert.equal(await browser("get", "count", ".supervisor-session button"), "0");
  await open("/sessions/owner");
  await click("Should have notified here");
  await click("Cancel");
  assert.equal(operations().filter(body => body.op === "missed").length, 0);
  await click("Should have notified here");
  await click("Record missed trigger");
  await wait("Missed trigger recorded.");
  assert.equal(operations().filter(body => body.op === "missed").length, 1);
  assert.equal(deliveries.length, 2);
});
