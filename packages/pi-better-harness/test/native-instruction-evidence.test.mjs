import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { nativeInstructionEntry, registerNativeInstructionRecording } from "pi-better-subagents/native-instruction-recording.mjs";
import { reconstructNativeInstructions } from "../lib/native-instruction-evidence.mjs";

test("Pi records loaded instructions in order across reload and prompt overrides", async t => {
  const root = await mkdtemp(join(tmpdir(), "native-instructions-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const agentDir = join(root, "agent");
  const cwd = join(root, "project");
  await Promise.all([mkdir(agentDir), mkdir(cwd)]);
  const global = join(agentDir, "AGENTS.md");
  const project = join(cwd, "AGENTS.md");
  const addendum = join(agentDir, "APPEND_SYSTEM.md");
  await Promise.all([writeFile(global, "GLOBAL ONE"), writeFile(project, "PROJECT ONE"), writeFile(addendum, "HARNESS ONE")]);

  const prompts = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    prompts.push(JSON.parse(Buffer.concat(chunks)).messages[0].content);
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    const completion = { id: "fixture", choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: "stop" }] };
    res.end(`data: ${JSON.stringify(completion)}\n\ndata: [DONE]\n\n`);
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const modelRuntime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), refreshOnCreate: false,
    modelsPath: join(agentDir, "models.json"), modelsStorePath: join(agentDir, "models-store.json") });
  modelRuntime.registerProvider("fixture", { api: "openai-completions", apiKey: "fixture", baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    models: [{ id: "local", name: "Local", reasoning: false, input: ["text"], contextWindow: 8192, maxTokens: 512,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }] });
  const settingsManager = SettingsManager.inMemory({ retry: { enabled: false }, compaction: { enabled: false } });
  settingsManager.setProjectTrusted?.(true);
  let forced;
  let extensionModelInstructions;
  let loaderReads = 0;
  const loader = new DefaultResourceLoader({ cwd, agentDir, settingsManager, noExtensions: true, noSkills: true,
    noPromptTemplates: true, noThemes: true, agentsFilesOverride: result => { loaderReads++; return result; },
    extensionFactories: [{ name: "evidence", factory: registerNativeInstructionRecording }, { name: "override", factory(pi) {
      pi.on("before_agent_start", event => {
        if (extensionModelInstructions && event.systemPromptOptions?.sections) {
          event.systemPromptOptions.sections.model_instructions = extensionModelInstructions;
        }
        return forced ? { systemPrompt: forced } : undefined;
      });
    } }] });
  await loader.reload();
  const sessions = join(root, "sessions");
  const manager = SessionManager.create(cwd, sessions);
  const { session } = await createAgentSession({ cwd, agentDir, settingsManager, resourceLoader: loader, modelRuntime,
    sessionManager: manager, model: modelRuntime.getModel("fixture", "local") });
  t.after(() => session.dispose());
  const errors = [];
  await session.bindExtensions({ onError: error => errors.push(error) });
  const countRecords = () => manager.getBranch().filter(entry => entry.type === "custom" && entry.customType === nativeInstructionEntry).length;
  const run = async text => {
    await session.prompt(text);
    assert.equal(session.getLastAssistantText(), "ok");
    return manager.getLeafId();
  };

  const before = await run("Before");
  const loadedOnce = loaderReads;
  await Promise.all([writeFile(addendum, "HARNESS TWO"), writeFile(project, "PROJECT TWO")]);
  const initialRecords = countRecords();
  for (let i = 0; i < 8; i++) await run("Unchanged " + i);
  assert.equal(countRecords(), initialRecords);
  assert.equal(loaderReads, loadedOnce);
  assert.deepEqual(prompts.slice(1), Array(8).fill(prompts[0]));

  await session.reload();
  manager.appendCustomEntry("test-cutoff", {});
  const reloaded = manager.getLeafId();
  manager.appendCustomEntry("pi-better-harness:official-codex-release", { tag: "rust-v0.173.0" });
  extensionModelInstructions = "Extension-authored instructions";
  const after = await run("After");
  forced = "An extension replaced the instructions.";
  const override = await run("Forced");
  const sensitive = "Bearer examplefixturetoken123456789";
  forced = sensitive;
  const omitted = await run("Sensitive");
  forced = undefined;
  const normal = await run("Restored");
  assert.deepEqual(errors, []);
  assert.equal(loaderReads, loadedOnce + 1);
  forced = "A temporary override before reload.";
  await run("Temporary override");
  await writeFile(project, "PROJECT THREE");
  await session.reload();
  manager.appendCustomEntry("test-cutoff", {});
  const terminal = manager.getLeafId();

  await Promise.all([global, project, addendum].map(path => rm(path)));
  const path = manager.getSessionFile();
  const originalLog = await readFile(path, "utf8");
  assert.ok(!originalLog.includes(sensitive));
  const loaded = SessionManager.open(path, sessions);
  const source = { workspace: cwd, sessionId: manager.getSessionId(), branchId: terminal };
  const evidence = entryId => reconstructNativeInstructions(loaded, { ...source, entryId });
  const text = result => result.sections.map(section => section.text).join("\n\n");
  const old = evidence(before);
  const changed = evidence(after);
  assert.equal(old.fidelity, "reconstructed");
  assert.equal(changed.fidelity, "reconstructed");
  assert.match(text(old), /HARNESS ONE[\s\S]*GLOBAL ONE[\s\S]*PROJECT ONE/);
  assert.match(text(changed), /HARNESS TWO[\s\S]*GLOBAL ONE[\s\S]*PROJECT TWO/);
  const atReload = evidence(reloaded);
  assert.equal(atReload.fidelity, "reconstructed");
  assert.match(text(atReload), /HARNESS TWO[\s\S]*GLOBAL ONE[\s\S]*PROJECT TWO/);
  assert.doesNotMatch(text(atReload), /PROJECT ONE|Extension-authored instructions/);
  const extensionSection = changed.sections.find(section => section.name === "model_instructions");
  if (prompts.at(-5).includes(extensionModelInstructions)) {
    assert.match(extensionSection?.text, /Extension-authored instructions/);
    assert.equal(extensionSection.revision, undefined);
  }
  assert.doesNotMatch(text(old), /HARNESS TWO|PROJECT TWO|replaced the instructions/);
  assert.deepEqual([old, changed, evidence(override), evidence(normal)].map(text),
    [prompts[0], prompts.at(-5), prompts.at(-4), prompts.at(-2)]);
  assert.match(text(evidence(terminal)), /HARNESS TWO[\s\S]*GLOBAL ONE[\s\S]*PROJECT THREE/);
  assert.doesNotMatch(text(evidence(terminal)), /PROJECT TWO|temporary override before reload/i);
  assert.equal(evidence(override).sections[0].boundary, "run");
  assert.ok(evidence(override).sections.every(section => loaded.getEntry(section.entryId)));
  assert.equal(evidence(omitted).fidelity, "incomplete");
  assert.equal(evidence(omitted).gaps[0].code, "system-prompt-credential");
  assert.equal(await readFile(path, "utf8"), originalLog);
});

