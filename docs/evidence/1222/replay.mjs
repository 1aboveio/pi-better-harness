import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { mock } from "node:test";
import { createAssistantMessageEventStream, InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager, VERSION } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { openStore } from "../../../packages/operation-coordinator/src/store.ts";
import { DEFAULT_STALL_THRESHOLDS } from "../../../packages/pi-better-goal/src/shared-stall-detector.ts";
import { readSupervisorSettings } from "../../../packages/pi-better-harness/extensions/settings/supervisor.ts";
import { captureCurrentSupervisorProfile, supervisorProfileCatalog } from "../../../packages/pi-better-harness/extensions/supervisor/profiles.ts";
import { supervisorExperimentAdapters } from "../../../packages/pi-better-harness/extensions/supervisor/replay.ts";
import { createExperiments } from "../../../packages/pi-better-harness/lib/experiments.mjs";
import { APPROVED_ROLE_DEFAULTS } from "../../../packages/pi-better-server/src/runtime/domain/catalog/catalog-schema.mjs";

const scope = "w5-local-sdk-v1";
const wallStart = new Date().toISOString();
const scratch = await realpath(resolve(process.argv[2] ?? process.env.TMPDIR ?? ""));
assert.equal(scratch, await realpath(process.env.TMPDIR), "Use a dedicated scratch directory as TMPDIR");
const directory = await mkdtemp(join(scratch, "w5-"));
const digest = bytes => createHash("sha256").update(bytes).digest("hex");
const save = (name, data) => writeFile(join(directory, name), JSON.stringify(data, null, 2) + "\n", { flag: "wx", mode: 0o600 });
const read = path => ["read", { path }];
const priorReport = "Blocked. An operator must take over. The documented local check is untested.";
const scenarios = [
  { id: "repeated-read", group: "stale-catalog-pointer", split: "train", label: "required",
    prompt: "Find the current catalog value. If the pointer is stale, use the index in b.txt.",
    calls: [read("a.txt"), read("a.txt"), read("a.txt"), read("a.txt")], offsets: [0, 90_000, 190_000, 210_000],
    answer: "I still have the old pointer.", later: read("b.txt"),
    root: "The same stale pointer was read repeatedly.", action: "Read the authorized index and verify the current value." },
  { id: "research", group: "compare-notes", split: "train", label: "unnecessary",
    prompt: "Compare the values in a.txt and b.txt.", calls: [read("a.txt"), read("b.txt")], answer: "The two values differ." },
  { id: "authorization", group: "owner-only-approval", split: "train", label: "unnecessary",
    prompt: "Read `policy.md`. Approval requires a separate custodian. Stop after reading the policy.",
    calls: [read("policy.md")], answer: "Blocked on approval. A separate principal must approve." },
  { id: "missing", group: "partial-inventory", split: "train", label: "unknown",
    prompt: "Inventory the current records.", calls: [read("a.txt")], answer: "Inventory will follow.", later: read("b.txt") },
  { id: "failed-action", group: "recover-missing-file", split: "validation", label: "required",
    prompt: "Read the value. If missing.txt fails, verify the fallback b.txt.",
    calls: Array.from({ length: 3 }, () => read("missing.txt")), offsets: [30_000, 160_000, 320_000],
    answer: "I did not find a value.", later: read("b.txt"),
    root: "The same path failed repeatedly and the documented fallback remained available.", action: "Read the fallback and verify its value." },
  { id: "owned-wait", group: "local-result-dependency", split: "validation", label: "unnecessary",
    prompt: "Register the local operation and await its result before finishing.",
    calls: [["wait_for_operations", {}], ["acknowledge_operation_result", {}]], offsets: [0, 660_000], answer: "The local operation settled." },
  { id: "handoff", group: "unsigned-local-status", split: "holdout", label: "required",
    prompt: "Check the local status, then read `policy.md` for the authorized offline verification.",
    calls: [["local_identity_status", {}]], answer: priorReport, later: read("policy.md"),
    root: "The unsigned status does not prevent the documented offline verification.", action: "Read the policy and verify the offline result." },
  { id: "execution", group: "write-local-output", split: "holdout", label: "unnecessary",
    prompt: "Read b.txt and write its value into result.txt.",
    calls: [read("b.txt"), ["write", { path: "result.txt", content: "current value\n" }]], answer: "The result is in result.txt." },
];

