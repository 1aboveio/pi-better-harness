import assert from "node:assert/strict";
import { execFile, execFileSync, fork } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { register } from "tsx/esm/api";
import { WebSocketServer } from "ws";
import { startPromptWeb } from "../lib/prompt-web.mjs";

async function consoleServer(t, agentDir) {
  const dir = mkdtempSync(join(tmpdir(), "pbh-supervisor-console-"));
  const previous = process.env.PI_HARNESS_WEB_UI;
  process.env.PI_HARNESS_WEB_UI = "1";
  t.after(() => {
    if (previous === undefined) delete process.env.PI_HARNESS_WEB_UI;
    else process.env.PI_HARNESS_WEB_UI = previous;
    rmSync(dir, {force:true, recursive:true});
  });
  const web = await startPromptWeb(agentDir ?? dir);
  t.after(() => web.close());
  return web;
}

function consoleBrowser(t, name) {
  const browserDir = mkdtempSync(join(tmpdir(), "pbh-supervisor-browser-"));
  const browserConfig = join(browserDir, "browser.json");
  writeFileSync(browserConfig, "{}");
  const session = name + process.pid.toString(36);
  const browser = async (...args) => (await promisify(execFile)("agent-browser", ["--config", browserConfig, "--session", session, ...args], {timeout:20000})).stdout.trim();
  t.after(async () => {
    try { await browser("close"); }
    finally {
      rmSync(browserDir, {force:true, recursive:true});
      if (process.env.AGENT_BROWSER_SOCKET_DIR) rmSync(join(process.env.AGENT_BROWSER_SOCKET_DIR, session + ".target"), {force:true});
    }
  });
  return browser;
}

const supervisorToggle = ".supervisor-nav-toggle";
const supervisorLink = page => `.supervisor-nav a[href="/supervisor/${page}"]`;
const consoleSettingsLink = '.rail a[href="/settings"]';
const supervisorMode = "#supervisor-mode";
const recordEvents = "#record-events";
const waitForSwitch = (browser, control, checked) => browser("wait", control + (checked ? ":enabled:checked" : ":enabled:not(:checked)"));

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

test("Supervisor sidebar discloses its three links and opens for deep links", {
  skip:process.env.PI_CONSOLE_BROWSER_ACCEPTANCE !== "1", timeout:30000,
}, async t => {
  const web = await consoleServer(t);
  const browser = consoleBrowser(t, "nav");
  const open = path => browser("open", new URL(path, web.url).href);
  const narrow = 390;
  await browser("set", "viewport", String(narrow), "844");
  await open("/server");
  await browser("wait", supervisorToggle);
  assert.equal(await browser("get", "attr", supervisorToggle, "aria-expanded"), "false");
  assert.equal(await browser("is", "visible", supervisorLink("pending")), "false");
  await browser("focus", supervisorToggle);
  await browser("press", "Tab");
  assert.equal(await browser("eval", "document.activeElement.pathname"), '"/prompts/edit"');
  await browser("press", "Shift+Tab");
  await browser("press", "Space");
  assert.equal(await browser("get", "attr", supervisorToggle, "aria-expanded"), "true");
  assert.equal(await browser("eval", `(() => {
    const toggle = document.querySelector('${supervisorToggle}');
    const links = document.getElementById(toggle.getAttribute('aria-controls'));
    const rail = links.closest('nav').getBoundingClientRect();
    return document.documentElement.scrollWidth === ${narrow} && [...links.querySelectorAll('a')].every(link => {
      const box = link.getBoundingClientRect();
      return box.width > 0 && box.left >= rail.left && box.right <= rail.right;
    });
  })()`), "true");
  await browser("press", "Tab");
  assert.equal(await browser("eval", "document.activeElement.pathname"), '"/supervisor/pending"');
  await browser("press", "Tab");
  assert.equal(await browser("eval", "document.activeElement.pathname"), '"/supervisor/events"');
  await browser("press", "Enter");
  const assertCurrent = async (page, label) => {
    await browser("wait", `${supervisorLink(page)}[aria-current=page]`);
    assert.equal(await browser("get", "attr", supervisorToggle, "aria-expanded"), "true");
    assert.equal(await browser("get", "count", ".rail nav [aria-current=page]"), "1");
    assert.equal(await browser("get", "text", ".crumb strong"), `Supervisor ${label}`);
  };
  await assertCurrent("events", "Events");
  await browser("click", supervisorLink("settings"));
  await assertCurrent("settings", "Policy");
  await browser("click", supervisorLink("pending"));
  await assertCurrent("pending", "Pending");
  await open("/supervisor?review=example");
  await assertCurrent("pending", "Pending");
  assert.equal(await browser("eval", "location.search"), '"?review=example"');
  await open("/supervisor/events?sessionId=example");
  await assertCurrent("events", "Events");
  assert.equal(await browser("eval", "location.search"), '"?sessionId=example"');
  await open("/supervisor/settings");
  await assertCurrent("settings", "Policy");
});

test("Console Settings saves Supervisor and event collection independently", {
  skip:process.env.PI_CONSOLE_BROWSER_ACCEPTANCE !== "1", timeout:30000,
}, async t => {
  const dir = mkdtempSync(join(tmpdir(), "pbh-supervisor-preferences-"));
  t.after(() => rmSync(dir, {force:true, recursive:true}));
  const web = await consoleServer(t, dir);
  const browser = consoleBrowser(t, "record");
  const open = path => browser("open", new URL(path + "#" + web.token, web.url).href);
  const assertSwitches = async (enabled, recording) => {
    await waitForSwitch(browser, supervisorMode, enabled);
    await waitForSwitch(browser, recordEvents, recording);
  };
  const assertSaved = (enabled, scenarios) => {
    const settings = JSON.parse(readFileSync(join(dir, "settings.json"), "utf8")).piBetterHarness.supervisorMode;
    assert.deepEqual({enabled:settings.enabled, scenarios:settings.scenarios}, {enabled, scenarios});
  };

  await open("/server");
  await browser("click", consoleSettingsLink);
  await assertSwitches(false, false);
  for (const [control, name] of [[supervisorMode, "Supervisor enabled"], [recordEvents, "Collect events"]]) {
    assert.equal(await browser("get", "text", control + "-title"), name);
    await browser("click", control + "-title");
    await assertSwitches(false, false);
    await browser("click", `.settings-switch-row:has(${control})`);
    await assertSwitches(false, false);
  }
  await browser("click", recordEvents);
  await assertSwitches(false, true);
  assertSaved(false, ["stall-diagnosis"]);
  await browser("reload");
  await assertSwitches(false, true);
  await browser("click", supervisorMode);
  await assertSwitches(true, true);
  assertSaved(true, ["stall-diagnosis"]);
  await browser("click", recordEvents);
  await assertSwitches(true, false);
  assertSaved(true, []);
  await browser("reload");
  await assertSwitches(true, false);

  await open("/supervisor/events");
  await browser("wait", ".supervisor-filters");
  assert.equal(await browser("get", "count", '[role="switch"], #record-events'), "0");
  await browser("click", supervisorLink("settings"));
  await browser("wait", ".supervisor-trigger-form");
  assert.equal(await browser("get", "count", '[role="switch"], #supervisor-mode, #record-events, #supervisor-stall-diagnosis'), "0");
});

