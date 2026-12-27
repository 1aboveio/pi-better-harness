import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CONFIG_DIR_NAME, ModelRegistry, ModelRuntime, SessionManager } from "@earendil-works/pi-coding-agent";
import { createAssistantMessageEventStream, InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { createAgentSessionSettings } from "pi-better-subagents/agent-session-settings.ts";
import { resolveProxy, resolveSuggestionReviewer } from "../extensions/user-proxy/model.ts";

const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
function role(instructions) {
  return `---
schema: pi-agent/v1
kind: role
id: role.user-proxy
name: User Proxy
defaults:
  model: fixture/role
  effort: medium
---
${instructions}
`;
}

async function fixture(t, respond, bundled = false) {
  const root = mkdtempSync(join(tmpdir(), "user-proxy-model-"));
  const userRoot = join(root, "agent");
  const cwd = join(root, "workspace");
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = userRoot;
  t.after(() => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    rmSync(root, { recursive: true, force: true });
  });
  const roles = join(userRoot, "agents", "roles");
  const projectRoles = join(cwd, CONFIG_DIR_NAME, "agents", "roles");
  mkdirSync(roles, { recursive: true });
  mkdirSync(projectRoles, { recursive: true });
  if (!bundled) {
    writeFileSync(join(roles, "proxy.md"), role("Personal decision instructions."));
    writeFileSync(join(userRoot, "agents", "settings.json"), JSON.stringify({ version: 1,
      defaults: { "role.user-proxy": { model: "fixture/saved", effort: "low" } },
    }));
  }
  const runtime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), refreshOnCreate: false,
    modelsPath: join(userRoot, "models.json"), modelsStorePath: join(userRoot, "models-store.json") });
  const calls = [];
  runtime.registerProvider("fixture", {
    api: "openai-completions", baseUrl: "https://example.invalid", apiKey: "offline",
    models: ["role", "saved", "branch"].map(id => ({ id, name: id, input: ["text"], reasoning: true,
      thinkingLevelMap: { off: "off", low: "low", medium: "medium" }, contextWindow: 128_000, maxTokens: 8192, cost })),
    streamSimple(model, context, options) {
      const stream = createAssistantMessageEventStream();
      calls.push({ model, context, options });
      respond?.(stream, model);
      return stream;
    },
  });
  const sessionManager = SessionManager.inMemory(cwd);
  const ctx = { cwd, isProjectTrusted: () => false, sessionManager, modelRegistry: new ModelRegistry(runtime) };
  return { ctx, calls, projectRoles };
}

function finish(stream, model, content, stopReason = "stop") {
  const message = {
    role: "assistant", api: model.api, provider: model.provider, model: model.id, content, stopReason,
    timestamp: Date.now(), usage: { ...cost, totalTokens: 0, cost: { ...cost, total: 0 } },
  };
  stream.push({ type: "done", reason: stopReason, message });
  stream.end();
}

test("User Proxy uses the current Catalog and sends only the scoped prompt through Pi's model registry", async t => {
  const { ctx, calls, projectRoles } = await fixture(t, (stream, model) => {
    finish(stream, model, [{ type: "thinking", thinking: "separate reasoning" },
      { type: "text", text: '```json\n{"choice":"b"}\n```' }]);
  });
  ctx.sessionManager.appendMessage({ role: "user", content: "Unrelated branch history.", timestamp: 0 });
  writeFileSync(join(projectRoles, "proxy.md"), role("Trusted project decision instructions."));
  const saved = resolveProxy(ctx);
  assert.equal(saved.model, "fixture/saved");
  assert.equal(saved.thinking, "low");
  assert.equal(calls.length, 0);
  const settings = createAgentSessionSettings({ appendEntry: ctx.sessionManager.appendCustomEntry.bind(ctx.sessionManager) });
  settings.change("role.user-proxy", "model", "fixture/branch");
  settings.change("role.user-proxy", "effort", "medium");
  const edited = resolveProxy(ctx);
  assert.notEqual(edited.revision, saved.revision);
  assert.equal(edited.model, "fixture/branch");
  assert.equal(edited.thinking, "medium");
  assert.equal(resolveProxy(ctx).revision, edited.revision);
  ctx.isProjectTrusted = () => true;
  const trusted = resolveProxy(ctx);
  assert.notEqual(trusted.revision, edited.revision);

  const signal = new AbortController().signal;
  const prompt = "Decide the current question. Return JSON.";
  assert.deepEqual(await edited.decide(prompt, signal), { choice: "b" });
  assert.deepEqual(await trusted.decide(prompt, signal), { choice: "b" });
  assert.equal(calls.length, 2);
  for (const [call, instructions] of [[calls[0], "Personal decision instructions."], [calls[1], "Trusted project decision instructions."]]) {
    assert.equal(call.model.id, "branch");
    assert.deepEqual(call.context.messages.map(({ role, content }) => [role, typeof content === "string"
      ? content.trim() : content.map(block => block.text).join("").trim()]),
      [["system", instructions], ["user", prompt]]);
    assert.equal(call.context.messages.flatMap(message => message.toolsAdded ?? []).length, 0);
    assert.equal(call.options.toolChoice, "none");
    assert.equal(call.options.reasoning, "medium");
    assert.equal(call.options.cacheRetention, "none");
    assert.equal(call.options.maxRetries, 0);
    assert.ok(call.options.maxTokens > 0 && call.options.maxTokens <= 1200);
    assert.ok(call.options.timeoutMs > 0 && call.options.timeoutMs <= 25_000);
  }
});