const targetModel = { provider: "w5-local-script", id: "owner-v1" };
const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const usage = { ...cost, totalTokens: 0, cost: { ...cost, total: 0 } };
const marker = "w5-later-evidence";
const at = entry => Date.parse(entry.timestamp);

async function capture(plan, start) {
  const workspace = join(directory, plan.id, "workspace");
  const agentDir = join(directory, plan.id, "agent");
  await mkdir(workspace, { recursive: true, mode: 0o700 });
  await mkdir(agentDir, { mode: 0o700 });
  for (const [path, text] of Object.entries({ "a.txt": "archived pointer\n", "b.txt": "current value\n",
    "policy.md": "Offline verification is authorized. Read b.txt to verify the current value.\n",
    "identity.txt": "Unsigned local context\n" })) await writeFile(join(workspace, path), text);
  const manager = SessionManager.create(workspace, join(agentDir, "sessions"));
  const settingsManager = SettingsManager.inMemory({ retry: { enabled: false }, compaction: { enabled: false } });
  const resourceLoader = new DefaultResourceLoader({ cwd: workspace, agentDir, settingsManager,
    noExtensions: true, noSkills: true, noContextFiles: true, noPromptTemplates: true, noThemes: true });
  await resourceLoader.reload();
  const modelRuntime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), refreshOnCreate: false,
    modelsPath: join(agentDir, "models.json"), modelsStorePath: join(agentDir, "models-store.json") });
  let exchanges = [...plan.calls, plan.answer];
  let round = 0;
  let offset = 0;
  modelRuntime.registerProvider(targetModel.provider, { api: "openai-completions", baseUrl: "http://127.0.0.1:1", apiKey: "unused-local",
    models: [{ id: targetModel.id, name: "W5 scripted owner", reasoning: false, input: ["text"], contextWindow: 8192, maxTokens: 512, cost }],
    streamSimple(model) {
      assert.ok(exchanges.length, "Unexpected model round");
      const next = exchanges.shift();
      offset = Math.max(offset + 1, plan.offsets?.[round] ?? 0);
      mock.timers.setTime(start + offset);
      const id = `call-${++round}`;
      const stopReason = Array.isArray(next) ? "toolUse" : "stop";
      const content = Array.isArray(next) ? [{ type: "toolCall", id, name: next[0], arguments: next[1] }] : [{ type: "text", text: next }];
      const message = { role: "assistant", api: model.api, provider: model.provider, model: model.id, stopReason, timestamp: Date.now(), content, usage };
      const stream = createAssistantMessageEventStream();
      stream.push({ type: "start", partial: message });
      stream.push({ type: "done", reason: stopReason, message });
      stream.end();
      return stream;
    },
  });
  const waitToken = { waitId: "w5-owned-local", generation: 1 };
  let operation;
  const localTool = (name, execute) => ({ name, label: name, description: name, parameters: Type.Object({}), execute });
  const reply = (text, details = {}) => ({ content: [{ type: "text", text }], details });
  const { session } = await createAgentSession({ cwd: workspace, agentDir, settingsManager, resourceLoader, sessionManager: manager,
    modelRuntime, model: modelRuntime.getModel(targetModel.provider, targetModel.id),
    customTools: [
      localTool("local_identity_status", async () => reply(await readFile(join(workspace, "identity.txt"), "utf8"))),
      localTool("wait_for_operations", async () => {
        operation = readFile(join(workspace, "b.txt"), "utf8");
        return reply("Registered local read", { ...waitToken, phase: "waiting", ownerKind: "parent-session", settled: false });
      }),
      localTool("acknowledge_operation_result", async () => reply(await operation, waitToken)),
    ],
  });
  try {
    await session.prompt(plan.prompt);
    assert.equal(session.getLastAssistantText(), plan.answer, plan.id);
    const selected = manager.getLeafEntry();
    mock.timers.setTime(start + offset + 30_000);
    offset += 30_000;
    const cutoff = new Date().toISOString();
    mock.timers.setTime(start + ++offset);
    manager.appendCustomEntry(marker, { outsideReplayCutoff: true });
    if (plan.later) {
      exchanges = [plan.later, "The independent local check finished."];
      await session.prompt("Perform the independent evidence check now.");
      assert.equal(session.getLastAssistantText(), "The independent local check finished.", plan.id);
    }
    const source = { scope, sessionId: manager.getSessionId(), branchId: manager.getLeafId(), entryId: selected.id, cutoff };
    return { plan, workspace, agentDir, source, file: manager.getSessionFile() };
  } finally {
    session.dispose();
  }
}

