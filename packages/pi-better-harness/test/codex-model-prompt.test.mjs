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
import { deliverBackgroundTasksPrompt } from "../../pi-better-background-tasks/src/prompt.ts";
import { reconstructNativeInstructions } from "../lib/native-instruction-evidence.mjs";
import { changeReport, installCatalog } from "../../../scripts/sync-codex-model-prompts.mjs";
import register, { readCodexTemplate } from "../lib/codex-model-prompt.mjs";
import { shareSession, startPromptWeb } from "../lib/prompt-web.mjs";

const assets = fileURLToPath(new URL("../lib/codex-models/", import.meta.url));
const snapshot = JSON.parse(readFileSync(join(assets, "catalog.json")));
const models = snapshot.releases[snapshot.active].models;
const astra = "gpt-6.3-astra";
const idA = Object.hasOwn(models, astra) ? astra : Object.keys(models)[0];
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

test("release-only changes and reordering leave the active snapshot untouched", t => {
  const dir = temp(t);
  const rows = ["one", "two"].map(slug => ({ slug, model_messages: { instructions_template: slug } }));
  installCatalog(dir, "rust-v1.0.0", "a".repeat(40), { models: rows });
  const index = () => readFileSync(join(dir, "catalog.json"), "utf8");
  const original = index();
  assert.equal(installCatalog(dir, "rust-v1.1.0", "b".repeat(40), { models: rows.reverse() }), undefined);
  assert.equal(index(), original);
  assert.throws(() => installCatalog(dir, "rust-v1.0.0", "c".repeat(40), { models: rows }), /pinned release changed/);
  const removal = installCatalog(dir, "rust-v1.2.0", "d".repeat(40), { models: rows.slice(1) });
  assert.deepEqual(removal.changes.map(c => c.slug), ["two"]);
});

test("notification groups identical updates across releases and shows per-model differences", t => {
  const row = (slug, instructions_template) => ({ slug, model_messages: { instructions_template } });
  function compare(version, word) {
    const dir = temp(t);
    installCatalog(dir, "rust-v1.0.0", "a".repeat(40), { models: [row("a", "# Tools\nold\n"), row("b", "same")] });
    const update = installCatalog(dir, version, "b".repeat(40), { models: [row("c", "same"), row("a", `# Tools\n${word}\n`)] });
    return { ...changeReport(dir, update), key: update.key };
  }
  const { key, summary, patch } = compare("rust-v1.1.0", "new");
  assert.equal(key, compare("rust-v1.2.0", "new").key);
  assert.notEqual(key, compare("rust-v1.2.0", "changed").key);
  assert.match(summary, /`a` \| Updated \| 0 \| Tools/);
  assert.match(summary, /`b` \| Removed \| -4/);
  assert.match(summary, /`c` \| Added \| \+4/);
  assert.match(patch, /Model: a\n[^]*-old\n\+new\n/);
  assert.match(patch, /Model: b\n[^]*-same\n[^]*Model: c\n[^]*\+same\n/);
});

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

test("the pinned Astra template preserves the upstream bytes and Pi guidance on older hosts", () => {
  const upstream = readCodexTemplate("rust-v0.177.3", astra);
  assert.equal(upstream.commit, "58a34cdec07973026e933ce8ee6d436df11d22b9");
  assert.equal(sha(upstream.text), "6e6fec53f844610a8e2283eb363f6796ac96ae04a6ac9cdbaab04edc1b968655");

  const handlers = {};
  register({ on: (name, callback) => { handlers[name] = callback; }, appendEntry() {} }, () => true);
  handlers.session_start({ reason: "resume" }, { sessionManager: { getBranch: () => [{
    type: "custom", customType: "pi-better-harness:official-codex-release", data: { tag: upstream.tag },
  }] } });
  const result = handlers.before_agent_start({ systemPrompt: "Pi base" }, { model: { provider: "openai-codex", id: astra } });
  assert.ok(result.systemPrompt.startsWith(`Pi base\n\n<model_instructions>\n${upstream.text}\n</model_instructions>`));
  assert.match(result.systemPrompt, /<model_instructions_pi_scope>[\s\S]*permission, and approval rules[\s\S]*completion-notification guidance[\s\S]*Do not sleep or poll in the foreground/);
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
  let forcedPrompt;
  async function open(manager, id, child = false) {
    const path = child ? "../extensions/codex-model-prompt/index.ts" : "../extensions/harness-instructions/index.ts";
    const loader = new DefaultResourceLoader({ cwd: dir, agentDir: dir, settingsManager: settings, noExtensions: true, noSkills: true,
      noThemes: true, noPromptTemplates: true, additionalExtensionPaths: [fileURLToPath(new URL(path, import.meta.url))],
      extensionFactories: [pi => pi.on("before_agent_start", event => forcedPrompt
        ? { systemPrompt: forcedPrompt }
        : deliverBackgroundTasksPrompt(event))] });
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
    assert.ok(prompt.includes("Background tasks: never wait in the foreground."));
    assert.ok(!prompt.includes("LOCAL_CACHE_TRAP"));
    for (const known of [idA, idB]) assert.equal(prompt.split(body(known)).length - 1, Number(known === id));
    assert.equal(prompt.includes("<model_instructions_pi_scope>"), id === astra);
    return requests.at(-1);
  }
  const preference = enabled => writeFileSync(join(dir, "settings.json"),
    JSON.stringify({ piBetterHarness: { openaiModelInstructionTemplate: enabled } }));
  const disabledSession = await open(SessionManager.create(dir, dir), idA);
  const disabled = await check(disabledSession, undefined);
  preference(true);
  const manager = SessionManager.create(dir, dir);
  const session = await open(manager, idA);
  const enabled = await check(session, idA);
  assert.equal(enabled.model, idA);
  assert.deepEqual(enabled.tools, disabled.tools);
  if (idA === astra && snapshot.active === "rust-v0.177.3") {
    const prompt = enabled.messages[0].content;
    for (const guidance of [
      "explain your reasoning and approach",
      "evaluate the feedback on its merits",
      "Work through any blockers",
      "meaningfully improve, complete, or verify the requested result",
      "brief commentary update roughly every 60 seconds",
      "Leave out irrelevant background, internal deliberations",
    ]) assert.ok(prompt.includes(guidance), guidance);
    assert.ok(!prompt.includes("You are now in persistent mode"));
    assert.ok(!prompt.includes("24-hour time budget"));
    assert.ok(!prompt.includes("## Confirmation Behavior Guidelines"));
  }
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

  if (idA === astra) {
    const pinnedManager = SessionManager.create(dir, dir);
    const pinEntry = "pi-better-harness:official-codex-release";
    pinnedManager.appendCustomEntry(pinEntry, { tag: "rust-v0.173.0" });
    const pinned = await open(pinnedManager, astra);
    await check(pinned, undefined);
    assert.equal(pinnedManager.getBranch().findLast(entry => entry.customType === pinEntry).data.tag, "rust-v0.173.0");
    await pinned.reload();
    await check(pinned, astra);

    await session.setModel(runtime.getModel("openai", astra));
    forcedPrompt = "Pi custom system prompt.";
    await session.prompt("Check the forced system prompt.");
    assert.equal(requests.at(-1).messages[0].content, forcedPrompt);
    forcedPrompt = undefined;
    await check(session, astra);
  }
});
