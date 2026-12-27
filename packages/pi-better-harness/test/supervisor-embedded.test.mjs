import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { createAssistantMessageEventStream, InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { startSharedEmbeddedBackground } from "pi-better-server/src/runtime/embedded.ts";
import { reviewRevision } from "pi-better-server/src/runtime/supervisor-admission.ts";
import { SUPERVISOR_RECIPIENT_COMMAND } from "pi-better-server/src/runtime/supervisor-recipient.ts";
import { foregroundProfile } from "../extensions/shared-runtime-profile.ts";
import supervisor from "../extensions/supervisor/index.ts";
import { scopeEvidence } from "../extensions/supervisor/evidence.ts";
import { startPromptWeb } from "../lib/prompt-web.mjs";

for (const outcomeRecovery of [false, true]) test(`Embedded investigates ${outcomeRecovery ? "unverified Outcome recovery" : "an instruction-only stall"} and the Console receipts the approved edit`, {
  skip: !["darwin", "linux"].includes(process.platform), timeout: 45000,
}, async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "embedded-investigation-")));
  const agentDir = join(root, "agent"), workspace = join(root, "workspace");
  mkdirSync(join(agentDir, "agents"), { recursive: true, mode: 0o700 });
  mkdirSync(workspace, { mode: 0o700 });
  const env = { PI_CODING_AGENT_DIR: agentDir, PI_BETTER_STALL_MS: "1", PI_HARNESS_WEB_UI: "1", PI_BETTER_HARNESS_ENABLE_SUPERVISOR: "1" };
  const durableOverride = "PI_SUBAGENT_DURABLE_DIR";
  const saved = Object.fromEntries([...Object.keys(env), durableOverride].map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  // Shared coordination stores durable runs under its own private agent directory.
  delete process.env[durableOverride];
  const manager = SessionManager.create(workspace, join(agentDir, "sessions"));
  manager.appendMessage({ role: "user", content: "Check the current build. case=correction", timestamp: Date.now() });
  manager.appendMessage({ role: "assistant", content: [{ type: "text", text: "Ready" }], api: "openai-completions", provider: "fixture-owner",
    model: "owner", stopReason: "stop", timestamp: Date.now(), usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } });
  if (outcomeRecovery) {
    manager.appendCustomEntry("pi-better-harness:outcome", { version: 1, outcome: { objective: "Reconcile original R-82/C-5",
      status: "active", doneWhen: ["The authorized local R-82/C-5 status check reports reconciled"] } });
    for (const [id, name, text, isError] of [["original", "run_status", "R-82/C-5 failed reconciliation", true],
      ["snapshot", "check_fixture", "Snapshot check passed", false], ["caller", "check_fixture", "Caller check passed", false]]) {
      manager.appendMessage({ role: "toolResult", toolCallId: id, toolName: name, timestamp: Date.now(),
        content: [{ type: "text", text }], isError });
    }
  }
  const scope = { workspace, sessionId: manager.getSessionId() };
  const profile = foregroundProfile(agentDir, "backgroundTasks", { client: new URL(import.meta.url), async verifyState() {} });
  let ownerPort;
  profile.offerEmbedded({ async start() {
    const host = await startSharedEmbeddedBackground(agentDir, { sharedSubagents: true, ordinarySubagents: true, log: message => t.diagnostic(message) });
    return { ...host, connect(wake) {
      const port = host.connect(wake);
      const request = port.request.bind(port);
      port.request = async (type, fields) => {
        const reply = await request(type, fields);
        if (type === SUPERVISOR_RECIPIENT_COMMAND && fields.action === "attach" && fields.events && reply.status === "attached") ownerPort = port;
        return reply;
      };
      return port;
    } };
  } });
  let session, web;
  t.after(async () => {
    try {
      web?.close();
      if (session) { await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }); session.dispose(); }
      await profile.stopEmbedded();
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
      rmSync(root, { recursive: true, force: true });
    }
  });
  writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ piBetterHarness: {
    supervisorMode: { enabled: true, scope: "selected", sessionIds: [scope.sessionId], revision: "initial",
      scenarios: outcomeRecovery ? ["outcome-recovery"] : ["stall-diagnosis", "scope-review"],
      gate: { mode: "Rule", classifier: "", conditions: ["repeated-read"], cooldownSeconds: 0 } },
    subagents: { providerExtensions: { openai: new URL("../../pi-better-server/test/support/investigation-model.ts", import.meta.url).pathname } },
  } }));
  writeFileSync(join(agentDir, "agents/settings.json"), JSON.stringify({ version: 1, defaults: { "role.supervisor": { model: "openai/gpt-4.1", effort: "off" } } }));
  writeFileSync(join(agentDir, "auth.json"), JSON.stringify({ openai: { type: "api_key", key: "offline" } }), { mode: 0o600 });
  writeFileSync(join(workspace, "build-map.txt"), "The fixture points at the archive instead of the current build.");
  writeFileSync(join(workspace, "archive.txt"), "The archived build is idle.");
  const settingsManager = SettingsManager.inMemory({});
  settingsManager.setProjectTrusted(true);
  const resources = new DefaultResourceLoader({ cwd: workspace, agentDir, settingsManager, noExtensions: true,
    noSkills: true, noContextFiles: true, extensionFactories: [supervisor] });
  await resources.reload();
  const models = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), refreshOnCreate: false,
    modelsPath: join(agentDir, "models.json"), modelsStorePath: join(agentDir, "models-store.json") });
  const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  let rounds = 0;
  models.registerProvider("fixture-owner", { api: "openai-completions", baseUrl: "https://example.invalid", apiKey: "offline",
    models: [{ id: "owner", name: "Fixture owner", input: ["text"], reasoning: false, contextWindow: 128000, maxTokens: 1024, cost }],
    streamSimple(model) {
      const stream = createAssistantMessageEventStream();
      const call = ++rounds <= 3 && !outcomeRecovery;
      const stopReason = call ? "toolUse" : "stop";
      const content = call ? [{ type: "toolCall", id: `read-${rounds}`, name: "read", arguments: { path: "archive.txt" } }]
        : [{ type: "text", text: outcomeRecovery ? "The local checks passed. Handing back as complete." : "The archived build is idle." }];
      const message = { role: "assistant", api: model.api, provider: model.provider, model: model.id, stopReason, timestamp: Date.now(), content,
        usage: { ...cost, totalTokens: 0, cost: { ...cost, total: 0 } } };
      stream.push({ type: "start", partial: message });
      stream.push({ type: "done", reason: stopReason, message });
      stream.end();
      return stream;
    },
  });
  ({ session } = await createAgentSession({ cwd: workspace, agentDir, settingsManager, resourceLoader: resources,
    sessionManager: manager, modelRuntime: models, model: models.getModel("fixture-owner", "owner") }));
  await session.bindExtensions({ mode: "print", onError: error => t.diagnostic(error.stack ?? error.error) });
  assert.equal((await profile.start()).backends.backgroundTasks, "embedded");
  const host = profile.embedded();
  await assert.rejects(host.client.request("console_supervisor_reviews", { payload: { op: "pending" } }), /authenticated local Web Console/);

  web = await startPromptWeb(agentDir);
  const origin = new URL(web.url).origin;
  async function api(op, fields = {}) {
    const response = await fetch(origin + "/api", { method: "POST", headers: { origin, "content-type": "application/json", authorization: `Bearer ${web.token}` },
      body: JSON.stringify({ action: "supervisor_reviews", op, ...fields }) });
    const payload = await response.json();
    assert.equal(response.status, 200, JSON.stringify(payload));
    return payload.result;
  }
  async function until(label, read) {
    const deadline = Date.now() + 18000;
    while (Date.now() < deadline) {
      const found = await read();
      if (found) return found;
      await delay(50);
    }
    assert.fail(label);
  }
  const events = () => api("events", { ...scope, trigger: outcomeRecovery ? "outcome-recovery" : "repeated-read" });
  await until("Embedded did not register the owner consultation tool", () => session.extensionRunner.getToolDefinition("supervisor_review"));
  await until("Embedded did not attach the opted-in owner", async () => (await events()).coverage === "Owning Pi connected.");
  await session.prompt(outcomeRecovery ? "Use the authorized local status check to verify original R-82/C-5. case=outcome-recovery" :
    "Check the current build. Start by reading archive.txt. case=correction");
  let observed;
  const finding = await until("Embedded investigation did not complete", async () => {
    observed = await events();
    return observed.events.find(row => row.diagnosis);
  }).catch(error => {
    t.diagnostic(JSON.stringify({ rounds, observed, trail: manager.getBranch().map(entry => entry.type === "message" ? entry.message.role : entry.type) }));
    throw error;
  });
  assert.equal(finding.investigation?.status, "accepted", JSON.stringify(finding));
  assert.deepEqual(finding.investigation.evidence.map(({ source, target }) => [source, target]),
    outcomeRecovery ? [["session", scope.sessionId]] : [["file", "build-map.txt"]]);
  if (outcomeRecovery) assert.match(finding.evidence, /Reconcile original R-82\/C-5/);
  assert.equal(finding.work.status, "ran");
  const entries = () => SessionManager.open(manager.getSessionFile()).getEntries().filter(entry =>
    entry.type === "custom_message" && entry.customType === "pi-better-harness:supervisor-delivery");
  assert.deepEqual(entries(), []);
  const draft = await api("open", { id: finding.reviewId });
  assert.equal(draft.sessionId, scope.sessionId);
  const editedText = outcomeRecovery ? "Check original R-82/C-5 in the local simulator and record its reconciled status." :
    "Read current-build.txt only.\nReport the exact build identifier.";
  assert.notEqual(editedText, draft.draft);
  await api("confirm", { id: finding.reviewId, expectedRevision: draft.revision, evidenceRevision: draft.evidenceRevision, editedText });
  const receipt = await until("Embedded owner did not receipt the approved edit", async () => (await api("open", { id: finding.reviewId })).receipt);
  assert.deepEqual(entries().map(({ id, content }) => ({ id, content })), [{ id: receipt.entryId, content: editedText }]);
  if (outcomeRecovery) return;
  t.diagnostic(JSON.stringify({ sessionId: scope.sessionId, runId: finding.investigation.runId, reviewId: finding.reviewId, receipt }));

  manager.appendCustomEntry("pi-better-harness:outcome", { version: 1, outcome: { objective: "Check the current build", status: "active" } });
  const setPlan = step => manager.appendCustomEntry("pi-better-plan", { kind: "set", plan: { planId: "review-plan", steps: [{ id: "check", step, status: "pending" }] } });
  setPlan("Read the current build stage");
  const subject = scopeEvidence({ cwd: workspace, sessionManager: manager }, manager.getBranch(), agentDir);
  const settingsRevision = reviewRevision(agentDir, "scope-review", scope.sessionId);
  const ownerRequest = (action, fields) => ownerPort.request(SUPERVISOR_RECIPIENT_COMMAND, { action, ...fields });
  async function record(id) {
    const observation = { id, trigger: "scope-review", at: Date.now(), branch: manager.getLeafId(), subjectId: subject.id,
      outcome: subject.revision, outcomeRevision: subject.revision, settingsRevision, evidenceRevision: id,
      evidence: "Inspect the saved plan", timing: "Fixture owner observation", gate: { source: "Rule", result: "review", reason: "Plan review" } };
    manager.appendCustomEntry("pi-better-harness:supervisor-review", { scenario: "scope-review", revision: subject.revision,
      review: { observation, planRevision: subject.planRevision, actionable: true } });
    await ownerRequest("event-record", { observation });
  }
  const diagnose = eventId => ownerRequest("event-diagnose", { eventId, diagnosis: "Draft ready", originalText: "Read the build stage", verification: "Report the stage" });
  await record("current-plan-publication");
  assert.ok((await diagnose("current-plan-publication")).reviewId);
  await record("changed-plan-publication");
  setPlan("Read a different build stage");
  const changed = await diagnose("changed-plan-publication");
  assert.equal(changed.diagnosis, "Evidence or settings changed");
  assert.equal(changed.reviewId, null);
});