test("reconstruction fences branch, time, compaction and scoped original captures", () => {
  const manager = SessionManager.inMemory("workspace");
  const append = (role, content, sections) => {
    manager.appendMessage({ role, content, sections, timestamp: Date.now() });
    return manager.getLeafId();
  };
  const oldUser = append("user", "Historical user message");
  const oldSystem = append("system", "", { preamble: "Initial", addendum: "Initial addendum" });
  const correction = append("system", "", { addendum: "Later addendum" });
  manager.branch(oldSystem);
  const other = append("system", "", { addendum: null, project_context: "On the other branch" });
  const source = { workspace: manager.getCwd(), sessionId: manager.getSessionId(), branchId: other };
  const use = (entryId, scope = source, capture) => reconstructNativeInstructions(manager, { ...scope, entryId }, capture);
  assert.equal(use(oldUser).gaps[0].code, "system-prompt-unavailable");
  assert.equal(use(correction).gaps[0].code, "entry-outside-branch");
  assert.equal(use(oldSystem, { ...source, workspace: "other" }).gaps[0].code, "session-scope-mismatch");
  assert.deepEqual(use(other).sections.map(section => [section.text, section.entryId]), [
    ["Initial", oldSystem], ["On the other branch", other],
  ]);
  const visited = [];
  const scoped = { getSessionId: () => source.sessionId, getCwd: () => source.workspace,
    getEntry(id) { visited.push(id); return manager.getEntry(id); } };
  reconstructNativeInstructions(scoped, { ...source, entryId: oldSystem });
  assert.deepEqual(visited, [other, oldSystem, oldUser]);
  assert.equal(reconstructNativeInstructions(manager, { ...source, at: 0 }).fidelity, "incomplete");
  assert.equal(reconstructNativeInstructions(manager, { ...source, entryId: other, at: 0 }).gaps[0].code, "entry-after-cutoff");
  assert.equal(reconstructNativeInstructions(manager, { ...source, at: Date.parse(manager.getEntry(other).timestamp) }).entryId, other);
  const capture = { ...source, entryId: other, captureId: "fixture", systemPrompt: "Verified original", tools: [] };
  assert.equal(use(oldSystem, source, capture).fidelity, "reconstructed");
  assert.equal(use(other, source, capture).fidelity, "exact");
  assert.equal(use(other, source, capture).sections[0].text, "Verified original");

  manager.appendCompaction("Summary", oldUser, 100);
  const compacted = manager.getLeafId();
  const checkpoint = manager.getEntry(compacted);
  const compactedSource = { ...source, branchId: compacted, entryId: compacted };
  if (checkpoint.systemMessage) {
    assert.deepEqual(reconstructNativeInstructions(manager, compactedSource).sections.map(section => section.text),
      ["Initial", "On the other branch"]);
  }
  const legacy = { getSessionId: () => source.sessionId, getCwd: () => source.workspace,
    getEntry: id => id === compacted ? { ...checkpoint, systemMessage: undefined } : manager.getEntry(id) };
  assert.equal(reconstructNativeInstructions(legacy, compactedSource).gaps[0].code, "compaction-system-checkpoint-unavailable");
  manager.appendCustomEntry(nativeInstructionEntry, { version: 1, mode: "forced", gap: "system-prompt-credential" });
  const redacted = manager.getLeafId();
  assert.equal(use(redacted, { ...source, branchId: redacted }).gaps[0].code, "system-prompt-credential");
});
