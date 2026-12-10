import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { ModelRuntime, SessionManager, VERSION } from "@earendil-works/pi-coding-agent";
import { createExperiments } from "../lib/experiments.mjs";
import { createInstructionReplay, instructionRevisionDigest } from "../lib/instruction-replay.mjs";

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
    const completion = { id: "fixture", choices: [{ index: 0, ...(typeof answer === "string"
      ? { delta: { role: "assistant", content: answer }, finish_reason: "stop" }
      : { delta: { tool_calls: [{ index: 0, ...answer }] }, finish_reason: "tool_calls" }) }] };
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(`data: ${JSON.stringify(completion)}\n\ndata: [DONE]\n\n`);
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const revisions = new Map();
  const opened = { manager, workspace, projectRoot: workspace, agentDirectory: join(root, "prior-agent") };
  const adapters = createInstructionReplay({ openSource: async () => opened,
    readRevision: async value => revisions.get(value.revision),
    async createModelRuntime(_controls, _signal, agentDir = root) {
      const runtime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), refreshOnCreate: false,
        modelsPath: join(agentDir, "models.json"), modelsStorePath: join(agentDir, "models-store.json") });
      runtime.registerProvider(model.provider, { api: "openai-completions", apiKey: "fixture", baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
        models: [{ id: model.id, name: "Fixture", reasoning: false, input: ["text"], contextWindow: 8192, maxTokens: 512,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }] });
      return runtime;
    } });
  const experiments = createExperiments({ directory: root, scope: "fixture", ...adapters });
  const revision = (id, content) => {
    const revision = instructionRevisionDigest(content);
    revisions.set(revision, content);
    return { id, revision };
  };
  const source = (entry, leaf = entry) => ({ scope: "fixture", sessionId: manager.getSessionId(), branchId: leaf.id,
    entryId: entry.id, cutoff: entry.timestamp });
  async function spec(level, entry, change, tools = { mode: "none", names: [] }) {
    const dataset = await experiments.saveDataset({ name: "One native point", cases: [{ id: "decision", taskGroup: "task", split: "holdout", source: source(entry) }] });
    return { dataset, target: "instruction", level, change, samples: 1,
      controls: { model, effort: "off", piVersion: VERSION, settings: { id: "fixture", revision: "1" }, resources: [], tools },
      budget: { wallTimeMs: 5000, modelCallsPerArm: level === "request" ? 1 : 6, toolCallsPerArm: tools.names.length ? 4 : 0 } };
  }
  return { root, workspace, opened, manager, experiments, source, spec, revision, requests, revisions };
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
