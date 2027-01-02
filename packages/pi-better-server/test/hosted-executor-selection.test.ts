import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { indexPathFor } from "../src/paths.ts";
import { Client, llmCalls, makeEnv, spawnDaemon, waitFor } from "./helpers.ts";

test("hosted executor refusal preserves saved identities and leaves native sessions usable", { timeout: 20_000 }, async t => {
  const env = makeEnv();
  writeFileSync(join(env.agentDir, "extensions", "requires-before-agent-start.ts"),
    'export default pi => pi.on("before_agent_start", () => ({ systemPrompt: "Required prompt policy" }));\n');
  const index = indexPathFor(env.serverDir);
  const existing = {
    sessionId: "c2ebc73b-9769-455b-a5b5-b48d78407ca1", cwd: env.cwd,
    executor: "pi-durable", sessionFile: "", status: "running",
    createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z",
  };
  mkdirSync(env.serverDir, { mode: 0o700 });
  writeFileSync(index, JSON.stringify({ version: 1, sessions: [existing] }));
  const daemon = await spawnDaemon(env);
  const exited = once(daemon.child, "exit");
  t.after(async () => { daemon.child.kill("SIGKILL"); await exited; });
  const client = await Client.connect(daemon.socketPath);
  t.after(() => client.close());
  const create = { type: "create_session", cwd: env.cwd, model: { provider: "fake", modelId: "fake-1" } };
  const refusal = await client.request({ ...create, executor: "pi-durable" });
  assert.equal(refusal.success, false);
  assert.match(refusal.error, /Pi Durable (?:1\.12\.0 )?executor unavailable/);
  t.diagnostic(refusal.error);
  const invalid = await client.request({ ...create, executor: null });
  assert.equal(invalid.success, false);
  assert.match(invalid.error, /Unsupported hosted executor/);

  const { sessionId } = existing;
  const reopened = await client.request({ type: "open_session", sessionId, executor: "native" });
  assert.equal(reopened.success, false);
  assert.equal(reopened.error, refusal.error);
  const renamed = await client.request({ type: "rename_session", sessionId, name: "Must preserve saved metadata" });
  assert.equal(renamed.success, false);
  assert.equal(renamed.error, refusal.error);
  const input = await client.request({ type: "prompt", sessionId, message: "Must never reach the provider" });
  assert.equal(input.success, false);
  assert.match(input.error, /failed to resume.*Pi Durable/);
  const transfer = await client.request({ type: "move_fence", sessionId, moveId: "must-not-strip-executor" });
  assert.equal(transfer.success, false);
  assert.match(transfer.error, /executor cannot be transferred/);
  assert.deepEqual(llmCalls(env), []);
  assert.deepEqual(JSON.parse(readFileSync(index, "utf8")).sessions, [existing]);

  const native = await client.request({ ...create, executor: "native" });
  assert.equal(native.success, true, native.error);
  assert.equal(native.data.executor, "native");
  const nativeId = native.sessionId;
  const prompt = await client.request({ type: "prompt", sessionId: nativeId, message: "native before reopen" });
  assert.equal(prompt.success, true, prompt.error);
  await waitFor("native answer", async () => (await client.request({ type: "get_last_assistant_text", sessionId: nativeId })).data?.text === "echo:native before reopen");
  assert.equal((await client.request({ type: "close_session", sessionId: nativeId })).success, true);
  const restored = await client.request({ type: "open_session", sessionId: nativeId });
  assert.equal(restored.success, true, restored.error);
  assert.equal(restored.data.executor, "native");
  assert.equal((await client.request({ type: "get_last_assistant_text", sessionId: nativeId })).data.text, "echo:native before reopen");
  assert.equal(llmCalls(env).length, 1);
});
