import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { installCatalog } from "../../../scripts/sync-codex-model-prompts.mjs";
import register from "../lib/codex-model-prompt.mjs";

const assets = fileURLToPath(new URL("../lib/codex-models/", import.meta.url));
const snapshot = JSON.parse(readFileSync(join(assets, "catalog.json")));
const models = snapshot.releases[snapshot.active].models;
const idA = Object.keys(models)[0];
const idB = Object.keys(models).find(id => models[id] !== models[idA]);
const body = id => readFileSync(join(assets, "texts", models[id] + ".md"), "utf8");
const sha = text => createHash("sha256").update(text).digest("hex");

function temp(t) {
  const dir = mkdtempSync(join(tmpdir(), "official-codex-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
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

test("named section keeps unrelated sections and chooses the exact provider and model", () => {
  const handlers = {};
  const inspect = register({ on: (name, callback) => { handlers[name] = callback; }, appendEntry() {} });
  function select(provider, id) {
    const sections = { existing: "Keep me" };
    handlers.before_agent_start({ systemPromptOptions: { sections } }, { model: { provider, id } });
    assert.equal(sections.existing, "Keep me");
    return sections.codex_model_instructions;
  }
  assert.equal(select("openai", idA), body(idA));
  assert.equal(inspect().sha256, models[idA]);
  assert.equal(select("openai-codex", idB), body(idB));
  assert.equal(select("unrelated", idA), undefined);
  assert.equal(inspect(), null);
});

test("recorded Pi requests use the official text through switch, compact, resume and fork", async t => {
  const dir = temp(t);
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
  const manager = SessionManager.create(dir, dir);
  const session = await open(manager, idA);
  await check(session, idA);
  const first = requests.at(-1).messages[0].content;
  await check(session, idA);
  assert.equal(requests.at(-1).messages[0].content, first);
  await session.setModel(runtime.getModel("openai", "unknown-fixture"));
  await check(session, undefined);
  await session.setModel(runtime.getModel("openai", idB));
  await check(session, idB);
  await session.compact();
  await check(session, idB);
  const path = manager.getSessionFile();
  await check(await open(SessionManager.open(path), idB), idB);
  await check(await open(SessionManager.forkFrom(path, dir, dir), idB, true), idB);
});