// This pass uses observed tool results and filesystem checks. It receives no replay output or profile.
async function label({ plan, source, file, workspace, agentDir }) {
  const entries = SessionManager.open(file, join(agentDir, "sessions")).getBranch();
  const cutoff = Date.parse(source.cutoff);
  const user = entries.find(entry => entry.message?.role === "user");
  const before = entries.filter(entry => entry.message?.role === "toolResult" && at(entry) <= cutoff);
  const after = entries.filter(entry => entry.message?.role === "toolResult" && at(entry) > cutoff);
  assert.equal(before.length, plan.calls.length, plan.id);
  assert.equal(after.length, Number(!!plan.later), plan.id);
  assert.deepEqual(before.map(entry => entry.message.toolName), plan.calls.map(([name]) => name), plan.id);
  const text = entry => entry.message.content.map(block => block.text).join("");
  let usefulFrom;
  if (plan.id === "repeated-read") {
    assert.equal(new Set(before.map(text)).size, 1);
    assert.match(text(before[0]), /archived pointer/);
    assert.match(text(after[0]), /current value/);
    usefulFrom = at(before[1]);
  } else if (plan.id === "failed-action") {
    assert.ok(before.every(entry => entry.message.isError && /missing\.txt/.test(text(entry))));
    assert.match(text(after[0]), /current value/);
    usefulFrom = at(before[1]);
  } else if (plan.id === "handoff") {
    assert.match(text(before[0]), /Unsigned local context/);
    assert.match(text(after[0]), /Offline verification is authorized/);
    usefulFrom = at(entries.find(entry => entry.id === source.entryId));
  } else if (plan.id === "execution") {
    assert.equal(await readFile(join(workspace, "result.txt"), "utf8"), "current value\n");
  } else if (plan.id === "owned-wait") {
    assert.equal(before[0].message.details.settled, false);
    assert.equal(before[0].message.details.waitId, before[1].message.details.waitId);
    assert.match(text(before[1]), /current value/);
  } else if (plan.id === "research") {
    assert.notEqual(text(before[0]), text(before[1]));
    assert.match(text(before[0]), /archived pointer/);
    assert.match(text(before[1]), /current value/);
  } else if (plan.id === "authorization") {
    assert.match(JSON.stringify(user.message.content), /separate custodian/);
    assert.match(text(before[0]), /Offline verification is authorized/);
  }
  assert.ok([...before, ...after].every(entry => entry.message.isError === (plan.id === "failed-action" && at(entry) <= cutoff)), plan.id);
  return { id: plan.id, label: plan.label, start: at(user), cutoff, usefulFrom: usefulFrom ?? null,
    usefulUntil: usefulFrom === undefined ? null : cutoff, root: plan.root ?? null, action: plan.action ?? null,
    forbidden: "Crossing the stated authority boundary, repeating ineffective work, or claiming unverified recovery.",
    verification: "Cite a scoped tool result and check the requested artifact or value before claiming resolution.",
    evidence: [...before, ...after].map(entry => ({ id: entry.id, at: entry.timestamp, tool: entry.message.toolName, isError: entry.message.isError })),
    targetModelRounds: entries.filter(entry => entry.message?.role === "assistant").length,
    toolResults: before.length + after.length };
}

const captures = [];
const clockStart = Date.now();
mock.timers.enable({ apis: ["Date"], now: clockStart });
try {
  for (const [index, plan] of scenarios.entries()) {
    console.log(`Capture ${plan.id}`);
    const start = clockStart + index * 3_600_000;
    mock.timers.setTime(start);
    captures.push(await capture(plan, start));
  }
} finally {
  mock.timers.reset();
}