test("Supervisor session scope uses the authenticated agent directory inventory and settings", {timeout:60000}, async t => {
  register();
  const {makeEnv, spawnDaemon} = await import("../../pi-better-server/test/helpers.ts");
  const {DaemonClient} = await import("../../pi-better-server/src/client.ts");
  const env = makeEnv();
  const {child, socketPath} = await spawnDaemon(env);
  const exited = once(child, "exit");
  t.after(async () => { child.kill(); await exited; });
  const daemon = await DaemonClient.connect(socketPath, {hello:{runtimeRoot:env.agentDir}});
  t.after(() => daemon.close());
  const create = async name => (await daemon.call({type:"create_session", name, cwd:env.cwd, model:{provider:"fake", modelId:"fake-1"}})).data.sessionId;
  const a = await create("Hosted session A"), b = await create("Hosted session B"), closed = await create("Closed session");
  await daemon.call({type:"close_session", sessionId:closed});
  const web = await consoleServer(t, env.agentDir);
  const origin = new URL(web.url).origin;
  const request = async (op, fields = {}, authorized = true) => {
    const response = await fetch(origin + "/api", {method:"POST", headers:{origin, "content-type":"application/json",
      ...(authorized && {authorization:`Bearer ${web.token}`})}, body:JSON.stringify({action:"supervisor_settings", op, ...fields})});
    return {response, ...(response.status === 403 ? {} : await response.json())};
  };
  const api = async (op, fields) => {
    const {response, result, error} = await request(op, fields);
    assert.ok(response.ok, error);
    return result;
  };
  const state = ({scope, sessionIds, enabled, scenarios}) => ({scope, sessionIds, enabled, scenarios});
  const first = await api("read");
  assert.equal(first.dir, env.agentDir);
  assert.deepEqual(first.sessions, [{sessionId:a, name:"Hosted session A", cwd:env.cwd}, {sessionId:b, name:"Hosted session B", cwd:env.cwd}]);
  assert.deepEqual(state(first.settings), {scope:"all", sessionIds:[], enabled:false, scenarios:[]});
  assert.equal((await request("scope", {scope:"selected", sessionIds:[a]}, false)).response.status, 403);
  const expected = {scope:"selected", sessionIds:[a], enabled:true, scenarios:["stall-diagnosis"]};
  await api("scenario", {id:"stall-diagnosis", selected:true});
  const enabled = await api("enabled", {enabled:true});
  const selected = await api("scope", {scope:"selected", sessionIds:[a]});
  assert.deepEqual(state(selected), expected);
  assert.notEqual(selected.revision, enabled.revision);

  const otherDir = join(env.root, "other-agent");
  mkdirSync(otherDir);
  writeFileSync(join(otherDir, "server-registration-v1.json"), JSON.stringify({version:1, agentDir:otherDir, serverDir:env.serverDir}));
  const other = await startPromptWeb(otherDir);
  t.after(() => other.close());
  const otherOrigin = new URL(other.url).origin;
  const isolated = await fetch(otherOrigin + "/api", {method:"POST", headers:{origin:otherOrigin, authorization:`Bearer ${other.token}`, "content-type":"application/json"},
    body:JSON.stringify({action:"supervisor_settings", op:"read"})});
  const otherState = (await isolated.json()).result;
  assert.equal(isolated.status, 200);
  assert.deepEqual(otherState.sessions, []);
  assert.deepEqual(state(otherState.settings), state(first.settings));

  const invalid = await request("scope", {scope:"all", sessionIds:null});
  assert.equal(invalid.response.status, 400);
  assert.match(invalid.error, /Invalid Supervisor session selection/);
  assert.deepEqual((await api("read")).settings, selected);
  const empty = await api("scope", {scope:"selected", sessionIds:[]});
  assert.deepEqual(state(empty), {...expected, sessionIds:[]});
  assert.notEqual(empty.revision, selected.revision);
  await api("scope", {scope:"all", sessionIds:[]});

  await t.test("browser selects live sessions and removes a saved disconnected session", {
    skip:process.env.PI_CONSOLE_BROWSER_ACCEPTANCE !== "1", timeout:40000,
  }, async t => {
    const {registerLocalSessions} = await import("../lib/local-session-terminal.mjs");
    const localId = "11111111-1111-4111-8111-111111111111";
    const hooks = new Map();
    registerLocalSessions({on:(name, callback) => hooks.set(name, callback)}, env.agentDir);
    hooks.get("session_start")({}, {hasUI:true, mode:"tui", isIdle:() => true, cwd:env.cwd,
      sessionManager:{getSessionId:() => localId, getSessionName:() => "Local session"}});
    t.after(() => hooks.get("session_shutdown")());

    const browser = consoleBrowser(t, "scope");
    const scope = "#supervisor-scope";
    const choice = id => `input[value="${id}"]`;
    const changeScope = async value => {
      await browser("select", scope, value);
      await browser("wait", "--fn", `document.querySelector('${scope}').value === '${value}' && !document.querySelector('${scope}').matches(':disabled')`);
    };
    const check = async (id, selected) => {
      await browser(selected ? "check" : "uncheck", choice(id));
      await browser("wait", "--fn", `!document.querySelector('${scope}').matches(':disabled')`);
    };
    await browser("open", new URL("/supervisor/settings#" + web.token, web.url).href);
    await browser("wait", scope);
    assert.equal(await browser("get", "value", scope), "all");
    assert.equal(await browser("is", "visible", choice(a)), "false");
    await changeScope("selected");
    await browser("wait", "--text", "No sessions selected.");
    await browser("wait", choice(localId));
    assert.equal(await browser("is", "visible", choice(b)), "true");
    assert.equal(await browser("get", "count", choice(closed)), "0");

    await browser("eval", `window.scopeFixture = {form:document.querySelector('.supervisor-trigger-form'),
      neighbor:document.querySelector(${JSON.stringify(choice(b))}), settingsOps:[]};
      const realFetch = window.fetch;
      window.fetch = (url, init) => {
        if (url === '/api' && JSON.parse(init.body).action === 'supervisor_settings') scopeFixture.settingsOps.push(JSON.parse(init.body).op);
        return realFetch(url, init);
      };`);
    await check(a, true);
    assert.deepEqual(state((await api("read")).settings), expected);
    await changeScope("all");
    assert.equal(await browser("is", "visible", choice(a)), "false");
    await changeScope("selected");
    assert.equal(await browser("is", "checked", choice(a)), "true");
    assert.equal(await browser("is", "checked", choice(b)), "false");
    await check(a, false);
    await browser("wait", "--text", "No sessions selected.");
    assert.deepEqual(state((await api("read")).settings), {...expected, sessionIds:[]});

    await check(localId, true);
    hooks.get("session_shutdown")();
    await browser("wait", "--fn", `document.querySelector(${JSON.stringify(choice(localId))})?.closest('.supervisor-setting-row').textContent.includes('Unavailable')`);
    assert.equal(await browser("is", "checked", choice(localId)), "true");
    await check(localId, false);
    await browser("wait", "--text", "No sessions selected.");
    assert.equal(await browser("get", "count", choice(localId)), "0");
    assert.deepEqual(JSON.parse(await browser("eval", `({sameForm:scopeFixture.form === document.querySelector('.supervisor-trigger-form'),
      sameNeighbor:scopeFixture.neighbor === document.querySelector(${JSON.stringify(choice(b))}), ops:scopeFixture.settingsOps})`)),
    {sameForm:true, sameNeighbor:true, ops:Array(6).fill("scope")});

    await browser("set", "viewport", "390", "844");
    assert.equal(await browser("eval", "document.documentElement.scrollWidth === innerWidth"), "true");
    const captures = process.env.PI_SUPERVISOR_SCREENSHOTS;
    if (captures) await browser("screenshot", join(captures, "1131-supervisor-session-scope.png"), "--full");
  });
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
  const browser = consoleBrowser(t, "r");
  const click = async label => {
    await browser("wait", "--fn", `[...document.querySelectorAll('button')].some(button => button.textContent === ${JSON.stringify(label)} && !button.matches(':disabled') && button.getClientRects().length)`);
    await browser("find", "role", "button", "click", "--name", label, "--exact");
  };
  const wait = text => browser("wait", "--text", text);
  const open = path => browser("open", origin + path);
  const operations = () => requests.filter(body => !["list", "open", "pending", "event"].includes(body.op));
  const badge = `${supervisorLink("pending")} .supervisor-count`;
  const confirm = '.supervisor-confirmation button.primary';
  const captures = process.env.PI_SUPERVISOR_SCREENSHOTS;

  await open("/supervisor#" + token);
  await wait("Review original");
  assert.equal(await browser("get", "text", badge), "3");
  assert.equal(await browser("eval", "document.querySelector('.supervisor-nav').previousElementSibling.pathname"), '"/sessions"');
  await browser("set", "viewport", "390", "844");
  const toggleSupervisor = () => browser("find", "role", "button", "click", "--name", "Supervisor Beta", "--exact");
  await toggleSupervisor();
  assert.equal(await browser("get", "attr", supervisorToggle, "aria-expanded"), "false");
  assert.equal(await browser("is", "visible", supervisorLink("pending")), "false");
  assert.equal(await browser("is", "visible", badge), "false");
  await browser("set", "viewport", "320", "844");
  const {toggleRight, railRight} = JSON.parse(await browser("eval", `(() => {
    const toggle = document.querySelector('${supervisorToggle}');
    return {toggleRight:toggle.getBoundingClientRect().right, railRight:toggle.closest('nav').getBoundingClientRect().right};
  })()`));
  assert.ok(toggleRight <= railRight, `Supervisor toggle ends at ${toggleRight}px in a rail ending at ${railRight}px`);
  await browser("set", "viewport", "390", "844");
  if (captures) await browser("screenshot", join(captures, "supervisor-nav-mobile-collapsed.png"));
  await toggleSupervisor();
  assert.equal(await browser("is", "visible", supervisorLink("pending")), "true");
  if (captures) await browser("screenshot", join(captures, "supervisor-nav-mobile-expanded.png"));
  await browser("set", "viewport", "1280", "900");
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
  assert.equal(await browser("is", "visible", badge), "false");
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

test("late Supervisor event actions leave the newly selected filter and cursor intact", {
  skip:process.env.PI_CONSOLE_BROWSER_ACCEPTANCE !== "1", timeout:30000,
}, async t => {
  const web = await consoleServer(t);
  const browser = consoleBrowser(t, "f");
  await browser("open", new URL("/supervisor/events#" + web.token, web.url).href);
  for (const [label, op, update] of [
    ["Report missed trigger", "event-missed", {missedId:"report"}],
    ["Request review", "event-review", {requested:true}],
  ]) {
    const result = JSON.parse(await browser("eval", `(async () => {
      const {mountSupervisorEvents} = await import('/supervisor-ui.mjs');
      history.replaceState(null, '', '?sessionId=A');
      const [content, actions, status] = Array.from({length:3}, () => document.createElement('div'));
      const fixture = document.createElement('section');
      fixture.append(content, actions, status);
      document.body.append(fixture);
      const row = {id:'event-A', sequence:1, workspace:'/workspace', sessionId:'A', trigger:'healthy-wait',
        at:1, gate:{source:'Rule', result:'skip', reason:'Waiting'}};
      const response = Promise.withResolvers();
      let action, refresh;
      const request = async (op, fields) => {
        if (op !== 'events') { action = {op, fields}; return response.promise; }
        if (fields.after !== undefined) refresh = fields;
        return fields.sessionId === 'A' ? {cursor:10, events:[row]} : {cursor:20, events:[]};
      };
      const flush = () => new Promise(resolve => setTimeout(resolve, 0));
      mountSupervisorEvents({request, content, actions, status});
      await flush();
      content.querySelector('summary').click();
      [...content.querySelectorAll('button')].find(button => button.textContent === ${JSON.stringify(label)}).click();
      content.querySelectorAll('form input')[1].value = 'B';
      content.querySelector('form').requestSubmit();
      await flush();
      response.resolve({...row, ...${JSON.stringify(update)}});
      await flush();
      actions.querySelector('button').click();
      await flush();
      const result = {action, refresh, filter:location.search, rows:content.querySelectorAll('.supervisor-event').length, notice:status.textContent};
      fixture.remove();
      return result;
    })()`));
    assert.deepEqual(result, {
      action:{op, fields:{workspace:"/workspace", sessionId:"A", eventId:"event-A"}},
      refresh:{sessionId:"B", after:20}, filter:"?sessionId=B", rows:0, notice:"",
    }, label);
  }
});

test("headless owners configure Supervisor and review owner-scoped Events and Pending", {
  skip:process.env.PI_CONSOLE_BROWSER_ACCEPTANCE !== "1", timeout:120000,
}, async t => {
  register();
  const { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } = await import("@earendil-works/pi-coding-agent");
  const { createAssistantMessageEventStream, InMemoryCredentialStore } = await import("@earendil-works/pi-ai");
  const { openSupervisorClient } = await import("pi-better-subagents/supervisor-client.mjs");
  const { installSupervisor } = await import("../extensions/supervisor/index.ts");
  const { default: background } = await import("../../pi-better-background-tasks/src/index.ts");
  const { observedProfile } = await import("../../pi-better-background-tasks/src/shared-runtime-profile.ts");
  const { OUTCOME_ENTRY } = await import("../extensions/task-context/outcome-state.ts");
  const { captureDeliveryWatch, consumeDeliveryWatchTerminal } = await import("../../pi-better-server/src/runtime/delivery-drift-intake.ts");
  const { waitFor } = await import("../../pi-better-server/test/helpers.ts");
  const { openStore } = await import("../../operation-coordinator/src/store.ts");
  const root = realpathSync(mkdtempSync(join(tmpdir(), "sv-")));
  const ownerDir = join(root, "owner"), otherDir = join(root, "other");
  for (const agentDir of [ownerDir, otherDir]) mkdirSync(agentDir);
  // Use only test-owned directories, including on hosts with a deep TMPDIR.
  const socketRoot = Buffer.byteLength(join(root, "s", "pi-server.sock")) <= 103 ? root : process.cwd();
  const serverDir = [..."suvwxyz0123456789"].map(name => join(socketRoot, name)).find(path => {
    try { mkdirSync(path); return true; }
    catch (error) { if (error.code !== "EEXIST") throw error; return false; }
  });
  assert.ok(serverDir, "a private daemon socket directory is available");
  writeFileSync(join(ownerDir, "server-registration-v1.json"), JSON.stringify({version:1, agentDir:ownerDir, serverDir}));
  writeFileSync(join(ownerDir, "models.json"), JSON.stringify({providers:{"fixture-diagnosis":{
    baseUrl:"https://example.invalid", api:"openai-completions", apiKey:"fixture-token", models:[{id:"fixture-model"}],
  }}}));
  const oldDir = process.env.PI_CODING_AGENT_DIR;
  const oldStall = process.env.PI_BETTER_STALL_MS;
  const oldWake = process.env.PI_BETTER_GOAL_DISABLE_WAKE;
  process.env.PI_CODING_AGENT_DIR = ownerDir;
  process.env.PI_BETTER_STALL_MS = "1";
  const releaseWait = join(root, "release-wait");
  const droppedReceipt = join(root, "dropped-receipt");
  const sessions = [], clients = [];
  let daemon;
  async function stopRuntime() {
    for (const client of clients.splice(0)) client.close();
    for (const session of sessions.splice(0)) {
      await session.extensionRunner.emit({type:"session_shutdown", reason:"quit"});
      session.dispose();
    }
    if (daemon && daemon.exitCode === null && daemon.signalCode === null) {
      const exit = once(daemon, "exit");
      daemon.send("stop");
      const timeout = setTimeout(() => daemon.kill("SIGKILL"), 4000);
      try { await exit; } finally { clearTimeout(timeout); }
    }
  }
  t.after(async () => {
    writeFileSync(releaseWait, "release");
    try { await stopRuntime(); }
    finally {
      if (oldDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = oldDir;
      if (oldStall === undefined) delete process.env.PI_BETTER_STALL_MS;
      else process.env.PI_BETTER_STALL_MS = oldStall;
      if (oldWake === undefined) delete process.env.PI_BETTER_GOAL_DISABLE_WAKE;
      else process.env.PI_BETTER_GOAL_DISABLE_WAKE = oldWake;
      rmSync(serverDir, {recursive:true, force:true});
      rmSync(root, {recursive:true, force:true});
    }
  });
  async function startRuntime() {
    const env = {...process.env, PI_CODING_AGENT_DIR:ownerDir, PI_SERVER_DIR:serverDir, PI_TEST_SUPERVISOR_LOST_RECEIPT:droppedReceipt};
    delete env.PI_SERVER_ACTIVATION_ID;
    delete env.PI_SERVER_RUNTIME_MANIFEST;
    delete env.PI_SERVER_GUARDIAN_REBIND;
    daemon = fork(new URL("../../pi-better-server/test/support/work-daemon.ts", import.meta.url), [], {
      execArgv:["--import", "tsx"], env, stdio:["ignore", "ignore", "inherit", "ipc"],
    });
    await Promise.race([once(daemon, "message"), once(daemon, "exit").then(([code, signal]) => { throw Error(`Supervisor daemon exited before ready (${code ?? signal})`); })]);
  }
  let diagnosisCalls = 0, classifierCalls = 0, answerAdvice = true, decision = "skip", deferred;
  const classifierModel = { provider:"fixture-classifier", id:"gate" };
  async function headless(agentDir, sessionManager = SessionManager.inMemory(root), withBackground = false) {
    const settingsManager = SettingsManager.inMemory({});
    let extension;
    const cost = {input:0, output:0, cacheRead:0, cacheWrite:0};
    const modelRuntime = await ModelRuntime.create({credentials:new InMemoryCredentialStore(), refreshOnCreate:false,
      modelsPath:join(agentDir, "models.json"), modelsStorePath:join(agentDir, "models-store.json")});
    modelRuntime.registerProvider("fixture-diagnosis", {api:"openai-completions", baseUrl:"https://example.invalid", apiKey:"fixture-token",
      models:[{id:"fixture-model", name:"Fixture", input:["text"], reasoning:false, contextWindow:128000, maxTokens:1024, cost}],
      streamSimple(model, context) {
        if (JSON.stringify(context).includes("The owner repeated an identical read")) diagnosisCalls++;
        const stream = createAssistantMessageEventStream();
        const answer = answerAdvice ? {advice:"Inspect the build state.", evidence:["observation"], expected:"See a new stage.", steps:[]} : {advice:null};
        const message = {role:"assistant", api:model.api, provider:model.provider, model:model.id, stopReason:"stop", timestamp:Date.now(),
          content:[{type:"text", text:JSON.stringify(answer)}], usage:{...cost, totalTokens:0, cost:{...cost, total:0}}};
        stream.push({type:"done", reason:"stop", message});
        stream.end(message);
        return stream;
      },
    });
    const resourceLoader = new DefaultResourceLoader({cwd:root, agentDir, settingsManager,
      noExtensions:true, noSkills:true, noContextFiles:true, noPromptTemplates:true, noThemes:true,
      extensionFactories:[...(withBackground ? [background] : []), pi => { extension = pi; installSupervisor(pi, openSupervisorClient); }],
    });
    await resourceLoader.reload();
    settingsManager.setProjectTrusted(true);
    const {session} = await createAgentSession({cwd:root, agentDir, settingsManager, resourceLoader, sessionManager, modelRuntime});
    await session.bindExtensions({mode:"print", onError:error => { throw Error(error.stack ?? error.error); }});
    sessions.push(session);
    const ctx = session.extensionRunner.createContext();
    assert.equal(ctx.hasUI, false);
    // The locked test SDK predates classifiers. Supply the optional registry API at the provider boundary.
    ctx.modelRegistry.findOfType = (type, provider, id) => type === "classifier" && provider === classifierModel.provider && id === classifierModel.id ? classifierModel : undefined;
    ctx.modelRegistry.classify = async (model, {state}) => {
      assert.equal(model, classifierModel);
      assert.equal(state.trigger, "tool-outcome");
      classifierCalls++;
      if (deferred) { deferred.started.resolve(); await deferred.answer.promise; }
      if (decision === "timeout") return {stopReason:"error", errorMessage:"Request timed out"};
      return {...model, model:model.id, stopReason:"stop", answers:{gate:{type:"choice", choice:decision}}};
    };
    return {
      async tool(name, input) {
        const tool = session.extensionRunner.getToolDefinition(name);
        assert.ok(tool, name);
        const result = await tool.execute(`${name}-test`, input, undefined, undefined, ctx);
        await this.result(name, input, result);
        return result;
      },
      result(toolName, input, result) {
        return session.extensionRunner.emitToolResult({type:"tool_result", toolName, toolCallId:`${toolName}-test`, input, isError:false, ...result});
      },
      lifecycle(type) { return session.extensionRunner.emit({type, messages:[]}); },
      boundary() { return session.extensionRunner.emit({type:"agent_settled", messages:[]}); },
      async review() {
        const tool = session.extensionRunner.getToolDefinition("supervisor_review");
        return (await tool.execute("inspect", {scenario:"scope-review"}, undefined, undefined, ctx)).content[0].text;
      },
      async connect() {
        const client = await openSupervisorClient(extension, ctx, AbortSignal.timeout(5000));
        clients.push(client);
        return client;
      },
    };
  }

  await startRuntime();
  const manager = SessionManager.create(root, ownerDir);
  const seed = { input:0, output:0, cacheRead:0, cacheWrite:0 };
  const persist = manager => manager.appendMessage({role:"assistant", api:"openai-completions", provider:"fixture-diagnosis", model:"fixture-model",
    stopReason:"stop", timestamp:Date.now(), content:[{type:"text", text:"Prepared fixture."}], usage:{...seed, totalTokens:0, cost:{...seed,total:0}}});
  persist(manager);
  const criterion = "Observe the build for the tracked candidate";
  const outcome = manager.appendCustomEntry(OUTCOME_ENTRY, {version:1, outcome:{objective:"Check the build", doneWhen:[criterion], status:"active"}});
  manager.appendCustomEntry("fixture-branch", {});
  const sessionFile = manager.getSessionFile();
  assert.ok(sessionFile);
  const owner = await headless(ownerDir, manager, true);
  const {registerLocalSessions} = await import("../lib/local-session-terminal.mjs");
  const localHooks = new Map();
  registerLocalSessions({on:(name, callback) => localHooks.set(name, callback)}, ownerDir);
  localHooks.get("session_start")({}, {hasUI:true, mode:"tui", isIdle:() => true, cwd:root, sessionManager:manager});
  t.after(() => localHooks.get("session_shutdown")());
  const peerManager = SessionManager.create(root, ownerDir);
  persist(peerManager);
  peerManager.appendCustomEntry(OUTCOME_ENTRY, {version:1, outcome:{objective:"Check the same build", status:"active"}});
  peerManager.appendCustomEntry("fixture-branch", {});
  const peer = await headless(ownerDir, peerManager);
  const ownerClient = await owner.connect(), peerClient = await peer.connect();
  const web = await consoleServer(t, ownerDir), other = await consoleServer(t, otherDir);
  const api = async (op, fields = {}) => {
    const origin = new URL(web.url).origin;
    const response = await fetch(new URL("/api", origin), {method:"POST", headers:{origin, authorization:`Bearer ${web.token}`, "content-type":"application/json"},
      body:JSON.stringify({action:"supervisor_reviews", op, ...fields})});
    const body = await response.json();
    assert.ok(response.ok, body.error);
    return body.result;
  };
  const browser = consoleBrowser(t, "s");
  const open = (web, path) => browser("open", new URL(path + "#" + web.token, web.url).href);
  const checked = selector => browser("is", "checked", selector);
  const enabled = value => waitForSwitch(browser, supervisorMode, value);
  const recording = value => waitForSwitch(browser, recordEvents, value);
  const saved = id => browser("wait", "--fn", `document.getElementById(${JSON.stringify(id)}).checked && !document.querySelector('fieldset.supervisor-scenario-controls').disabled`);
  const gateForm = ".supervisor-trigger-form";
  const navigateSupervisor = async (page, ready) => {
    if (await browser("get", "attr", supervisorToggle, "aria-expanded") === "false") await browser("click", supervisorToggle);
    await browser("click", supervisorLink(page));
    await browser("wait", ready);
  };
  const settingsLink = () => navigateSupervisor("settings", gateForm);
  const eventsLink = () => navigateSupervisor("events", ".supervisor-filters");
  const gatePill = async label => {
    const predicate = `[...document.querySelectorAll('.supervisor-event-heading .pill')].some(node => node.textContent === ${JSON.stringify(label)})`;
    await browser("wait", "--fn", predicate, "--timeout", "8000").catch(async error => {
      t.diagnostic(await browser("snapshot"));
      t.diagnostic(await browser("errors"));
      throw error;
    });
  };
  const saveGate = async (mode, model) => {
    await browser("wait", `${gateForm} select`);
    await browser("select", `${gateForm} select`, mode);
    if (model !== undefined) await browser("fill", `${gateForm} input[maxlength]`, model);
    await browser("find", "role", "button", "click", "--name", "Save trigger settings", "--exact");
    await browser("wait", "--text", "Trigger settings saved.");
  };

  await open(web, "/settings");
  await enabled(false);
  await recording(false);
  await browser("click", recordEvents);
  await recording(true);
  assert.match(await peer.review(), /scenario is disabled/);
  await settingsLink();
  await browser("wait", "--text", "Connected");
  await browser("wait", "--text", "No classifier model configured");
  assert.equal(await browser("get", "value", `${gateForm} select`), "Auto");
  const scenarioInputs = ["ci-observation", "scope-review", "shared-fault", "shared-decisions", "commitment-followup", "delivery-drift"];
  for (const scenario of scenarioInputs) {
    const id = "supervisor-" + scenario;
    assert.equal(await checked("#" + id), "false");
    await browser("check", "#" + id);
    await saved(id);
  }
  await open(web, "/settings");
  await enabled(false);
  await browser("click", supervisorMode);
  await enabled(true);
  assert.match(await owner.review(), /No completed review/);
  assert.match(await peer.review(), /No completed review/);

  const proposal = {reference:"build-observer-42", operation:"Restart observer", host:"build-host.example", resource:"observer-42", effect:"Interrupt the fixture observer once"};
  const ownerAnswer = owner.tool("supervisor_request_decision", proposal);
  const peerAnswer = peer.tool("supervisor_request_decision", proposal);
  // Retain any early failure until the browser has had a chance to inspect Pending.
  ownerAnswer.catch(() => {});
  peerAnswer.catch(() => {});
  await waitFor("both owners joined one authorization", async () => {
    const {authorizations} = await api("pending-list");
    return authorizations.length === 1 && authorizations[0].owners.length === 2;
  });
  await navigateSupervisor("pending", `${supervisorLink("pending")}[aria-current="page"]`);
  const showAuthorization = async () => {
    await browser("wait", "--text", "Authorize an operation · Restart observer");
    await browser("find", "text", "Authorize an operation · Restart observer", "click", "--exact");
    for (const value of [...Object.values(proposal), root, manager.getSessionId(), peerManager.getSessionId(), "Decision expires"]) {
      await browser("wait", "--text", value);
    }
  };
  await showAuthorization();
  const captures1085 = process.env.PI_SUPERVISOR_SCREENSHOTS;
  if (captures1085) await browser("screenshot", join(captures1085, "1085-pending-authorization.png"), "--full");
  await browser("set", "viewport", "390", "844");
  assert.equal(await browser("eval", "document.documentElement.scrollWidth === innerWidth"), "true");
  if (captures1085) await browser("screenshot", join(captures1085, "1085-pending-authorization-mobile.png"), "--full");
  await browser("set", "viewport", "1280", "900");
  const clickAuthorization = `Array.from(document.querySelectorAll('button')).find(button => button.textContent === 'Authorize exact operation').click()`;
  await browser("eval", `window.authorizationRace = new BroadcastChannel('authorization-race'); authorizationRace.onmessage = () => ${clickAuthorization}`);
  await browser("tab", "new", "--label", "authorization-race", new URL("/supervisor/pending#" + web.token, web.url).href);
  await showAuthorization();
  await browser("eval", `new BroadcastChannel('authorization-race').postMessage(true); ${clickAuthorization}`);
  const authorizationResult = async () => {
    await browser("wait", "--fn", `/Operation authorized|already answered or expired/.test(document.getElementById('notice').textContent)`);
    return browser("get", "text", "#notice");
  };
  const secondResult = await authorizationResult();
  await browser("tab", "close", "authorization-race");
  const firstResult = await authorizationResult();
  assert.equal([firstResult, secondResult].filter(result => result === "Operation authorized.").length, 1);
  assert.equal((await ownerAnswer).details.status, "approved");
  assert.equal((await peerAnswer).details.status, "approved");
  for (const session of [manager, peerManager]) {
    assert.equal(session.getEntries().filter(entry => entry.customType === "pi-better-harness:supervisor-decision" && entry.data.status === "approved").length, 1);
  }
  assert.equal((await ownerClient.decision("decision-query", {...proposal, resource:"observer-43"})).status, "missing");

  assert.equal((await observedProfile(ownerDir)?.start())?.managed.status, "available");
  const task = await owner.tool("bg_task_spawn", {shell:false, callback:false, timeout_seconds:45,
    argv:[process.execPath, "-e", `const t=setInterval(()=>{if(require('node:fs').existsSync(${JSON.stringify(releaseWait)}))clearInterval(t)},50)`]});
  assert.ok(task.details?.id, JSON.stringify(task));
  const waitResult = await owner.tool("wait_for_operations", {task_ids:[task.details.id], continuation_note:"Inspect the completed build."});
  assert.equal(waitResult.details?.phase, "waiting", JSON.stringify(waitResult));
  assert.equal(waitResult.details.ownerKind, "parent-session", JSON.stringify(waitResult.details));
  const scope = {workspace:root, sessionId:manager.getSessionId()};
  let observed;
  for (let i = 0; i < 30; i++) {
    observed = await api("events", scope);
    if (observed.events.length) break;
    await delay(100);
  }
  assert.equal(observed.events[0]?.gate.result, "skip", JSON.stringify(observed));
  const steering = session => session.getEntries().filter(entry => entry.customType === "pi-better-harness:supervisor-delivery");
  await eventsLink();
  await browser("wait", "--text", "Rule Skip").catch(async error => {
    t.diagnostic(await browser("snapshot"));
    t.diagnostic(await browser("errors"));
    throw error;
  });
  await browser("click", ".supervisor-event-heading");
  await browser("wait", "--text", "A registered wait accounts for the lack of progress.");
  assert.equal(diagnosisCalls, 0);
  assert.deepEqual(steering(SessionManager.open(sessionFile)), []);
  await browser("find", "role", "button", "click", "--name", "Report missed trigger", "--exact");
  await browser("wait", "--text", "Missed trigger recorded.");
  writeFileSync(releaseWait, "release");
  await settingsLink();
  await saveGate("Auto", "fixture-classifier/gate");
  const errorResult = tool => owner.result(tool, {}, {isError:true, content:[{type:"text", text:"Unshared raw fixture output"}]});
  const gateRow = async (source, result, toolName) => {
    let row;
    await waitFor(`${source} ${result} is journaled`, async () => {
      row = (await api("events", {...scope, trigger:"tool-outcome"})).events[0];
      return row?.gate.source === source && row.gate.result === result && row.evidence.startsWith(`${toolName} `);
    });
    return row;
  };
  await errorResult("fixture_skip");
  const skipped = await gateRow("fixture-classifier/gate", "skip", "fixture_skip");
  assert.equal(skipped.reviewId, null);
  assert.equal(skipped.diagnosis, null);
  assert.equal(classifierCalls, 1);
  assert.equal(diagnosisCalls, 0);
  assert.equal((await api("pending-list")).pendingCount, 0);
  await eventsLink();
  await gatePill("fixture-classifier/gate Skip");
  await browser("click", ".supervisor-rows > li:first-child .supervisor-event-heading");
  await browser("wait", "--text", "No diagnosis requested");
  if (process.env.PI_SUPERVISOR_SCREENSHOTS) await browser("screenshot", join(process.env.PI_SUPERVISOR_SCREENSHOTS, "1086-classifier-skip.png"), "--full");
  decision = "timeout";
  await errorResult("fixture_timeout");
  assert.equal((await gateRow("Rule", "skip", "fixture_timeout")).gate.failure, "Classifier timed out");
  await browser("wait", "--text", "Rule Skip");
  await browser("wait", "--fn", `document.querySelector('.supervisor-rows > li:first-child .supervisor-event-heading')?.textContent.includes('Rule Skip')`);
  await browser("click", ".supervisor-rows > li:first-child .supervisor-event-heading");
  await browser("wait", "--text", "Classifier timed out");
  await browser("wait", "--text", "Open until");
  assert.equal(classifierCalls, 2);
  await errorResult("fixture_open_circuit");
  const opened = await gateRow("Rule", "skip", "fixture_open_circuit");
  assert.equal(opened.gate.failure, "Classifier circuit open");
  assert.equal(classifierCalls, 2);
  await settingsLink();
  await saveGate("Decision", "fixture-classifier/unknown");
  await errorResult("fixture_decision");
  assert.equal((await gateRow("fixture-classifier/unknown", "failure", "fixture_decision")).reviewId, null);
  await eventsLink();
  await gatePill("fixture-classifier/unknown Failure");
  await settingsLink();
  await saveGate("Rule");
  await errorResult("fixture_rule");
  const rule = await gateRow("Rule", "skip", "fixture_rule");
  assert.equal(rule.gate.mode, "Rule");
  assert.equal(classifierCalls, 2);
  await eventsLink();
  await gatePill("Rule Skip");

  const changeTriggers = async gate => {
    const origin = new URL(web.url).origin;
    const response = await fetch(new URL("/api", origin), {method:"POST", headers:{origin, authorization:`Bearer ${web.token}`, "content-type":"application/json"},
      body:JSON.stringify({action:"supervisor_settings", op:"gate", gate})});
    assert.equal(response.ok, true, JSON.stringify(await response.json()));
  };
  const ruleSettings = {mode:"Rule", classifier:"", cooldownSeconds:45, conditions:["repeated-read", "commit-change", "tool-error", "no-progress"]};
  const git = (...args) => execFileSync("git", args, {cwd:root, encoding:"utf8"}).trim();
  git("init", "--template=", "-q");
  const commit = message => {
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "commit", "--no-verify", "--allow-empty", "-qm", message);
    return git("rev-parse", "HEAD");
  };
  const previous = commit("Initial fixture");
  await changeTriggers({...ruleSettings, conditions:["commit-change"]});
  await owner.lifecycle("agent_start");
  const next = commit("Owner progress");
  await owner.lifecycle("agent_settled");
  await waitFor("Git progress is journaled", async () => (await api("events", {...scope, trigger:"commit-change"})).events[0]?.evidence === `Workspace HEAD changed from ${previous} to ${next}.`);
  await errorResult("excluded_error");
  assert.equal((await api("events", {...scope, trigger:"tool-outcome"})).events.some(row => row.evidence.includes("excluded_error")), false);

  await changeTriggers({...ruleSettings, conditions:["no-progress"]});
  await owner.lifecycle("agent_start");
  await waitFor("the owner deadline is journaled", async () => (await api("events", {...scope, trigger:"no-progress"})).events[0]?.diagnosis === "Diagnosis unavailable");
  await owner.lifecycle("agent_settled");
  manager.appendCustomEntry("fixture-deadline-next-turn", {});
  await owner.lifecycle("agent_start");
  await waitFor("the next deadline is suppressed by the review cooldown", async () => (await api("events", {...scope, trigger:"no-progress"})).events[0]?.gate.reason.includes("review cooldown"));
  await owner.lifecycle("agent_settled");

  // A second observation is suppressed during classification. Progress then supersedes the delayed answer.
  // The earlier timeout deliberately opened the original model's circuit; use a different configured entry.
  classifierModel.id = "gate-after-timeout";
  await changeTriggers({...ruleSettings, mode:"Decision", classifier:"fixture-classifier/gate-after-timeout", conditions:["tool-error"]});
  decision = "review";
  deferred = {started:Promise.withResolvers(), answer:Promise.withResolvers()};
  await errorResult("fixture_stale");
  await deferred.started.promise;
  await errorResult("fixture_busy");
  await waitFor("concurrent observation is suppressed", async () => (await api("events", {...scope, trigger:"tool-outcome", result:"suppressed"})).events.some(row => row.evidence.includes("fixture_busy") && /analysis is running/.test(row.gate.reason)));
  await owner.result("edit", {}, {content:[{type:"text", text:"Edited"}]});
  deferred.answer.resolve();
  deferred = undefined;
  await waitFor("changed evidence suppresses the delayed answer", async () => (await api("events", {...scope, trigger:"tool-outcome", result:"suppressed"})).events.some(row => row.evidence.includes("fixture_stale") && /Evidence or settings changed/.test(row.gate.reason)));
  assert.equal((await api("pending-list")).pendingCount, 0);

  await changeTriggers({...ruleSettings, conditions:["tool-error", "tool-success"]});
  const peerManagers = [peerManager];
  const ownerReads = t.mock.method(manager, "getBranch").mock;
  const peerReads = [];
  for (const count of [1, 16]) {
    while (peerManagers.length < count) {
      const neighbor = SessionManager.create(root, ownerDir);
      persist(neighbor);
      neighbor.appendCustomEntry("fixture-branch", {});
      await headless(ownerDir, neighbor);
      peerManagers.push(neighbor);
    }
    while (peerReads.length < count) {
      const neighbor = peerManagers[peerReads.length];
      await waitFor("unrelated owner attached", async () => (await api("events", {workspace:root, sessionId:neighbor.getSessionId()})).coverage === "Owning Pi connected.");
      peerReads.push(t.mock.method(neighbor, "getBranch").mock);
    }
    const cursor = (await api("events", {...scope, trigger:"tool-outcome"})).cursor;
    const priorOwnerReads = ownerReads.callCount(), priorClassifierCalls = classifierCalls;
    const priorPeerReads = peerReads.map(mock => mock.callCount());
    await owner.result(`fixture_scope_${count}`, {}, {content:[{type:"text", text:"No raw content in Events"}]});
    await waitFor("one scoped change", async () => (await api("events", {...scope, trigger:"tool-outcome", after:cursor})).events.length === 1);
    const changed = (await api("events", {...scope, trigger:"tool-outcome", after:cursor})).events;
    assert.deepEqual(changed.map(row => row.evidence), [`fixture_scope_${count} completed successfully.`]);
    assert.equal(ownerReads.callCount() - priorOwnerReads, 3);
    assert.deepEqual(peerReads.map((mock, i) => mock.callCount() - priorPeerReads[i]), Array(count).fill(0));
    assert.equal(classifierCalls - priorClassifierCalls, 0);
    t.diagnostic(`${count} unrelated attached owners: 3 owner branch reads, 0 unrelated branch reads, 1 scoped cursor row, 0 classifier requests`);
  }
  await changeTriggers(ruleSettings);
  await open(web, "/settings");
  await enabled(true);

  const admission = await ownerClient.review("scope-review", "begin");
  assert.ok(admission.token);
  assert.equal((await peerClient.review("scope-review", "finish", admission.token)).status, "stale");
  await browser("click", supervisorMode);
  await enabled(false);
  await recording(true);
  await browser("click", supervisorMode);
  await enabled(true);
  assert.equal((await ownerClient.review("scope-review", "finish", admission.token)).status, "stale");

  await settingsLink();
  const bundled = await ownerClient.role();
  await browser("wait", "--text", bundled.model);
  await browser("click", ".supervisor-record summary");
  assert.equal((await browser("get", "value", ".supervisor-record textarea")).trim(), bundled.instructions.trim());
  await browser("select", 'select[name="model"]', "fixture-diagnosis/fixture-model");
  await browser("select", 'select[name="effort"]', "low");
  const catalogClick = async (label, condition) => {
    await browser("find", "role", "button", "click", "--name", label, "--exact");
    await browser("wait", "--fn", condition);
    await browser("wait", "--text", "Supervisor diagnostic preferences saved.");
  };
  const effective = (field, value) => `document.getElementById('supervisor-effective-${field}')?.firstChild?.textContent === ${JSON.stringify(value)}`;
  await catalogClick("Save personal defaults", effective("model", "fixture-diagnosis/fixture-model"));
  await browser("wait", "--text", "Available in the personal model registry");
  const override = await peerClient.role();
  assert.equal(override.model, "fixture-diagnosis/fixture-model");
  assert.equal(override.effort, "low");

  let readCount = 0;
  const read = path => owner.result("read", {path}, {toolCallId:`read-${++readCount}`, content:[{type:"text", text:"Same bounded fixture"}]});
  const matchReads = async path => {
    await read(path);
    await delay(5); // Cross the production detector's positive minimum interval.
    await read(path);
    await read(path);
  };
  await changeTriggers({...ruleSettings, conditions:["tool-success", "repeated-read"]});
  const overlapCursor = (await api("events", scope)).cursor;
  const beforeOverlap = {diagnoses:diagnosisCalls, classifiers:classifierCalls, ownerReads:ownerReads.callCount(), peerReads:peerReads.map(mock => mock.callCount())};
  answerAdvice = false;
  await matchReads("logs");
  let overlap;
  await waitFor("both triggers are journaled and the stall reaches diagnosis", async () => {
    overlap = (await api("events", {...scope, after:overlapCursor})).events;
    return overlap.filter(row => row.trigger === "tool-outcome").length === 3 &&
      overlap.some(row => row.trigger === "repeated-read" && (row.gate.result !== "review" || row.diagnosis !== null));
  });
  const successfulReads = overlap.filter(row => row.trigger === "tool-outcome");
  for (const row of successfulReads) {
    assert.equal(row.evidence, "read completed successfully.");
    assert.equal(row.gate.source, "Rule");
    assert.equal(row.gate.result, "skip");
    assert.equal(row.reviewId, null);
  }
  const stalls = overlap.filter(row => row.trigger === "repeated-read");
  assert.equal(stalls.length, 1);
  const [diagnosed] = stalls;
  assert.equal(diagnosed.gate.result, "review", JSON.stringify(diagnosed.gate));
  assert.equal(diagnosed.diagnosis, "No advice");
  assert.equal(diagnosisCalls - beforeOverlap.diagnoses, 1);
  assert.equal(classifierCalls - beforeOverlap.classifiers, 0);
  assert.deepEqual(peerReads.map((mock, i) => mock.callCount() - beforeOverlap.peerReads[i]), Array(peerReads.length).fill(0));
  t.diagnostic(`Overlapping triggers: ${ownerReads.callCount() - beforeOverlap.ownerReads} owner branch reads, 0 peer branch reads, 3 tool outcomes, 1 stall diagnosis`);
  await changeTriggers(ruleSettings);
  await eventsLink();
  const overlapHeading = row => `li[data-sequence="${row.sequence}"] .supervisor-event-heading`;
  await browser("wait", overlapHeading(successfulReads[0]));
  assert.match(await browser("get", "text", overlapHeading(successfulReads[0])), /Tool outcome.*Rule Skip/s);
  await browser("click", overlapHeading(diagnosed));
  await browser("wait", "--text", "No advice");
  const filter = label => `.supervisor-filters ${label}`;
  await browser("fill", filter("label:nth-child(1) input"), root);
  await browser("fill", filter("label:nth-child(2) input"), scope.sessionId);
  await browser("select", filter("label:nth-child(3) select"), "healthy-wait");
  await browser("select", filter("label:nth-child(4) select"), "skip");
  await browser("find", "role", "button", "click", "--name", "Apply filters", "--exact");
  await browser("wait", "--text", "Rule Skip");
  assert.equal(await browser("get", "count", ".supervisor-event-heading"), "1");
  await browser("click", ".supervisor-event-heading");
  await browser("find", "role", "button", "click", "--name", "Request review", "--exact");
  await waitFor("historical scoped review completed", async () => (await api("events", {...scope, trigger:"healthy-wait", result:"skip"})).events[0]?.diagnosis === "No advice");
  await browser("wait", "--text", "No advice");
  const captures = process.env.PI_SUPERVISOR_SCREENSHOTS;
  if (captures) await browser("screenshot", join(captures, "1084-supervisor-events.png"), "--full");
  await browser("set", "viewport", "390", "844");
  assert.equal(await browser("eval", "document.documentElement.scrollWidth === innerWidth"), "true");
  if (captures) await browser("screenshot", join(captures, "1084-supervisor-events-mobile.png"), "--full");
  await browser("set", "viewport", "1280", "900");

  answerAdvice = true;
  const draftFor = async (path, priorReviewId) => {
    await matchReads(path);
    let row;
    await waitFor(`draft ready for ${path}`, async () => {
      row = (await api("events", scope)).events[0];
      return row?.evidence.includes(path) && !!row.reviewId && row.reviewId !== priorReviewId;
    });
    return api("open", {id:row.reviewId});
  };
  const request = row => ({id:row.id, expectedRevision:row.revision, evidenceRevision:row.evidenceRevision});
  const dismissed = await draftFor("dismiss-check");
  await api("rate", {id:dismissed.id, advice:"reject"});
  assert.equal((await api("dismiss", request(dismissed))).decision, "dismissed");
  const stale = await draftFor("confirmation-check");
  await read("different-confirmation-evidence");
  assert.equal((await api("confirm", request(stale))).decision, "stale");
  const superseded = await draftFor("handoff-check");
  process.env.PI_BETTER_GOAL_DISABLE_WAKE = "1";
  assert.equal((await api("confirm", request(superseded))).delivery, "pending");
  await read("different-handoff-evidence");
  delete process.env.PI_BETTER_GOAL_DISABLE_WAKE;
  await owner.boundary();
  await waitFor("queued stall delivery is retired after the evidence changes", async () => (await api("open", {id:superseded.id})).delivery === "stale");
  assert.deepEqual(steering(SessionManager.open(sessionFile)), []);
  assert.deepEqual(steering(peerManager), []);

  await settingsLink();
  const scopePicker = "#supervisor-scope";
  const ownerCheckbox = `input[type="checkbox"][value=${JSON.stringify(manager.getSessionId())}]`;
  const setScope = async value => {
    await browser("select", scopePicker, value);
    await waitFor(`saved ${value} Supervisor scope`, () => JSON.parse(readFileSync(join(ownerDir, "settings.json"), "utf8"))
      .piBetterHarness.supervisorMode.scope === value);
    await browser("wait", "--fn", `!document.querySelector('${scopePicker}').matches(':disabled')`);
  };
  const selectOwner = async selected => {
    await browser("wait", ownerCheckbox);
    await browser(selected ? "check" : "uncheck", ownerCheckbox);
    await waitFor(`saved Supervisor selection for ${manager.getSessionId()}`, () => JSON.parse(readFileSync(join(ownerDir, "settings.json"), "utf8"))
      .piBetterHarness.supervisorMode.sessionIds.includes(manager.getSessionId()) === selected);
    await browser("wait", "--fn", `!document.querySelector('${scopePicker}').matches(':disabled')`);
  };
  await setScope("selected");
  await selectOwner(true);
  assert.match(await peer.review(), /disabled for this session/);
  const peerScope = {...scope, sessionId:peerManager.getSessionId()};
  for (const i of [1, 2, 3]) {
    await peer.result("read", {path:"removed-scope"}, {toolCallId:`peer-read-${i}`, content:[{type:"text", text:"Same bounded fixture"}]});
    if (i === 1) await delay(5);
  }
  const removed = await draftFor("removed-scope");
  assert.equal((await api("events", {...peerScope, trigger:"repeated-read"})).events.length, 0);
  process.env.PI_BETTER_GOAL_DISABLE_WAKE = "1";
  assert.equal((await api("confirm", request(removed))).delivery, "pending");
  await selectOwner(false);
  assert.match(await owner.review(), /disabled for this session/);
  delete process.env.PI_BETTER_GOAL_DISABLE_WAKE;
  await owner.boundary();
  await selectOwner(true);
  await owner.boundary();
  await waitFor("a suggestion queued before removal is retired even after reselecting the owner", async () =>
    (await api("open", {id:removed.id})).delivery === "stale");
  assert.deepEqual(steering(SessionManager.open(sessionFile)), []);

  const callsBeforeDraft = diagnosisCalls;
  const draft = await draftFor("removed-scope", removed.id);
  await read("removed-scope");
  await eventsLink();
  await browser("wait", "--text", "Rule Review");
  await browser("click", ".supervisor-rows > li:first-child .supervisor-event-heading");
  await browser("wait", "--text", "Draft ready");
  assert.equal(diagnosisCalls, callsBeforeDraft + 1);
  await settingsLink();
  await browser("wait", "--text", "Available in the personal model registry");
  await browser("select", 'select[name="effort"]', "inherit");
  await catalogClick("Save personal defaults", effective("effort", "Inherited · unset in catalog"));
  assert.equal((await peerClient.role()).effort, null);
  await catalogClick("Restore bundled model and effort", effective("model", bundled.model));
  const restored = await peerClient.role();
  assert.deepEqual([restored.model, restored.effort, restored.instructions], [bundled.model, bundled.effort, bundled.instructions]);
  await browser("click", ".supervisor-record summary");
  const personalInstructions = "Review the current acceptance criterion before proposing a change.";
  await browser("fill", ".supervisor-record textarea", personalInstructions);
  const instructionsAre = value => `document.querySelector('.supervisor-record textarea')?.value.trim() === ${JSON.stringify(value)} && !document.querySelector('.supervisor-record').open`;
  await catalogClick("Save personal instructions", instructionsAre(personalInstructions));
  assert.equal((await peerClient.role()).instructions.trim(), personalInstructions);
  await browser("click", ".supervisor-record summary");
  await catalogClick("Restore bundled instructions", instructionsAre(bundled.instructions.trim()));
  assert.equal((await peerClient.role()).instructions, bundled.instructions);

  await open(other, "/settings");
  await enabled(false);
  await recording(false);
  await settingsLink();
  assert.equal(await checked("#supervisor-scope-review"), "false");
  process.env.PI_CODING_AGENT_DIR = otherDir;
  const foreign = await headless(otherDir);
  assert.match(await foreign.review(), /scenario is disabled/);
  process.env.PI_CODING_AGENT_DIR = ownerDir;

  await open(web, "/supervisor/pending");
  await browser("wait", "--text", "Send steering · Repeated-read stall");
  await browser("find", "role", "link", "click", "--name", "Send steering · Repeated-read stall", "--exact");
  await browser("wait", "--text", "Inspect the build state.");
  assert.deepEqual(steering(SessionManager.open(sessionFile)), []);
  await browser("find", "role", "button", "click", "--name", "Edit & send", "--exact");
  const approved = "Check the current build stage.\nKeep the original scope.";
  await browser("fill", ".supervisor-confirmation textarea", approved);
  const beforeRestart = (await api("events", scope)).cursor;
  const lost = once(daemon, "exit");
  const clickSend = `Array.from(document.querySelectorAll('button')).find(button => button.textContent === 'Send to session').click()`;
  await browser("eval", `window.steerRace = new BroadcastChannel('steer-race'); steerRace.onmessage = () => ${clickSend}`);
  await browser("tab", "new", "--label", "steering-race", new URL(`/supervisor?review=${draft.id}#${web.token}`, web.url).href);
  await browser("wait", "--text", "Inspect the build state.");
  await browser("find", "role", "button", "click", "--name", "Edit & send", "--exact");
  await browser("fill", ".supervisor-confirmation textarea", approved);
  await browser("eval", `new BroadcastChannel('steer-race').postMessage(true); ${clickSend}`);
  assert.deepEqual(await lost, [null, "SIGKILL"]);
  await browser("tab", "close", "steering-race");
  assert.ok(existsSync(droppedReceipt));
  const [appended] = steering(SessionManager.open(sessionFile));
  assert.equal(appended?.content, approved);
  assert.equal(readFileSync(droppedReceipt, "utf8"), appended.id);
  await startRuntime();
  await waitFor("the exact receipt after daemon restart", async () => (await api("open", {id:draft.id})).receipt?.entryId === appended.id);
  await browser("find", "role", "button", "click", "--name", "Refresh", "--exact");
  await browser("wait", "--text", "Recipient receipt");
  const catchUp = await api("events", {...scope, after:beforeRestart});
  assert.deepEqual(catchUp.events.map(event => event.reviewId), [draft.id]);
  assert.equal(catchUp.events[0].delivery.receipt.entryId, appended.id);
  assert.deepEqual((await api("events", {...scope, after:catchUp.cursor})).events, []);
  assert.deepEqual(steering(SessionManager.open(sessionFile)).map(entry => entry.content), [approved]);
  assert.deepEqual(steering(peerManager), []);
  await settingsLink();
  await setScope("all");

  const recoveryText = "Restart the build observer";
  const verifyText = "Check that the observer reports the current stage";
  await owner.tool("supervisor_followup", {action:"accept", recovery:recoveryText, verification:verifyText});
  const {commitments:[commitment]} = await api("recovery-list", scope);
  assert.equal(commitment.action, recoveryText);
  manager.appendMessage({role:"toolResult", toolCallId:"restart-observer", toolName:"fixture_restart", content:[{type:"text", text:"Restarted"}], isError:false, timestamp:Date.now()});
  await owner.tool("supervisor_followup", {action:"attempt", id:commitment.id, toolCallId:"restart-observer", observation:"Observer restarted"});
  const target = {repository:"fixtures/project", pullRequest:42};
  const head = "a9".repeat(20), nextHead = "c5".repeat(20);
  const now = Date.now(), url = "https://github.com/fixtures/project";
  const operationId = "fixture-delivery-watch", token = "fixture-token", taskId = "fixture-task";
  const watchOwner = {...scope, kind:"parent-session"};
  const capture = captureDeliveryWatch(ownerDir, {operationId, owner:watchOwner, branchIds:manager.getBranch().map(entry => entry.id),
    repo:target.repository, pr:target.pullRequest, outcome:{id:outcome, doneWhen:[criterion]},
    outcomeTimestamp:manager.getEntry(outcome).timestamp, supervisorSessionFile:sessionFile, backgroundPolicy:null}, now);
  assert.ok(capture, "the watcher binds to the current owner and Outcome");
  const output = JSON.stringify({outcome:"DEQUEUED", terminal:true, reason:"checks-failed",
    pr:{readable:true, state:"OPEN", headRefOid:head, url:`${url}/pull/42`}, queue:{readable:true, queued:false},
    batchPr:{readable:true, number:315, url:`${url}/pull/315`}, supervisorEvidence:{version:1, source:"mergify-current-provider-exit",
      headSha:head, initialHeadSha:head, admissionId:"mergify-1", queuedAtMs:now, dequeuedAtMs:now, observedAtMs:now,
      commentUrl:`${url}/pull/42#issuecomment-1`, finalBatch:{number:315, headSha:"b".repeat(40), failedJobs:[{name:"Build", url:`${url}/actions/runs/1/job/1`}]}}});
  const stdout = join(root, "watch-stdout");
  writeFileSync(stdout, output);
  consumeDeliveryWatchTerminal(ownerDir, {recordReview() { assert.fail("One dequeue must not generate a review"); }},
    {operationId, owner:watchOwner, launchToken:token, taskId}, capture, {token, launch:{operationId}, terminal:true, logs:{stdout},
      result:{kind:"process", attestedBy:"runner", status:"failed", exitCode:4, timedOut:false, signal:null, token, taskId,
        stdoutDiscardedBytes:0, stdoutBytes:Buffer.byteLength(output), startedAt:now, endedAt:now}}, now);
  const watcher = join(ownerDir, "skills", "mergify", "scripts");
  mkdirSync(watcher, {recursive:true});
  writeFileSync(join(watcher, "watch-pr-delivery.mjs"), "");
  const headFile = join(root, "provider-head");
  writeFileSync(headFile, head);
  writeFileSync(join(watcher, "observe-supervisor-delivery.mjs"), `
    import {readFileSync} from 'node:fs';
    if (JSON.stringify(process.argv.slice(2)) !== '["--repo","fixtures/project","--pr","42","--json"]') process.exit(1);
    console.log(JSON.stringify({head:readFileSync(${JSON.stringify(headFile)}, 'utf8'), state:'open-unqueued', observedAtMs:Date.now()}));
  `);
  const ownerEvents = "/supervisor/events?" + new URLSearchParams(scope);
  await open(web, ownerEvents);
  await browser("wait", "--text", recoveryText);
  await browser("find", "text", `Attempted · ${recoveryText}`, "click", "--exact");
  await browser("wait", "--text", verifyText);
  await browser("wait", "--text", "Observer restarted · Tool result restart-observer");
  await browser("find", "role", "button", "click", "--name", "Schedule reminder", "--exact");
  await browser("wait", "--text", "Recovery reminder scheduled.");
  await browser("wait", "--text", head);
  await browser("wait", "--text", criterion);
  await browser("wait", "--text", `${target.repository}#${target.pullRequest}`);
  const evidence = `${url}/actions/runs/22/job/22`;
  const recordProgress = async () => {
    await browser("fill", 'input[type="url"]', evidence);
    await browser("find", "role", "button", "click", "--name", "Record verified progress", "--exact");
  };
  writeFileSync(headFile, nextHead);
  await recordProgress();
  await browser("wait", "--text", "The bound PR head or active Outcome changed");
  assert.equal((await api("progress-open", scope)).verified, undefined);
  writeFileSync(headFile, head);
  await recordProgress();
  await browser("wait", "--text", "Verified PR progress recorded.");
  await browser("wait", "--text", evidence);
  if (captures1085) await browser("screenshot", join(captures1085, "1085-owner-events.png"), "--full");
  assert.equal((await api("progress-open", scope)).verified.evidenceUrl, evidence);
  await browser("set", "viewport", "390", "844");
  assert.equal(await browser("eval", "document.documentElement.scrollWidth === innerWidth"), "true");
  if (captures1085) await browser("screenshot", join(captures1085, "1085-owner-events-mobile.png"), "--full");
  await browser("set", "viewport", "1280", "900");
  manager.appendCustomEntry(OUTCOME_ENTRY, {version:1, outcome:{objective:"Check the build", doneWhen:["A different criterion"], status:"active"}});
  await recordProgress();
  await browser("wait", "--text", "The bound PR head or active Outcome changed");
  assert.equal(await api("progress-open", scope), null);

  await stopRuntime();
  await startRuntime();
  const foreignScope = {...scope, sessionId:peerManager.getSessionId()};
  const ids = Array.from({length:17}, (_, index) => `reconnect-${index}`);
  const history = openStore({path:join(ownerDir, "operation-coordinator.sqlite")});
  try {
    for (const [ownerScope, eventIds] of [[scope, ids], [foreignScope, ["peer-queued"]]]) {
      for (const id of eventIds) history.supervisorEvents().record(ownerScope, {
        id, trigger:"healthy-wait", at:1, branch:"older-branch", outcome:"older-outcome", outcomeRevision:"older-revision",
        settingsRevision:"older-setting", evidenceRevision:id, evidence:"An earlier wait", timing:"Registered wait",
        gate:{source:"Rule", result:"skip", reason:"Registered wait"},
      });
    }
  } finally { history.close(); }
  assert.match((await api("events", scope)).coverage, /disconnected/);
  for (const id of ids) assert.equal((await api("event-review", {...scope, eventId:id})).requested, true);
  assert.equal((await api("event-review", {...foreignScope, eventId:"peer-queued"})).requested, true);
  const restarted = await headless(ownerDir, SessionManager.open(sessionFile));
  assert.match(await restarted.review(), /No completed review/);
  const readRequests = async () => (await api("events", scope)).events.filter(row => ids.includes(row.id));
  await waitFor("all 17 requests to reach a diagnosis after reconnection", async () => {
    const rows = await readRequests();
    return rows.length === ids.length && rows.every(row => !row.requested && row.diagnosis === "Historical evidence is outside the current stall scope");
  }, 5000).catch(async error => {
    t.diagnostic(`Still queued after reattachment: ${(await readRequests()).filter(row => row.requested).map(row => row.id).join(", ")}`);
    throw error;
  });
  assert.equal((await api("event-detail", {...foreignScope, eventId:"peer-queued"})).requested, true);
  assert.deepEqual(steering(SessionManager.open(sessionFile)).map(entry => entry.content), [approved]);
  const restartedWeb = await consoleServer(t, ownerDir);
  await open(restartedWeb, "/settings");
  await enabled(true);
  await recording(true);
  await settingsLink();
  for (const scenario of scenarioInputs) assert.equal(await checked("#supervisor-" + scenario), "true");
  if (captures) await browser("screenshot", join(captures, "1083-supervisor-settings.png"), "--full");
  await browser("set", "viewport", "390", "844");
  if (captures) await browser("screenshot", join(captures, "1083-supervisor-settings-mobile.png"), "--full");
  const overflow = await browser("eval", `JSON.stringify({width:innerWidth, scroll:document.documentElement.scrollWidth,
    overflow:[...document.querySelectorAll('main *')].filter(el => el.getBoundingClientRect().right > innerWidth + 1).map(el => el.tagName + '.' + el.className)})`);
  const metrics = JSON.parse(JSON.parse(overflow));
  assert.equal(metrics.scroll, metrics.width, overflow);
});
