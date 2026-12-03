import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { WebSocket } from "ws";
import { registerLocalSessions } from "../lib/local-session-terminal.mjs";
import { startPromptWeb } from "../lib/prompt-web.mjs";

async function until(get) {
  for (let n = 0; n < 250; n++) {
    const value = get();
    if (value) return value;
    await delay(10);
  }
  assert.fail("Timed out waiting for the local session connection");
}

function terminal(t, dir, name) {
  const events = new Map(), sent = [];
  let reads = 0, line = name;
  const tui = {terminal:{columns:80,rows:24},extractCursorPosition(){return null;},doRender(){},
    getScreenLines(){reads++; return [line];},handleInput(key){sent.push(key);line+=key;this.doRender();}};
  registerLocalSessions({ on(event, cb) { events.set(event, cb); }, sendUserMessage(text) { sent.push(text); } }, dir);
  events.get("session_start")({}, { mode: "tui", hasUI: true, cwd: dir, isIdle: () => true,
    ui:{setWidget(_id,factory){factory?.(tui);}}, sessionManager: {
    getSessionName: () => name, getBranch: () => { reads++; return [{ message: { role: "user", content: name } }]; }
  } });
  t.after(() => events.get("session_shutdown")());
  return { render(text) {line=text;tui.doRender();}, sent, reads: () => reads };
}

async function viewer(t, web, focus) {
  const url = new URL(web.url), frames = [];
  const ws = new WebSocket("ws://" + url.host + "/local-viewer", { origin: url.origin });
  ws.on("message", data => frames.push(JSON.parse(data)));
  await once(ws, "open");
  const send = msg => ws.send(JSON.stringify(msg));
  send({ token: web.token, focus });
  t.after(() => ws.terminate());
  return { frames, send, ws };
}

for (const others of [1, 16]) test(`last tab releases sessions; updating one terminal with ${others} unrelated terminals`, async t => {
  const dir = mkdtempSync(join(tmpdir(), "pbh-live-"));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  const original = process.env.PI_HARNESS_WEB_UI;
  process.env.PI_HARNESS_WEB_UI = "1";
  t.after(() => { if (original === undefined) delete process.env.PI_HARNESS_WEB_UI; else process.env.PI_HARNESS_WEB_UI = original; });
  const web = await startPromptWeb(dir);
  const owner = terminal(t, dir, "owner");
  const markers = () => readdirSync(join(dir, "web-local-sessions")).filter(x => x.endsWith(".json"));
  assert.deepEqual(markers(), []);
  const list = await viewer(t, web, "list");
  const row = await until(() => list.frames.find(f => f.row?.name === "owner"));
  const detail = await viewer(t, web, row.row.id);
  await until(() => detail.frames.some(f => f.type === "tui"));
  const unrelated = Array.from({ length: others }, (_, i) => terminal(t, dir, String(i)));
  await until(() => list.frames.filter(f => f.type === "row").length === others + 1);
  const before = owner.reads(), frames = detail.frames.length;
  owner.render("edited at terminal");
  await until(() => detail.frames.length === frames + 1);
  assert.equal(owner.reads() - before, 1);
  assert.ok(unrelated.every(peer => peer.reads() === 0));
  detail.send({ type: "input", data: "from the browser" });
  await until(() => detail.frames.some(f => f.screen?.lines.includes("edited at terminalfrom the browser")));
  assert.deepEqual(owner.sent, ["from the browser"]);
  assert.ok(unrelated.every(peer => peer.sent.length === 0));
  list.ws.close(); await once(list.ws, "close");
  assert.equal(markers().length, 1);
  detail.ws.close(); await once(detail.ws, "close");
  await until(() => markers().length === 0);
  const again = await viewer(t, web, "list");
  await until(() => again.frames.some(f => f.row?.name === "owner"));
  again.ws.close(); await once(again.ws, "close");
  await until(() => markers().length === 0);
  web.close();
});
