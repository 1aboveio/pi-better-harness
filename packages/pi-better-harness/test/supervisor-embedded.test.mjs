import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { createAssistantMessageEventStream, InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { startSharedEmbeddedBackground } from "pi-better-server/src/runtime/embedded.ts";
import { foregroundProfile } from "../extensions/shared-runtime-profile.ts";
import supervisor from "../extensions/supervisor/index.ts";
import { startPromptWeb } from "../lib/prompt-web.mjs";

test("Embedded investigates an instruction-only stall and the protected Console receipts the exact edit", {
  skip: !["darwin", "linux"].includes(process.platform), timeout: 45000,
}, async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "embedded-investigation-")));
  const agentDir = join(root, "agent"), workspace = join(root, "workspace");
  mkdirSync(join(agentDir, "agents"), { recursive: true, mode: 0o700 });
  mkdirSync(workspace, { mode: 0o700 });
  const env = { PI_CODING_AGENT_DIR: agentDir, PI_BETTER_STALL_MS: "1", PI_HARNESS_WEB_UI: "1" };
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
  const scope = { workspace, sessionId: manager.getSessionId() };
  const profile = foregroundProfile(agentDir, "backgroundTasks", { client: new URL(import.meta.url), async verifyState() {} });
  profile.offerEmbedded({ start: () => startSharedEmbeddedBackground(agentDir, { sharedSubagents: true, ordinarySubagents: true, log: message => t.diagnostic(message) }) });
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
    supervisorMode: { enabled: true, scope: "selected", sessionIds: [scope.sessionId], revision: "initial", scenarios: ["stall-diagnosis", "scope-review"],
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
      const call = ++rounds <= 3;
      const stopReason = call ? "toolUse" : "stop";
      const content = call ? [{ type: "toolCall", id: `read-${rounds}`, name: "read", arguments: { path: "archive.txt" } }]
        : [{ type: "text", text: "The archived build is idle." }];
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
  const events = () => api("events", { ...scope, trigger: "repeated-read" });
  await until("Embedded did not register the owner consultation tool", () => session.extensionRunner.getToolDefinition("supervisor_review"));
  await until("Embedded did not attach the opted-in owner", async () => (await events()).coverage === "Owning Pi connected.");
  await session.prompt("Check the current build. Start by reading archive.txt. case=correction");
  let observed;
  const finding = await until("Embedded investigation did not complete", async () => {
    observed = await events();
    return observed.events.find(row => row.diagnosis);
  }).catch(error => {
    t.diagnostic(JSON.stringify({ rounds, observed, trail: manager.getBranch().map(entry => entry.type === "message" ? entry.message.role : entry.type) }));
    throw error;
  });
  assert.equal(finding.investigation?.status, "accepted", JSON.stringify(finding));
  assert.deepEqual(finding.investigation.evidence.map(({ source, target }) => [source, target]), [["file", "build-map.txt"]]);
  assert.equal(finding.work.status, "ran");
  const entries = () => SessionManager.open(manager.getSessionFile()).getEntries().filter(entry =>
    entry.type === "custom_message" && entry.customType === "pi-better-harness:supervisor-delivery");
  assert.deepEqual(entries(), []);
  const draft = await api("open", { id: finding.reviewId });
  assert.equal(draft.sessionId, scope.sessionId);
  const editedText = "Read current-build.txt only.\nReport the exact build identifier.";
  assert.notEqual(editedText, draft.draft);
  await api("confirm", { id: finding.reviewId, expectedRevision: draft.revision, evidenceRevision: draft.evidenceRevision, editedText });
  const receipt = await until("Embedded owner did not receipt the approved edit", async () => (await api("open", { id: finding.reviewId })).receipt);
  assert.deepEqual(entries().map(({ id, content }) => ({ id, content })), [{ id: receipt.entryId, content: editedText }]);
  t.diagnostic(JSON.stringify({ sessionId: scope.sessionId, runId: finding.investigation.runId, reviewId: finding.reviewId, receipt }));
});
