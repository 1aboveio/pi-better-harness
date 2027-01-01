import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { json } from "node:stream/consumers";
import { fileURLToPath } from "node:url";
import { waitFor } from "../../packages/pi-better-server/test/helpers.ts";
import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { harnessExtensionFilters } from "../../packages/pi-better-harness/lib/install-settings.mjs";
import { componentPackages } from "../../packages/pi-better-harness/lib/cli.mjs";

export const providers = ["openai-completions", "openai-responses"];
const packages = fileURLToPath(new URL("../../packages/", import.meta.url));
const defaultPaths = [
  ...componentPackages.flatMap(name => JSON.parse(readFileSync(join(packages, name, "package.json"), "utf8")).pi.extensions.map(path => join(packages, name, path))),
  ...harnessExtensionFilters.map(path => join(packages, "pi-better-harness", path)),
];

export function reply(res, api, index, output, { streamText = false } = {}) {
  const { text = "Acknowledged.", tool } = output;
  const id = String(index);
  res.writeHead(200, { "content-type": "text/event-stream" });
  const send = event => res.write(`data: ${JSON.stringify(event)}\n\n`);
  if (api === "openai-completions") {
    const delta = tool ? { tool_calls: [{ index: 0, id: `call_${id}`, type: "function", function: tool }] } : { content: text };
    send({ id, choices: [{ index: 0, delta: { role: "assistant", ...delta }, finish_reason: tool ? "tool_calls" : "stop" }] });
    res.end("data: [DONE]\n\n");
  } else {
    const item = tool ? { id: `fc_${id}`, type: "function_call", call_id: `call_${id}`, ...tool }
      : { id: `msg_${id}`, type: "message", role: "assistant", status: "completed",
        content: [{ type: "output_text", text, annotations: [] }] };
    send({ type: "response.output_item.added", output_index: 0, item: tool ? { ...item, arguments: "" } : { ...item, content: [] } });
    if (!tool && streamText) {
      send({ type: "response.content_part.added", item_id: item.id, output_index: 0, content_index: 0,
        part: { ...item.content[0], text: "" } });
      send({ type: "response.output_text.delta", item_id: item.id, output_index: 0, content_index: 0, delta: text });
    }
    send({ type: "response.output_item.done", output_index: 0, item });
    send({ type: "response.completed", response: { id: `resp_${id}`, status: "completed", output: [item],
      usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 } } });
    res.end();
  }
}

// Script model output at the HTTP boundary. All inputs go through Pi's registry and serializers.
export async function openKvSession(t, api, { settings = {}, configure, tools } = {}) {
  const root = mkdtempSync(join(tmpdir(), "pi-kv-"));
  const agentDir = join(root, "agent");
  const cwd = join(root, "workspace");
  mkdirSync(agentDir);
  mkdirSync(cwd);
  const requests = [], outputs = [], errors = [];
  const beforeClose = [];
  const server = createServer(async (req, res) => {
    try {
      const expected = api === "openai-responses" ? "/v1/responses" : "/v1/chat/completions";
      assert.equal(req.url, expected);
      requests.push({ body: await json(req), headers: req.headers });
      reply(res, api, requests.length, outputs.shift() ?? {});
    } catch {
      errors.push("loopback provider failed to decode request");
      res.destroy();
    }
  });
  const env = { PI_CODING_AGENT_DIR: agentDir, PI_SERVER_DIR: join(agentDir, "server"),
    PI_SUBAGENT_DURABLE_DIR: join(root, "workers"), PI_OFFLINE: "1" };
  const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  let session;
  let closeRuntime;
  t.after(async () => {
    try {
      for (const close of beforeClose) await close();
      await session?.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    }
    finally {
      session?.dispose();
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
      try { await closeRuntime?.(); }
      finally {
        for (const [key, value] of Object.entries(previous)) {
          if (value === undefined) delete process.env[key]; else process.env[key] = value;
        }
        rmSync(root, { recursive: true, force: true });
      }
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
  const modelsPath = join(agentDir, "models.json");
  writeFileSync(modelsPath, JSON.stringify({ providers: { fixture: { baseUrl, api, apiKey: "loopback",
    models: [{ id: "local", name: "Local", contextWindow: 196608, maxTokens: 1024 }] } } }));
  writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ piBetterHarness: {
    runtime: { executionMode: "direct" }, goal: { version: 1, autoContinue: false }, ...settings,
  } }));
  closeRuntime = await configure?.({ root, agentDir, cwd });
  const modelRuntime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), refreshOnCreate: false,
    modelsPath, modelsStorePath: join(agentDir, "models-store.json") });
  const settingsManager = SettingsManager.inMemory({ retry: { enabled: false }, cacheWarming: { enabled: false },
    compaction: { enabled: false, keepRecentTokens: 32 } });
  const resourceLoader = new DefaultResourceLoader({ cwd, agentDir, settingsManager, noExtensions: true,
    noContextFiles: true, noSkills: true, noPromptTemplates: true, noThemes: true,
    additionalExtensionPaths: defaultPaths });
  await resourceLoader.reload();
  assert.deepEqual(resourceLoader.getExtensions().errors.map(error => error.error), []);
  ({ session } = await createAgentSession({ cwd, agentDir, resourceLoader, settingsManager, modelRuntime,
    model: modelRuntime.getModel("fixture", "local"), sessionManager: SessionManager.create(cwd, join(root, "sessions")), tools }));
  await session.bindExtensions({ mode: "tui", onError: error => errors.push(error.error) });
  let callCount = 0;
  const queueTool = (name, args) => outputs.push({ tool: { name, arguments: JSON.stringify(args) } });
  async function capture(label, action, count = 1) {
    const index = requests.length;
    await action();
    if (count) await waitFor(`${label}: first outbound request`, () => requests.length > index || errors.length, 4_000);
    await session.waitForIdle();
    assert.equal(errors.length, 0, `${label}: extension error: ${errors[0] ?? ""}`);
    assert.equal(requests.length - index, count, `${label}: outbound request count`);
    assert.equal(outputs.length, 0, `${label}: unconsumed scripted response`);
    return requests.slice(index);
  }
  return { root, agentDir, session, requests, outputs, errors, queueTool, capture, beforeClose,
    async call(name, args) {
      const runner = session.extensionRunner;
      return runner.getToolDefinition(name).execute(`kv-${++callCount}`, args, undefined, undefined, runner.createContext());
    },
  };
}