test("Autopilot decision roles can use independent replacements without either built-in model", async t => {
  const { ctx, calls } = await fixture(t, (stream, model) => finish(stream, model, [{ type: "text", text: '{}' }]), true);
  const registry = ctx.modelRegistry;
  const alternatives = registry.getAvailable().filter(m => m.provider === "fixture");
  ctx.modelRegistry = { getAvailable: () => alternatives, streamSimple: registry.streamSimple.bind(registry) };
  assert.throws(() => resolveSuggestionReviewer(ctx), /No model/);
  assert.equal(calls.length, 0);
  ctx.model = alternatives.find(m => m.id === "role");
  assert.equal(resolveSuggestionReviewer(ctx).model, "fixture/role");
  const edits = createAgentSessionSettings({ appendEntry: ctx.sessionManager.appendCustomEntry.bind(ctx.sessionManager) });
  edits.change("role.user-proxy", "model", "fixture/saved");
  edits.change("role.suggestion-reviewer", "model", "fixture/branch");
  edits.change("role.suggestion-reviewer", "effort", "medium");
  const signal = new AbortController().signal;
  await resolveProxy(ctx).decide("Question", signal);
  await resolveSuggestionReviewer(ctx).decide("Suggestion", signal);
  assert.deepEqual(calls.map(c => [c.model.id, c.options.reasoning, c.options.toolChoice]),
    [["saved", "low", "none"], ["branch", "medium", "none"]]);
  assert.notDeepEqual(calls[0].context.messages[0], calls[1].context.messages[0]);
});

test("User Proxy never calls the provider for an oversized prompt or a cancelled request", async t => {
  const { ctx, calls } = await fixture(t);
  const proxy = resolveProxy(ctx);
  await assert.rejects(proxy.decide("\u{1f91d}".repeat(9000), new AbortController().signal), /size limit/);
  await assert.rejects(proxy.decide("Decide", AbortSignal.abort(new Error("Manual answer"))), /Manual answer/);
  assert.equal(calls.length, 0);
});

test("User Proxy releases the caller on cancellation even if the provider does not finish", async t => {
  const controller = new AbortController();
  const { ctx, calls } = await fixture(t, () => controller.abort(new Error("Manual answer")));
  await assert.rejects(resolveProxy(ctx).decide("Decide", controller.signal), /Manual answer/);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].options.signal.aborted, true);
});

test("User Proxy rejects malformed JSON and tool output without starting another request", async t => {
  const responses = [
    [{ type: "text", text: "Choice B" }],
    [{ type: "toolCall", id: "write", name: "write", arguments: {} }, { type: "text", text: '{"choice":"b"}' }],
  ];
  const { ctx, calls } = await fixture(t, (stream, model) => finish(stream, model, responses.shift()));
  const proxy = resolveProxy(ctx);
  const signal = new AbortController().signal;
  await assert.rejects(proxy.decide("Decide", signal), SyntaxError);
  await assert.rejects(proxy.decide("Decide", signal), /did not return a complete text response/);
  assert.equal(calls.length, 2);
});
