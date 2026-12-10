import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import test from "node:test";
import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { reconstructNativeInstructions } from "../lib/native-instruction-evidence.mjs";
import { installCatalog } from "../../../scripts/sync-codex-model-prompts.mjs";
import register from "../lib/codex-model-prompt.mjs";
import { shareSession, startPromptWeb } from "../lib/prompt-web.mjs";

const assets = fileURLToPath(new URL("../lib/codex-models/", import.meta.url));
const snapshot = JSON.parse(readFileSync(join(assets, "catalog.json")));
const models = snapshot.releases[snapshot.active].models;
const idA = Object.keys(models)[0];
const idB = Object.keys(models).find(id => models[id] !== models[idA]);
const body = id => readFileSync(join(assets, "texts", models[id] + ".md"), "utf8");
const sha = text => createHash("sha256").update(text).digest("hex");

test("Web viewer reads the selected official bytes and contacts only the selected shared session", async t => {
  const dir = temp(t);
  const previous = process.env.PI_HARNESS_WEB_UI;
  process.env.PI_HARNESS_WEB_UI = "1";
  t.after(() => { if (previous === undefined) delete process.env.PI_HARNESS_WEB_UI; else process.env.PI_HARNESS_WEB_UI = previous; });
  const web = await startPromptWeb(dir);
  t.after(() => web.close());
  const origin = new URL(web.url).origin;
  const api = async args => {
    const res = await fetch(origin + "/api", {
      method: "POST",
      headers: { origin, authorization: "Bearer " + web.token, "content-type": "application/json" },
      body: JSON.stringify(args),
    });
    const data = await res.json();
    if (!res.ok) throw Error(data.error);
    return data.result;
  };
  const expected = { tag:snapshot.active, model:idB, commit:snapshot.releases[snapshot.active].commit, sha256:models[idB], text:body(idB) };
  const calls = [];
  const peer = await shareSession(dir, "Pinned session", { run: args => {
    calls.push(args.action);
    assert.equal(args.action, "codex_session_template");
    return { ...expected, model:"openai/" + idB };
  } });
  t.after(() => peer.close());
  const idle = await shareSession(dir, "Idle session", { run: ({action}) => {
    calls.push("idle:" + action);
    return null;
  } });
  t.after(() => idle.close());
  const catalog = await api({ action:"codex_template_catalog" });
  assert.equal(catalog.enabled, false);
  assert.equal(await api({action:"set_codex_templates", enabled:true}), true);
  assert.equal((await api({action:"codex_template_catalog"})).enabled, true);
  assert.equal(JSON.parse(readFileSync(join(dir,"settings.json"))).piBetterHarness.openaiModelInstructionTemplate, true);
  await assert.rejects(api({action:"set_codex_templates", enabled:"false"}), /boolean/);
  await api({action:"set_codex_templates", enabled:false});
  const pinnedId = catalog.sessions.find(s => s.name === "Pinned session").id;
  const idleId = catalog.sessions.find(s => s.name === "Idle session").id;
  assert.ok(catalog.releases.some(r => r.tag === snapshot.active && r.models.includes(idB)));
  assert.deepEqual(await api({action:"codex_template", tag:snapshot.active, model:idB}), expected);
  for (const [tag, model] of [["__proto__", idA],[snapshot.active,"constructor"],[snapshot.active,"../LICENSE"]]) {
    await assert.rejects(api({action:"codex_template", tag, model}), /Unknown Codex/);
  }
  assert.deepEqual(calls, []);
  assert.deepEqual(await api({action:"codex_template", session:pinnedId}), { ...expected, model:"openai/" + idB });
  assert.deepEqual(calls, ["codex_session_template"]);
  assert.equal(await api({action:"codex_template", session:idleId}), null);
  await assert.rejects(api({action:"codex_template", session:"../other"}), /disconnected/);
  if (process.env.PI_CONSOLE_BROWSER_ACCEPTANCE !== "1") return;
  const config = join(dir, "browser.json");
  writeFileSync(config, "{}");
  const browser = async (...args) => (await promisify(execFile)("agent-browser", ["--config",config,"--session","codex-view-" + process.pid,...args], {timeout:30000})).stdout.trim();
  try {
    await browser("open", origin + "/prompts/templates#" + web.token);
    await browser("wait", "--fn", "!document.querySelector('#template-result').hidden");
    await browser("check", "#template-enabled");
    await browser("wait", "--text", "Applies on the next prompt.");
    assert.equal((await api({action:"codex_template_catalog"})).enabled, true);
    await browser("reload");
    await browser("wait", "--fn", "document.querySelector('#template-enabled').checked");
    await browser("select", "#template-model", idB);
    await browser("wait", "--text", models[idB]);
    assert.equal(sha(JSON.parse(await browser("eval", "document.querySelector('#template-text').textContent"))), models[idB]);
    await browser("select", "#template-source", pinnedId);
    await browser("wait", "--text", "openai/" + idB);
    assert.equal(await browser("eval", "document.querySelector('#template-model-label').hidden"), "true");
    await browser("select", "#template-source", idleId);
    await browser("wait", "--text", "This session has no active Codex model template.");
    assert.equal(await browser("eval", "document.querySelector('#template-text').textContent.length"), "0");
    await browser("select", "#template-source", snapshot.active);
    await browser("click",'[data-view="edit"]');
    await browser("wait","#editor textarea");
    await browser("fill","#editor textarea","Keep this unsaved draft");
    await browser("click",'[data-view="templates"]');
    await browser("wait", "--fn", "!document.querySelector('#template-result').hidden");
    await browser("click",'[data-view="edit"]');
    assert.equal(await browser("get","value","#editor textarea"), "Keep this unsaved draft");
  } finally { await browser("close"); }
});