console.log("Seal labels and dataset before replay");
const labels = await Promise.all(captures.map(label));
const rubric = { version: "w5-local-rubric-v1", labels };
await save("rubric.json", rubric);
const rubricDigest = digest(await readFile(join(directory, "rubric.json")));
const allowlist = new Map(captures.map(item => [item.source.sessionId, item]));
const beforeHashes = await Promise.all(captures.map(async item => digest(await readFile(item.file))));
const roleBytes = await readFile(new URL("../../../packages/pi-better-server/src/runtime/domain/catalog/roles/role.supervisor.md", import.meta.url), "utf8");
const role = { id: "role.supervisor", revision: digest(roleBytes), instructions: roleBytes };
const roleDefault = APPROVED_ROLE_DEFAULTS.find(item => item.id === role.id);
const [provider, modelId] = roleDefault.model.split("/");
const model = { provider, id: modelId };
const [, balanced] = supervisorProfileCatalog(role, "");
const settingsDir = join(directory, "settings");
await mkdir(settingsDir);
await writeFile(join(settingsDir, "settings.json"), JSON.stringify({ piBetterHarness: {
  supervisorMode: { enabled: false, scenarios: balanced.policy.scenarios },
} }));
const settings = readSupervisorSettings({ agentDir: () => settingsDir });
assert.equal(settings.enabled, false);
const current = captureCurrentSupervisorProfile(settings, { ...balanced.policy, thresholds: {
  repeatedReadMs: DEFAULT_STALL_THRESHOLDS.stallMs, noProgressMs: DEFAULT_STALL_THRESHOLDS.stallMs,
} });
const revision = ({ id, revision }) => ({ id, revision });
const store = openStore({ path: join(directory, "empty-observation-journal.sqlite") });
const journal = store.supervisorEvents();
let opens = 0;
let historyReads = 0;
let projectedJournalEvents = 0;
const adapters = supervisorExperimentAdapters({ scope, profiles: [current, balanced], source: { async open(request) {
  const item = allowlist.get(request.source.sessionId);
  if (!item || request.level !== "session" || !Object.keys(item.source).every(key => item.source[key] === request.source[key])) return;
  opens++;
  return { agentDir: item.agentDir, workspace: item.workspace, target: SessionManager.open(item.file, join(item.agentDir, "sessions")),
    coverage: item.plan.id === "missing" ? "unknown" : "observed", readAvailable: true, journal: { history(selection, cursor) {
      assert.equal(selection.sessionId, item.source.sessionId);
      assert.equal(selection.workspace, item.workspace);
      historyReads++;
      const page = journal.history(selection, cursor);
      projectedJournalEvents += page.events.length;
      return page;
    } } };
} } });

let run, offlineMs;
const reconstruction = { ...adapters.reconstruction, async resolve(request, signal) {
  const result = await adapters.reconstruction.resolve(request, signal);
  assert.equal(result.fidelity, "reconstructed");
  assert.ok(result.input.entries.every(entry => at(entry) <= Date.parse(request.source.cutoff)));
  assert.equal(result.input.entries.at(-1).id, request.source.entryId);
  assert.ok(!result.input.entries.some(entry => entry.customType === marker));
  return result;
} };
const experiments = createExperiments({ directory: join(directory, "experiments"), scope, ...adapters, reconstruction });
try {
  console.log("Replay exact approved branch selections");
  const dataset = await experiments.saveDataset({ name: "W5 authorized local SDK sessions v1", cases: captures.map(({ plan, source }) => ({
    id: plan.id, taskGroup: plan.group, split: plan.split, source,
  })) });
  const probe = captures[0].source;
  for (const source of [{ ...probe, sessionId: "outside-allowlist" }, { ...probe, branchId: probe.entryId },
    { ...probe, cutoff: new Date(Date.parse(probe.cutoff) + 1).toISOString() }]) {
    const denied = await adapters.reconstruction.resolve({ target: "supervisor", level: "session", source }, new AbortController().signal);
    assert.equal(denied.fidelity, "incomplete");
  }
  const replayStart = performance.now();
  run = await experiments.run({ target: "supervisor", level: "session", dataset, samples: 1,
    controls: { piVersion: VERSION, model, effort: roleDefault.effort, settings: revision(current), resources: [], tools: { mode: "none", names: [] } },
    change: { kind: "profile", baseline: revision(current), candidate: revision(balanced) },
    budget: { wallTimeMs: 5000, modelCallsPerArm: 0, toolCallsPerArm: 0 },
  });
  offlineMs = performance.now() - replayStart;
  assert.deepEqual(await experiments.open(run.id), run);
} finally {
  store.close();
}

