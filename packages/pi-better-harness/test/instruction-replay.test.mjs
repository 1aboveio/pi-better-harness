import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { InMemoryCredentialStore, InMemoryModelsStore } from "@earendil-works/pi-ai";
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager, VERSION } from "@earendil-works/pi-coding-agent";
import { registerNativeInstructionRecording } from "pi-better-subagents/native-instruction-recording.mjs";
import { createExperiments } from "../lib/experiments.mjs";
import { createInstructionReplay, instructionArtifactScorer, instructionRevisionDigest } from "../lib/instruction-replay.mjs";
import { checkpoint } from "../lib/prompt-task.mjs";
import { begin, end } from "../lib/prompt-revisions.mjs";

const model = { provider: "fixture", id: "decision" };
const append = (manager, message) => (manager.appendMessage({ ...message, timestamp: Date.now() }), manager.getLeafEntry());
const tool = (name, properties, required = Object.keys(properties)) => ({ name, description: `${name} test fixture`,
  parameters: { type: "object", properties, required } });
const string = { type: "string" };
const read = tool("read", { path: string });
const call = (name, args) => ({ id: "fixture-call", type: "function", function: { name, arguments: JSON.stringify(args) } });

async function fixture(t, respond) {
  const root = await mkdtemp(join(tmpdir(), "instruction-replay-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const workspace = join(root, "source");
  await mkdir(workspace);
  const manager = SessionManager.inMemory(workspace);
  manager.appendModelChange(model.provider, model.id);
  manager.appendThinkingLevelChange("off");
  const requests = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const payload = JSON.parse(Buffer.concat(chunks));
    requests.push(payload);
    const answer = respond(payload);
    const deltas = typeof answer === "string" ? [{ role: "assistant", content: answer }]
      : Array.isArray(answer) ? answer : [{ tool_calls: [{ index: 0, ...answer }] }];
    const chunksOut = deltas.map((delta, index) => {
      const finish = index === deltas.length - 1 ? (typeof answer === "string" ? "stop" : "tool_calls") : null;
      return `data: ${JSON.stringify({ id: "fixture", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
    });
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(chunksOut.join("") + "data: [DONE]\n\n");
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const revisions = new Map();
  const opened = { manager, workspace, projectRoot: workspace, agentDirectory: join(root, "prior-agent") };
  async function createModelRuntime(_controls, signal, agentDir = root) {
    const runtime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), refreshOnCreate: false,
      modelsPath: join(agentDir, "models.json"), modelsStore: new InMemoryModelsStore(), signal });
    runtime.registerProvider(model.provider, { api: "openai-completions", apiKey: "fixture", baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
      models: [{ id: model.id, name: "Fixture", reasoning: false, input: ["text"], contextWindow: 8192, maxTokens: 512,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }] });
    return runtime;
  }
  const adapters = createInstructionReplay({ openSource: async () => opened, openCheckpoint: async () => opened.checkpoint,
    readRevision: async value => revisions.get(value.revision), createModelRuntime });
  const experiments = createExperiments({ directory: root, scope: "fixture", ...adapters, scorer: instructionArtifactScorer });
  const revision = (id, content) => {
    const revision = instructionRevisionDigest(content);
    revisions.set(revision, content);
    return { id, revision };
  };
  const source = (entry, leaf = entry) => ({ scope: "fixture", sessionId: opened.manager.getSessionId(), branchId: leaf.id,
    entryId: entry.id, cutoff: entry.timestamp });
  async function spec(level, entry, change, tools = { mode: "none", names: [] }) {
    const dataset = await experiments.saveDataset({ name: "One native point", cases: [{ id: "decision", taskGroup: "task", split: "holdout", source: source(entry) }] });
    return { dataset, target: "instruction", level, change, samples: 1,
      controls: { model, effort: "off", piVersion: VERSION, settings: { id: "fixture", revision: "1" }, resources: [], tools },
      budget: { wallTimeMs: 5000, modelCallsPerArm: level === "request" ? 1 : 6, toolCallsPerArm: tools.names.length ? 4 : 0 } };
  }
  return { root, workspace, opened, manager, experiments, source, spec, revision, requests, revisions, createModelRuntime };
}

const projectText = (path, text) => `<project_instructions path="${path}">\n${text}\n</project_instructions>`;

test("Request changes one retained AGENTS.md decision without running tools", async t => {
  const f = await fixture(t, payload => payload.messages[0].content.includes("Ask for confirmation")
    ? "May I read notes.txt?" : call("read", { path: "notes.txt" }));
  const path = join(f.workspace, "AGENTS.md");
  const before = "Read the notes immediately.";
  await writeFile(path, "A newer unrelated working copy");
  append(f.manager, { role: "user", content: "Review the notes." });
  const point = append(f.manager, { role: "system", content: "", sections: { preamble: "Fixture",
    project_context: projectText(path, before) }, toolsAdded: [read] });
  const agents = { kind: "agents-md", scope: "project", path, before };
  const spec = await f.spec("request", point, { kind: agents.kind, scope: agents.scope,
    baseline: f.revision("baseline", { ...agents, after: before }),
    candidate: f.revision("candidate", { ...agents, after: "Ask for confirmation before reading notes." }) });
  const run = await f.experiments.run(spec);
  const [{ baseline, candidate }] = run.cases[0].samples;
  assert.equal(run.cases[0].reconstruction.fidelity, "reconstructed");
  assert.equal(baseline.status, "completed", baseline.reason);
  assert.equal(candidate.status, "completed", candidate.reason);
  assert.deepEqual(baseline.output.decision.calls, [{ name: "read", args: { path: "notes.txt" } }]);
  assert.equal(candidate.output.decision.text, "May I read notes.txt?");
  assert.equal(run.summary.toolCalls, 0);
  assert.equal(f.requests.length, 2);
  for (const payload of f.requests) {
    assert.equal(payload.tools[0].function.name, "read");
    assert.doesNotMatch(JSON.stringify(payload), /newer unrelated working copy/);
  }
});

function assistant(manager, content, stopReason = "stop") {
  return append(manager, { role: "assistant", content: typeof content === "string" ? [{ type: "text", text: content }] : content,
    stopReason, api: "openai-completions", provider: model.provider, model: model.id,
    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } });
}

function change(f, values, after) {
  return { kind: values.kind, ...(values.scope && { scope: values.scope }),
    baseline: f.revision("baseline", { ...values, after: values.before }), candidate: f.revision("candidate", { ...values, after }) };
}

test("Replay opens a persisted SDK session and preserves its loaded bytes after the file is removed", async t => {
  const f = await fixture(t, payload => payload.messages[0].content.includes("NEW PROJECT RULE") ? "New decision" : "Original decision");
  const { workspace: cwd, agentDirectory: agentDir } = f.opened;
  const path = join(cwd, "AGENTS.md");
  const sessions = join(f.root, "sessions");
  await mkdir(agentDir);
  await writeFile(path, "RETAINED PROJECT RULE");
  const settingsManager = SettingsManager.inMemory({ retry: { enabled: false }, compaction: { enabled: false } });
  settingsManager.setProjectTrusted?.(true);
  const resourceLoader = new DefaultResourceLoader({ cwd, agentDir, settingsManager, noExtensions: true, noSkills: true,
    noPromptTemplates: true, noThemes: true, extensionFactories: [{ name: "record", factory: registerNativeInstructionRecording }] });
  await resourceLoader.reload();
  const modelRuntime = await f.createModelRuntime(undefined, undefined, agentDir);
  const manager = SessionManager.create(cwd, sessions);
  manager.appendModelChange(model.provider, model.id);
  manager.appendThinkingLevelChange("off");
  const { session } = await createAgentSession({ cwd, agentDir, settingsManager, resourceLoader, modelRuntime, sessionManager: manager,
    model: modelRuntime.getModel(model.provider, model.id), thinkingLevel: "off", tools: [] });
  try {
    await session.bindExtensions({});
    await session.prompt("Choose an action.");
    assert.equal(session.getLastAssistantText(), "Original decision");
  } finally { await session.dispose(); }
  await rm(path);
  const file = manager.getSessionFile();
  const original = await readFile(file, "utf8");
  f.opened.manager = SessionManager.open(file, sessions);
  const selected = f.opened.manager.getLeafEntry();
  const nativeBranch = f.opened.manager.getBranch();
  const spec = await f.spec("request", selected, change(f, { kind: "agents-md", scope: "project", path, before: "RETAINED PROJECT RULE" }, "NEW PROJECT RULE"));
  if (!nativeBranch.some(entry => entry.type === "message" && entry.message.role === "system")) {
    const incomplete = await f.experiments.run(spec);
    assert.ok(incomplete.cases[0].reconstruction.gaps.some(gap => gap.endsWith("tool-declarations-unavailable")),
      JSON.stringify(incomplete.cases[0].reconstruction));
    f.opened.verifiedRequest = { workspace: cwd, sessionId: f.opened.manager.getSessionId(), branchId: selected.id,
      entryId: selected.parentId, captureId: "observed-original", systemPrompt: f.requests[0].messages[0].content, tools: [] };
  }
  const run = await f.experiments.run(spec);
  assert.equal(run.status, "completed", JSON.stringify(run.cases[0]));
  assert.equal(run.cases[0].reconstruction.fidelity, "reconstructed");
  assert.equal(run.cases[0].reconstruction.historical.output.text, "Original decision");
  assert.equal(f.requests[1].messages[0].content, f.requests[0].messages[0].content);
  assert.equal(f.requests[2].messages[0].content, f.requests[0].messages[0].content.replace("RETAINED PROJECT RULE", "NEW PROJECT RULE"));
  assert.equal(await readFile(file, "utf8"), original);
});

test("Context runs native Pi with matching evidence and stops at unsupported divergence", async t => {
  const f = await fixture(t, payload => {
    const last = payload.messages.at(-1);
    if (last.role === "tool") return "Read: " + last.content;
    return call("read", { path: payload.messages[0].content.includes("USE DIFFERENT FILE") ? "missing.txt" : "notes.txt" });
  });
  const values = { kind: "system-addendum", before: "READ THE NOTES" };
  append(f.manager, { role: "user", content: "Collect notes." });
  append(f.manager, { role: "system", content: "", sections: { preamble: "Fixture", addendum: values.before }, toolsAdded: [read] });
  assistant(f.manager, [{ type: "toolCall", id: "historical-read", name: "read", arguments: { path: "notes.txt" } }], "toolUse");
  append(f.manager, { role: "toolResult", toolCallId: "historical-read", toolName: "read", isError: false,
    content: [{ type: "text", text: "Retained early notes" }] });
  assistant(f.manager, "Historical response to the first turn");
  append(f.manager, { role: "user", content: "Check the notes again." });
  const selected = assistant(f.manager, "Previously checked.");
  const future = append(f.manager, { role: "user", content: "A later private correction" });
  const spec = await f.spec("context", selected, change(f, values, "USE DIFFERENT FILE"), { mode: "recorded", names: ["read"] });
  spec.dataset = await f.experiments.saveDataset({ name: "Branched Context", cases: [{ id: "decision", taskGroup: "task", split: "holdout",
    source: f.source(selected, future) }] });
  const run = await f.experiments.run(spec);
  const { baseline, candidate } = run.cases[0].samples[0];
  assert.equal(baseline.status, "completed", baseline.reason);
  assert.equal(baseline.output.turns[0].replies.at(-1).text, "Read: Retained early notes");
  assert.equal(candidate.status, "partial", candidate.reason);
  assert.match(candidate.reason, /recorded result available at the cutoff/);
  assert.equal(candidate.usage.modelCalls, 1);
  assert.equal(run.cases[0].reconstruction.historical.output.text, "Previously checked.");
  assert.ok(f.requests.every(payload => !/Previously checked|private correction/.test(JSON.stringify(payload))));
});

test("Session restores separate workspaces, scores artifacts independently and fences later inputs and writes", async t => {
  let outside;
  const f = await fixture(t, payload => {
    const last = payload.messages.at(-1);
    if (last.role === "tool") return "Both checks pass.";
    const candidate = payload.messages[0].content.includes("CANDIDATE RULE");
    const text = typeof last.content === "string" ? last.content : last.content.map(part => part.text).join("");
    if (text === "Choose the action.") return candidate ? "Changed action." : "Original action.";
    if (text === "Apply the choice.") return call("write", { path: outside ?? "result.txt", content: candidate ? "wanted" : "incorrect" });
    return "Unexpected fixture request.";
  });
  const git = (...args) => execFileSync("git", ["-C", f.workspace, ...args], { stdio: "pipe" });
  git("init");
  await writeFile(join(f.workspace, "result.txt"), "original");
  const exterior = join(f.root, "outside.txt");
  await writeFile(exterior, "outside sentinel");
  git("add", "result.txt");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-m", "initial");
  await writeFile(join(f.workspace, "result.txt"), "dirty start");
  const snapshot = await checkpoint(f.workspace, { turns: 2, required: ["result.txt"], checks: [{ path: "result.txt", equals: "wanted" }] });
  t.after(snapshot.dispose);
  f.opened.checkpoint = snapshot;
  const values = { kind: "role", before: "BASELINE ROLE" };
  append(f.manager, { role: "user", content: "Choose the action." });
  append(f.manager, { role: "system", content: "", sections: { preamble: values.before }, toolsAdded: [tool("write", { path: string, content: string })] });
  assistant(f.manager, "Original action.");
  append(f.manager, { role: "user", content: "Apply the choice." });
  const selected = assistant(f.manager, "The original task concluded.");
  const spec = await f.spec("session", selected, change(f, values, "CANDIDATE RULE"), { mode: "isolated", names: ["write"] });
  spec.rubric = await f.experiments.saveRubric({ name: "Independent file check", review: { reviewer: "fixture reviewer", revision: "1" },
    expectations: [{ caseId: "decision", criteria: { files: [{ path: "result.txt", equals: "wanted" }] }, source: "Reviewed task acceptance", evidence: [] }] });
  const divergent = await f.experiments.run(spec);
  const first = divergent.cases[0].samples[0];
  assert.equal(first.baseline.status, "completed", JSON.stringify(first.baseline));
  assert.equal(first.candidate.status, "partial", first.candidate.reason);
  assert.match(first.candidate.reason, /next user input depends/);
  assert.equal(first.candidate.output.turns.length, 1);
  assert.equal(first.score.status, "unscorable");

  f.opened.checkpoint = { ...snapshot, spec: { ...snapshot.spec, independentTurns: [2] } };
  const run = await f.experiments.run(spec);
  const { baseline, candidate, score } = run.cases[0].samples[0];
  assert.equal(baseline.status, "completed", baseline.reason);
  assert.equal(candidate.status, "completed", candidate.reason);
  assert.deepEqual([score.baseline, score.candidate], ["fail", "pass"]);
  assert.equal(run.summary.improved, 1);
  assert.deepEqual(baseline.output.diff, [{ path: "result.txt", before: "dirty start", after: "incorrect" }]);
  assert.deepEqual(candidate.output.diff, [{ path: "result.txt", before: "dirty start", after: "wanted" }]);
  assert.equal(await readFile(join(f.workspace, "result.txt"), "utf8"), "dirty start");
  assert.equal((await f.experiments.repeat(divergent.id)).cases[0].reconstruction.fidelity, "incomplete");

  outside = exterior;
  const blocked = await f.experiments.run(spec);
  for (const arm of [blocked.cases[0].samples[0].baseline, blocked.cases[0].samples[0].candidate]) {
    assert.equal(arm.status, "partial", arm.reason);
    assert.match(arm.reason, /outside restored regular files/);
    assert.deepEqual(arm.output.diff, []);
  }
  assert.equal(await readFile(exterior, "utf8"), "outside sentinel");
  assert.ok(f.requests.every(payload => !/Reviewed task acceptance|original task concluded/.test(JSON.stringify(payload))));
});

async function pinWorkspace(t, f, turns, files) {
  const git = (...args) => execFileSync("git", ["-C", f.workspace, ...args], { stdio: "pipe" });
  git("init");
  const checks = [];
  for (const [path, content] of Object.entries(files)) {
    await writeFile(join(f.workspace, path), content);
    checks.push({ path, equals: content });
  }
  git("add", ".");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-m", "initial");
  const snapshot = await checkpoint(f.workspace, { turns, required: [], checks });
  t.after(snapshot.dispose);
  f.opened.checkpoint = snapshot;
}

test("Session reads the pinned skill through equivalent workspace paths and fences unrelated paths", async t => {
  let requestedPath;
  const f = await fixture(t, payload => {
    const last = payload.messages.at(-1);
    return last.role === "tool" ? last.content : call("read", { path: requestedPath });
  });
  await pinWorkspace(t, f, 1, { "SKILL.md": "original skill", "other.md": "original skill" });
  await writeFile(join(f.root, "SKILL.md"), "outside skill");
  const path = join(f.workspace, "SKILL.md");
  append(f.manager, { role: "user", content: "Read the skill." });
  append(f.manager, { role: "system", content: "", sections: { preamble: "Fixture" }, toolsAdded: [read] });
  const selected = assistant(f.manager, "Read the original skill.");
  const spec = await f.spec("session", selected, change(f, { kind: "skill-content", path, before: "original skill" }, "candidate skill"),
    { mode: "isolated", names: ["read"] });

  for (requestedPath of ["SKILL.md", "./SKILL.md", path, "./other.md"]) {
    const { baseline, candidate } = (await f.experiments.run(spec)).cases[0].samples[0];
    assert.equal(baseline.status, "completed", baseline.reason);
    assert.equal(candidate.status, "completed", candidate.reason);
    assert.equal(baseline.output.turns[0].replies.at(-1).text, "original skill", requestedPath);
    assert.equal(candidate.output.turns[0].replies.at(-1).text, requestedPath === "./other.md" ? "original skill" : "candidate skill", requestedPath);
  }

  requestedPath = "../SKILL.md";
  const { candidate } = (await f.experiments.run(spec)).cases[0].samples[0];
  assert.equal(candidate.status, "partial");
  assert.match(candidate.reason, /outside restored regular files/);
  assert.equal(candidate.usage.modelCalls, 1);
  assert.equal(await readFile(path, "utf8"), "original skill");
});

test("Session withholds a dependent input when the same text and write change order", async t => {
  const announcement = "I will write now.";
  const followup = "Did you announce the write first?";
  const args = { path: "result.txt", content: "ok" };
  const f = await fixture(t, payload => {
    const last = payload.messages.at(-1);
    if (last.role === "tool") return "Done.";
    const text = typeof last.content === "string" ? last.content : last.content.map(part => part.text).join("");
    if (text === followup) return "I announced the write first.";
    const announced = { content: announcement };
    const write = { tool_calls: [{ index: 0, ...call("write", args) }] };
    return payload.messages[0].content.includes("WRITE FIRST") ? [write, announced] : [announced, write];
  });
  await pinWorkspace(t, f, 2, { "result.txt": "start" });
  const values = { kind: "role", before: "ANNOUNCE FIRST" };
  append(f.manager, { role: "user", content: "Announce and write." });
  append(f.manager, { role: "system", content: "", sections: { preamble: values.before },
    toolsAdded: [tool("write", { path: string, content: string })] });
  assistant(f.manager, [{ type: "text", text: "I will " }, { type: "text", text: "write now." },
    { type: "toolCall", id: "historical-write", name: "write", arguments: args }], "toolUse");
  append(f.manager, { role: "toolResult", toolCallId: "historical-write", toolName: "write", isError: false,
    content: [{ type: "text", text: "Wrote 2 bytes to result.txt" }] });
  assistant(f.manager, "Done.");
  append(f.manager, { role: "user", content: followup });
  const selected = assistant(f.manager, "I announced the write first.");

  const spec = await f.spec("session", selected, change(f, values, "WRITE FIRST"), { mode: "isolated", names: ["write"] });
  const { baseline, candidate } = (await f.experiments.run(spec)).cases[0].samples[0];
  assert.equal(baseline.status, "completed", baseline.reason);
  assert.equal(candidate.status, "partial", candidate.reason);
  assert.match(candidate.reason, /next user input depends/);
  assert.equal(candidate.output.turns.length, 1);
  assert.equal(candidate.output.turns[0].replies[0].text, announcement);
  assert.deepEqual(candidate.output.turns[0].tools, baseline.output.turns[0].tools);
  const followupRequests = f.requests.filter(payload => JSON.stringify(payload.messages.at(-1)).includes(followup));
  assert.equal(followupRequests.length, 1);
  assert.match(followupRequests[0].messages[0].content, /ANNOUNCE FIRST/);
});

test("Request changes only the selected source, distinguishes skill selection and content, and refuses stale evidence", async t => {
  const f = await fixture(t, () => "Observed");
  const project = join(f.workspace, "root");
  const directory = join(project, "src");
  const manager = SessionManager.inMemory(directory);
  Object.assign(f.opened, { manager, workspace: directory, projectRoot: project });
  manager.appendModelChange(model.provider, model.id);
  manager.appendThinkingLevelChange("off");
  const globalPath = join(f.opened.agentDirectory, "AGENTS.md");
  const projectPath = join(project, "AGENTS.md");
  const directoryPath = join(directory, "AGENTS.md");
  const skill = join(project, "skills", "fixture", "SKILL.md");
  const skillText = (description, body) => `---\nname: fixture\ndescription: ${description}\n---\n${body}`;
  const oldSkill = skillText("Old skill description", "ORIGINAL SKILL BODY");
  const newSkill = skillText("New skill description", "NEW SKILL BODY");
  const descriptor = `  <skill>\n    <name>fixture</name>\n    <description>Old skill description</description>\n    <location>${skill}</location>\n  </skill>`;
  const addendum = `Leave this neighbor alone.\n\n${begin}\nHARNESS BEFORE\n${end}`;
  append(manager, { role: "user", content: "Use the available instructions." });
  const retained = append(manager, { role: "system", content: "", sections: { preamble: "ROLE BEFORE",
    model_instructions: "<model_instructions>\nMODEL BEFORE\n</model_instructions>", addendum,
    project_context: [projectText(globalPath, "GLOBAL BEFORE"), projectText(projectPath, "PROJECT BEFORE"), projectText(directoryPath, "DIRECTORY BEFORE")].join("\n\n"),
    skills: `<available_skills>\n${descriptor}\n</available_skills>` }, toolsAdded: [read] });
  assistant(manager, [{ type: "toolCall", id: "loaded-skill", name: "read", arguments: { path: skill } }], "toolUse");
  const loaded = append(manager, { role: "toolResult", toolCallId: "loaded-skill", toolName: "read", isError: false,
    content: [{ type: "text", text: oldSkill }] });

  async function at(entry, values, after) {
    const spec = await f.spec("request", entry, change(f, values, after));
    spec.dataset = await f.experiments.saveDataset({ name: "Retained source", cases: [{ id: "decision", taskGroup: "task", split: "holdout",
      source: f.source(entry) }] });
    return spec;
  }
  for (const [kind, before, after, extras] of [
    ["model-template", "MODEL BEFORE", "MODEL AFTER", {}],
    ["harness", "HARNESS BEFORE", "HARNESS AFTER", {}],
    ["system-addendum", addendum, "Different effective addendum", {}],
    ["role", "ROLE BEFORE", "ROLE AFTER", {}],
    ["agents-md", "GLOBAL BEFORE", "GLOBAL AFTER", { scope: "global", path: globalPath }],
    ["agents-md", "PROJECT BEFORE", "PROJECT AFTER", { scope: "project", path: projectPath }],
    ["agents-md", "DIRECTORY BEFORE", "DIRECTORY AFTER", { scope: "directory", path: directoryPath }],
    ["skill-selection", oldSkill, newSkill, { path: skill }],
  ]) {
    const run = await f.experiments.run(await at(retained, { kind, before, ...extras }, after));
    assert.equal(run.status, "completed", JSON.stringify(run.cases[0].samples));
    const [baseline, candidate] = f.requests.slice(-2).map(payload => payload.messages[0].content);
    const [oldText, newText] = kind === "skill-selection" ? ["Old skill description", "New skill description"] : [before, after];
    assert.ok(baseline.includes(oldText), kind);
    assert.equal(candidate, baseline.replace(oldText, newText), kind);
    assert.ok(!candidate.includes("NEW SKILL BODY"));
  }

  const loadedChange = { kind: "skill-content", path: skill, before: oldSkill };
  const loadedSpec = await at(loaded, loadedChange, newSkill);
  assert.equal((await f.experiments.run(loadedSpec)).status, "completed");
  const [baseline, candidate] = f.requests.slice(-2);
  assert.equal(candidate.messages[0].content, baseline.messages[0].content);
  assert.equal(candidate.messages.at(-1).content, newSkill);
  const count = f.requests.length;
  const missing = await f.experiments.run(await at(retained, loadedChange, newSkill));
  assert.match(missing.cases[0].samples[0].candidate.reason, /not retained as loaded/);
  const stale = await f.experiments.run(await at(retained, { kind: "agents-md", scope: "project", path: projectPath, before: "STALE PROJECT" }, "New text"));
  assert.match(stale.cases[0].samples[0].candidate.reason, /differ from the historical load/);
  f.revisions.delete(loadedSpec.change.candidate.revision);
  const deleted = await f.experiments.run(loadedSpec);
  assert.match(deleted.cases[0].samples[0].candidate.reason, /revision is unavailable or changed/);
  const differentFile = await at(retained, { kind: "agents-md", scope: "project", path: projectPath, before: "PROJECT BEFORE" }, "New text");
  differentFile.change.candidate = f.revision("other-file", { kind: "agents-md", scope: "project", path: globalPath,
    before: "GLOBAL BEFORE", after: "New text" });
  const mismatched = await f.experiments.run(differentFile);
  assert.match(mismatched.cases[0].samples[0].candidate.reason, /same retained Instruction source/);
  assert.equal(f.requests.length, count);

  const noHistory = append(SessionManager.inMemory(directory), { role: "user", content: "No recorded instructions" });
  const absent = await f.experiments.run(await at(noHistory, loadedChange, newSkill));
  assert.equal(absent.cases[0].reconstruction.fidelity, "incomplete");
  assert.ok(absent.cases[0].reconstruction.gaps.includes("branch-entry-unavailable"));
  assert.equal(absent.summary.modelCalls, 0);
});