function temp(t) {
  const dir = mkdtempSync(join(tmpdir(), "official-codex-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function useAgentDir(t, dir) {
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  t.after(() => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
  });
}

test("import is byte-exact, repeatable, retains history and does not publish a failed update", t => {
  const dir = temp(t);
  const row = (slug, text) => ({ slug, model_messages: { instructions_template: text } });
  const original = { models: [row("a", "one\r\n\n"), row("removed", "two")] };
  const index = () => readFileSync(join(dir, "catalog.json"), "utf8");
  installCatalog(dir, "rust-v1.0.0", "a".repeat(40), original);
  const first = index();
  installCatalog(dir, "rust-v1.0.0", "a".repeat(40), original);
  assert.equal(index(), first);
  assert.equal(readFileSync(join(dir, "texts", sha("one\r\n\n") + ".md"), "utf8"), "one\r\n\n");
  assert.throws(() => installCatalog(dir, "rust-v1.0.1", "b".repeat(40), { models: [{}] }));
  assert.equal(index(), first);
  installCatalog(dir, "rust-v1.0.1", "b".repeat(40), { models: [row("a", "changed"), row("added", "new")] });
  const second = JSON.parse(index());
  assert.deepEqual(second.releases["rust-v1.0.0"], JSON.parse(first).releases["rust-v1.0.0"]);
  assert.deepEqual(second.releases[second.active].models, { a: sha("changed"), added: sha("new") });
  for (const release of Object.values(snapshot.releases)) for (const digest of new Set(Object.values(release.models))) {
    assert.equal(sha(readFileSync(join(assets, "texts", digest + ".md"))), digest);
  }
});

test("named section keeps unrelated sections and chooses the exact provider and model", t => {
  const dir = temp(t);
  useAgentDir(t, dir);
  const handlers = {};
  const inspect = register({ on: (name, callback) => { handlers[name] = callback; }, appendEntry() {} });
  const sections = { existing: "Keep me" };
  function select(provider, id) {
    handlers.before_agent_start({ systemPromptOptions: { sections } }, { model: { provider, id } });
    assert.equal(sections.existing, "Keep me");
    return sections.model_instructions;
  }
  assert.equal(select("openai", idA), undefined);
  writeFileSync(join(dir, "settings.json"), JSON.stringify({ piBetterHarness: { openaiModelInstructionTemplate: true } }));
  assert.equal(select("openai", idA), body(idA));
  assert.equal(inspect().sha256, models[idA]);
  assert.ok(!Object.hasOwn(inspect(), "text"));
  assert.equal(inspect({ includeText: true }).text, body(idA));
  assert.equal(select("openai-codex", idB), body(idB));
  assert.equal(inspect({ includeText: true }).model, "openai-codex/" + idB);
  assert.equal(select("unrelated", idA), undefined);
  assert.equal(inspect(), null);
  assert.equal(inspect({ includeText: true }), null);
  assert.equal(select("openai-codex", idB), body(idB));
  writeFileSync(join(dir, "settings.json"), JSON.stringify({ piBetterHarness: { openaiModelInstructionTemplate: false } }));
  assert.equal(select("openai-codex", idB), undefined);
  assert.equal(inspect({ includeText: true }), null);
});

test("recorded Pi requests use the official text through switch, compact, resume and fork", async t => {
  const dir = temp(t);
  useAgentDir(t, dir);
  const requests = [];
  const server = createServer(async (req, res) => {
    const data = [];
    for await (const bytes of req) data.push(bytes);
    requests.push(JSON.parse(Buffer.concat(data)));
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    const chunk = { id: "fixture", choices: [{ index: 0, delta: { role: "assistant", content: "Recorded." }, finish_reason: "stop" }] };
    res.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const oldHome = process.env.CODEX_HOME;
  process.env.CODEX_HOME = dir;
  t.after(() => { if (oldHome === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = oldHome; });
  writeFileSync(join(dir, "models_cache.json"), JSON.stringify({ models: [{ slug: idA, model_messages: { instructions_template: "LOCAL_CACHE_TRAP" } }] }));
  writeFileSync(join(dir, "AGENTS.md"), "Preserve Pi native context.");
  const ids = [idA, idB, "unknown-fixture"];
  const modelsPath = join(dir, "models.json");
  writeFileSync(modelsPath, JSON.stringify({ providers: { openai: { baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    api: "openai-completions", apiKey: "local-test", models: ids.map(id => ({ id, name: id })) } } }));
  const runtime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), refreshOnCreate: false, modelsPath, modelsStorePath: join(dir, "store.json") });
  const settings = SettingsManager.inMemory({ retry: { enabled: false }, compaction: { enabled: false, keepRecentTokens: 24 } });
  async function open(manager, id, child = false) {
    const path = child ? "../extensions/codex-model-prompt/index.ts" : "../extensions/harness-instructions/index.ts";
    const loader = new DefaultResourceLoader({ cwd: dir, agentDir: dir, settingsManager: settings, noExtensions: true, noSkills: true,
      noThemes: true, noPromptTemplates: true, additionalExtensionPaths: [fileURLToPath(new URL(path, import.meta.url))] });
    await loader.reload();
    const { session } = await createAgentSession({ cwd: dir, agentDir: dir, resourceLoader: loader, settingsManager: settings,
      sessionManager: manager, modelRuntime: runtime, model: runtime.getModel("openai", id) });
    t.after(() => session.dispose());
    await session.bindExtensions({ mode: "print", onError: e => assert.fail(e.error.message) });
    return session;
  }
  async function check(session, id) {
    const before = requests.length;
    await session.prompt("A local request boundary check.");
    assert.equal(requests.length, before + 1, session.messages.at(-1)?.errorMessage);
    const prompt = requests.at(-1).messages[0].content;
    assert.ok(prompt.includes("Preserve Pi native context."));
    assert.ok(!prompt.includes("LOCAL_CACHE_TRAP"));
    for (const known of [idA, idB]) assert.equal(prompt.split(body(known)).length - 1, Number(known === id));
  }
  const preference = enabled => writeFileSync(join(dir, "settings.json"),
    JSON.stringify({ piBetterHarness: { openaiModelInstructionTemplate: enabled } }));
  const manager = SessionManager.create(dir, dir);
  const session = await open(manager, idA);
  await check(session, undefined);
  preference(true);
  await check(session, idA);
  const evidenceAtLeaf = () => {
    const entryId = manager.getLeafId();
    return reconstructNativeInstructions(manager, { workspace: dir, sessionId: manager.getSessionId(), branchId: entryId, entryId });
  };
  const official = evidenceAtLeaf().sections.find(section => section.name === "model_instructions");
  if (manager.getBranch().some(entry => entry.type === "message" && entry.message.role === "system")) {
    assert.match(official?.text, /<model_instructions>/);
    assert.equal(official.revision?.tag, snapshot.active);
  }
  const first = requests.at(-1).messages[0].content;
  await check(session, idA);
  assert.equal(requests.at(-1).messages[0].content, first);
  await session.setModel(runtime.getModel("openai", "unknown-fixture"));
  await check(session, undefined);
  await session.setModel(runtime.getModel("openai", idB));
  await check(session, idB);
  await session.compact();
  if (official) assert.equal(evidenceAtLeaf().sections.find(section => section.name === "model_instructions")?.revision?.tag, official.revision.tag);
  await check(session, idB);
  const path = manager.getSessionFile();
  await check(await open(SessionManager.open(path), idB), idB);
  const worker = await open(SessionManager.forkFrom(path, dir, dir), idB, true);
  await check(worker, idB);
  preference(false);
  await check(session, undefined);
  await check(worker, undefined);
  preference(true);
  await check(session, idB);
  await check(worker, idB);
});