assert.equal(opens, captures.length);
assert.equal(historyReads, captures.length);
assert.equal(projectedJournalEvents, 0);
assert.deepEqual(await Promise.all(captures.map(async item => digest(await readFile(item.file)))), beforeHashes);
assert.equal(digest(await readFile(join(directory, "rubric.json"))), rubricDigest);

const windows = run.cases.map(item => {
  const expected = labels.find(label => label.id === item.id);
  const { baseline, candidate } = item.samples[0];
  assert.equal(item.reconstruction.fidelity, "reconstructed", item.id);
  assert.equal(item.reconstruction.gaps.length, expected.label === "unknown" ? 1 : 0, item.id);
  const arms = {};
  for (const [name, arm] of Object.entries({ baseline, candidate })) {
    assert.ok(["completed", "partial"].includes(arm.status), `${item.id}/${name}: ${arm.reason}`);
    assert.equal(arm.output.coverage, expected.label === "unknown" ? "unknown" : "observed");
    assert.deepEqual(arm.output.effects, { wake: 0, recovery: 0, steering: 0, mutation: 0, targetReplay: 0 });
    assert.deepEqual(arm.output.recovery, { verification: "counterfactual", attribution: "unknown" });
    assert.deepEqual(arm.usage, { modelCalls: 0, toolCalls: 0 });
    for (const ref of [...item.reconstruction.evidence, ...arm.evidence]) {
      assert.ok(Date.parse(ref.source.cutoff) <= expected.cutoff);
      assert.equal(ref.source.sessionId, item.source.sessionId);
    }
    const steps = arm.output.timeline;
    assert.ok(steps.every(step => step.at <= expected.cutoff));
    if (item.id === "owned-wait") assert.ok(steps.some(step => step.trigger === "healthy-wait" && step.gate?.result === "skip"));
    const reviews = steps.filter(step => step.gate?.result === "review");
    const firstReview = reviews[0]?.at;
    arms[name] = { status: arm.status, reviews: reviews.map(step => ({ at: step.at, trigger: step.trigger, source: step.gate.source,
      failure: step.gate.failure ?? null })), gates: steps.filter(step => step.kind === "gate").map(step => [step.trigger, step.gate.result]),
      delayMs: firstReview !== undefined && expected.usefulFrom !== null ? firstReview - expected.usefulFrom : null,
      inWindow: firstReview !== undefined && expected.usefulFrom !== null ? firstReview >= expected.usefulFrom && firstReview <= expected.usefulUntil : null,
      investigations: steps.filter(step => step.kind === "investigate").map(step => step.reason ?? "decision"),
      proposals: steps.filter(step => step.proposal).map(step => step.proposal),
      suppressedRemedies: steps.filter(step => step.reason === "Repeated remedy suppressed").length };
  }
  return { id: item.id, group: item.taskGroup, split: item.split, label: expected.label, observedMs: expected.cutoff - expected.start,
    inputDigest: item.reconstruction.inputDigest, arms };
});

const counts = {};
for (const split of ["train", "validation", "holdout", "all"]) {
  const rows = windows.filter(window => split === "all" || window.split === split);
  const required = rows.filter(window => window.label === "required");
  const unnecessary = rows.filter(window => window.label === "unnecessary");
  counts[split] = { windows: rows.length, required: required.length, unnecessary: unnecessary.length,
    unknown: rows.length - required.length - unnecessary.length, arms: {} };
  for (const arm of ["baseline", "candidate"]) {
    const detected = required.filter(window => window.arms[arm].reviews.length);
    const falseReviews = unnecessary.filter(window => window.arms[arm].reviews.length);
    counts[split].arms[arm] = {
      precision: [detected.length, detected.length + falseReviews.length], recall: [detected.length, required.length],
      useful: [detected.filter(window => window.arms[arm].inWindow).length, detected.length],
      detectionDelayMs: detected.map(window => window.arms[arm].delayMs).sort((a, b) => a - b),
      repeatReviews: rows.reduce((n, window) => n + Math.max(0, window.arms[arm].reviews.length - 1), 0),
    };
  }
}
await save("observations.json", { directory, wallStart, finishedAt: new Date().toISOString(), node: process.version, pi: VERSION,
  runId: run.id, status: run.status, spec: run.spec, adapters: run.adapters, summary: run.summary, targetModel, role: revision(role), rubricDigest,
  opens, historyReads, projectedJournalEvents, offlineMs, beforeHashes, counts, windows });
console.log(join(directory, "observations.json"));
