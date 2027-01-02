import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { DaemonClient } from "../src/index.ts";
import { createRenderer } from "../src/remote/tail.ts";
import { Client, gate, llmCalls, makeEnv, waitFor, type Env } from "./helpers.ts";

const fixture = fileURLToPath(new URL("./support/hosted-queue-recovery-daemon.ts", import.meta.url));

function durableEnv() {
  const env = makeEnv();
  env.vars.PI_FAKE_DURABLE_FOCUSED = "1";
  return env;
}

async function boot(t: TestContext, env: Env, fault = "none") {
  const child = fork(fixture, [fault], { env: { ...process.env, ...env.vars, PI_FAKE_INPUT_LEDGER: "1" },
    stdio: ["ignore", "ignore", "pipe", "ipc"], execArgv: [] });
  let stderr = "";
  child.stderr!.setEncoding("utf8").on("data", text => { stderr += text; });
  const exited = once(child, "exit");
  t.after(async () => { child.kill("SIGKILL"); await exited; });
  const socket = await Promise.race([
    once(child, "message").then(([path]) => String(path)),
    exited.then(([code, signal]) => { throw new Error(`Daemon startup ended (${code ?? signal}): ${stderr}`); }),
  ]);
  const client = await DaemonClient.connect(socket);
  t.after(() => client.close());
  return { client, socket, async kill() {
    child.kill("SIGKILL");
    assert.deepEqual(await exited, [null, "SIGKILL"], stderr);
    client.close();
  } };
}

async function create(client: DaemonClient, env: Env) {
  const reply = await client.call({ type: "create_session", executor: "pi-durable", cwd: env.cwd,
    model: { provider: "fake", modelId: "fake-1" } });
  assert.equal(reply.data.executor, "pi-durable");
  return reply.sessionId!;
}

function checkpoint(env: Env, sessionId: string) {
  const db = new DatabaseSync(join(env.serverDir, "durable", `${sessionId}.sqlite`), { readOnly: true, timeout: 1000 });
  try {
    return db.prepare("SELECT id, kind, status, record FROM tasks WHERE kind IN ('pi.generation', 'pi.tool') ORDER BY id").all();
  } finally { db.close(); }
}

function effects(env: Env) {
  const file = env.logFile + ".tools";
  return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n") : [];
}

test("an empty reopen restores the model route without adding a model change to history", { timeout: 25_000 }, async t => {
  const env = durableEnv();
  const first = await boot(t, env);
  const executors = ["native", "pi-durable"] as const;
  const sessions = await Promise.all(executors.map(executor => first.client.call({ type: "create_session", executor, cwd: env.cwd,
    model: { provider: "fake", modelId: "fake-1" } })));
  for (const summary of sessions) {
    const sessionId = summary.sessionId!;
    const { data } = await first.client.call({ type: "get_entries", sessionId });
    t.diagnostic(`${summary.data.executor} before reopen: ${data.entries.map((row: { type: string }) => row.type).join(", ")}`);
    assert.equal(data.entries.filter((row: { type: string }) => row.type === "model_change").length, 1);
  }
  assert.equal(existsSync(sessions[0]!.data.sessionFile), false, "native setup-only history never reached disk");
  await first.kill();
  const { client } = await boot(t, env);
  const observed = [];
  for (const [index, summary] of sessions.entries()) {
    const sessionId = summary.sessionId!;
    const reopened = await client.call({ type: "open_session", sessionId });
    assert.equal(reopened.data.executor, executors[index]);
    assert.equal(reopened.data.model, "fake/fake-1");
    const { data } = await client.call({ type: "get_entries", sessionId });
    const types = data.entries.map((row: { type: string }) => row.type);
    observed.push(types);
    t.diagnostic(`${executors[index]} after reopen: ${types.join(", ")}, model ${reopened.data.model}`);
  }
  assert.deepEqual(llmCalls(env), []);
  assert.deepEqual(observed, [["thinking_level_change"], ["thinking_level_change"]]);
});

test("a prompt in preflight protects the idle follow-up from stale cancellation", { timeout: 25_000 }, async t => {
  const env = makeEnv();
  const { client } = await boot(t, env);
  const sessionId = await create(client, env);
  const state = async () => (await client.call({ type: "get_state", sessionId })).data;
  const expectedRunId = (await state()).runId;
  await client.call({ type: "follow_up", sessionId, message: "waiting" });
  const held = gate(env, "diagnostic");
  const prompt = client.call({ type: "prompt", sessionId, message: "hold diagnostic" });
  try {
    await waitFor("input hook", held.started);
    for (const action of ["dequeue", "abort", "abort_and_dequeue"] as const) {
      const request = { type: "cancel_run" as const, sessionId, expectedRunId, action };
      const direct = await client.request(request);
      assert.equal(direct.success, false);
      assert.match(direct.error!, /Remote run changed/);
      const receipt = await client.call({ ...request, operationId: action });
      assert.equal(receipt.data.status, "rejected");
      assert.equal((await state()).pendingMessageCount, 1);
    }
  } finally {
    held.release();
    await prompt;
  }
  const retrieved = await client.call({ type: "cancel_run", sessionId, action: "dequeue", expectedRunId: (await state()).runId });
  assert.deepEqual(retrieved.data.followUp, ["waiting"]);
});

test("a held tool-only turn has no last assistant text", { timeout: 25_000 }, async t => {
  const env = makeEnv();
  const { client } = await boot(t, env);
  const sessionId = await create(client, env);
  const held = gate(env, "held");
  t.after(held.release);
  await client.call({ type: "prompt", sessionId, message: "prior" });
  await waitFor("prior answer", async () => (await client.call({ type: "get_last_assistant_text", sessionId })).data.text === "echo:prior");
  await client.call({ type: "prompt", sessionId, message: "tool held" });
  await waitFor("held tool", held.started);
  assert.deepEqual((await client.call({ type: "get_last_assistant_text", sessionId })).data, {});
});

test("last assistant text skips only empty aborted replies, live and after reopen", { timeout: 30_000 }, async t => {
  for (const executor of ["native", "pi-durable"] as const) {
    const env = makeEnv();
    const path = join(env.agentDir, "extensions", "fake.ts");
    const source = readFileSync(path, "utf8");
    const marker = 'stream.push({ type: "start",';
    assert.ok(source.includes(marker));
    writeFileSync(path, source.replace(marker, `if (['abort fixture', 'partial abort', 'blank abort', 'empty error'].includes(text)) {
      const reason = text === 'empty error' ? 'error' : 'aborted';
      const content = text === 'partial abort' ? [{type:'text', text:'  part'}, {type:'text', text:'ial  '}] :
        text === 'blank abort' ? [{type:'text', text:'  '}] : [];
      const reply = {...message, content, stopReason:reason, errorMessage:reason};
      stream.push({type:'start', partial:reply});
      stream.push({type:'error', reason, error:reply});
      return;
    }
    ${marker}`));

    let daemon = await boot(t, env);
    const { sessionId } = await daemon.client.call({ type: "create_session", executor, cwd: env.cwd, model: { provider: "fake", modelId: "fake-1" } });
    assert.ok(sessionId);
    const lastText = async () => (await daemon.client.call({ type: "get_last_assistant_text", sessionId })).data;
    const replies = async () => (await daemon.client.call({ type: "get_messages", sessionId })).data.messages
      .filter((message: { role: string }) => message.role === "assistant");
    let count = 0;
    const prompt = async (message: string, stopReason: string, expected: { text?: string }, content?: unknown[]) => {
      count++;
      await daemon.client.call({ type: "prompt", sessionId, message });
      const last = await waitFor(`${executor} ${message} commits`, async () => {
        const history = await replies();
        return history.length === count && !(await daemon.client.call({ type: "get_state", sessionId })).data.isStreaming && history.at(-1);
      });
      assert.equal(last.stopReason, stopReason);
      if (content) assert.deepEqual(last.content, content);
      assert.deepEqual(await lastText(), expected, `${executor} after ${message}`);
    };
    const reopen = async (expected: { text?: string }) => {
      const history = await replies();
      await daemon.kill();
      daemon = await boot(t, env);
      await daemon.client.call({ type: "open_session", sessionId });
      assert.deepEqual(await replies(), history);
      assert.deepEqual(await lastText(), expected, `${executor} after reopen`);
      assert.equal(llmCalls(env).length, count);
    };

    await prompt("abort fixture", "aborted", {}, []);
    await prompt("prior", "stop", { text: "echo:prior" });
    await prompt("abort fixture", "aborted", { text: "echo:prior" }, []);
    await prompt("abort fixture", "aborted", { text: "echo:prior" }, []);
    await reopen({ text: "echo:prior" });
    await prompt("partial abort", "aborted", { text: "partial" });
    await reopen({ text: "partial" });
    await prompt("blank abort", "aborted", {}, [{ type: "text", text: "  " }]);
    await prompt("another answer", "stop", { text: "echo:another answer" });
    await prompt("empty error", "error", {}, []);
  }
});

for (const target of ["history", "provider"] as const) {
  test(`tool_result replaces a thrown gate error in ${target}`, { timeout: 25_000 }, async t => {
    const env = makeEnv();
    writeFileSync(join(env.agentDir, "extensions", "usage.ts"), `export default pi => pi.on('tool_result', event => event.isError ? {
      content: [{ type: 'text', text: 'handled error' }],
      usage: { input: 7, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 8, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }
    } : undefined);`);
    const { client } = await boot(t, env);
    const sessionId = await create(client, env);
    await client.call({ type: "prompt", sessionId, message: "tool missing/subdir" });
    if (target === "history") {
      const result = await waitFor("tool error", async () => (await client.call({ type: "get_messages", sessionId })).data.messages
        .find((message: { role: string; isError: boolean }) => message.role === "toolResult" && message.isError));
      assert.deepEqual({ content: result.content, totalTokens: result.usage?.totalTokens }, {
        content: [{ type: "text", text: "handled error" }], totalTokens: 8,
      });
    } else {
      await waitFor("provider continuation", () => llmCalls(env).length === 2);
      const requests = readFileSync(env.logFile + ".requests", "utf8");
      assert.equal(requests.includes("ENOENT"), false);
      assert.match(requests, /handled error/);
    }
  });
}

test("an ordinary tool exception without a result hook reaches the provider and survives reopen", { timeout: 25_000 }, async t => {
  for (const executor of ["native", "pi-durable"] as const) {
    const env = makeEnv();
    const first = await boot(t, env);
    const { client, socket } = first;
    const { sessionId } = await client.call({ type: "create_session", executor, cwd: env.cwd, model: { provider: "fake", modelId: "fake-1" } });
    assert.ok(sessionId);
    const observer = await Client.connect(socket);
    t.after(() => observer.close());
    assert.equal((await observer.request({ type: "subscribe", sessionId })).success, true);
    await client.call({ type: "prompt", sessionId, message: "tool missing/subdir" });
    await waitFor("settlement", () => observer.events.some(row => row.event.type === "agent_settled"));

    const results = async (connection: DaemonClient) => (await connection.call({ type: "get_messages", sessionId })).data.messages
      .filter((message: { role: string }) => message.role === "toolResult");
    const messages = await results(client);
    assert.equal(messages.length, 1);
    const [result] = messages;
    const content = [{ type: "text", text: `ENOENT: no such file or directory, open '${join(env.gateDir, "missing/subdir.started")}'` }];
    assert.deepEqual({ content: result.content, details: result.details, isError: result.isError }, { content, details: {}, isError: true }, executor);
    const events = observer.events.map(row => row.event);
    const lifecycle = events.filter(event => event.toolCallId === result.toolCallId);
    assert.deepEqual(lifecycle.map(event => event.type), ["tool_execution_start", "tool_execution_end"]);
    assert.deepEqual(lifecycle[0].args, { name: "missing/subdir" });
    assert.deepEqual(lifecycle[1].result, { content, details: {} });
    assert.equal(lifecycle[1].isError, true);
    const messageEnd = events.findIndex(event => event.type === "message_end" && event.message?.toolCallId === result.toolCallId);
    assert.ok(messageEnd > events.indexOf(lifecycle[1]));
    assert.deepEqual(events[messageEnd].message, result);

    const requests = readFileSync(env.logFile + ".requests", "utf8").trim().split("\n").map(line => JSON.parse(line));
    assert.equal(requests.length, 2);
    assert.deepEqual(requests[1].filter((message: { role: string }) => message.role === "toolResult"), [result]);
    assert.deepEqual(effects(env), ["missing/subdir"]);
    await first.kill();
    const { client: reopened } = await boot(t, env);
    await reopened.call({ type: "open_session", sessionId });
    assert.deepEqual(await results(reopened), [result]);
    assert.deepEqual(effects(env), ["missing/subdir"]);
    assert.equal(llmCalls(env).length, 2);
  }
});

for (const scenario of [
  { name: "structured input", tool: "structuredContent: { sample: 42 }", hook: "{ details: { sample: event.structuredContent?.sample ?? null } }", details: { sample: 42 }, requests: 2, structured: { sample: 42 } },
  { name: "structured replacement", tool: "structuredContent: { sample: 42 }", hook: "{ structuredContent: { sample: 43 } }", details: {}, requests: 2, structured: { sample: 43 } },
  { name: "terminal tool", tool: "terminate: true", hook: "", details: {}, requests: 1 },
  { name: "terminal tool with replacement", tool: "terminate: true, structuredContent: { sample: 42 }", hook: "{ content: [{ type: 'text', text: 'replaced' }], structuredContent: { sample: 43 } }", details: {}, requests: 1, structured: { sample: 43 } },
  { name: "cleared structured content", tool: "structuredContent: { sample: 42 }", hook: "{ content: [{ type: 'text', text: 'replaced' }] }", details: {}, requests: 2 },
  { name: "blocked termination", tool: "", hook: "", details: {}, requests: 1, blocked: true },
]) {
  test(`tool result contract: ${scenario.name}`, { timeout: 25_000 }, async t => {
    const env = makeEnv();
    const extensions = join(env.agentDir, "extensions");
    const path = join(extensions, "fake.ts");
    const original = readFileSync(path, "utf8");
    if (scenario.tool) {
      const modified = original.replace("text: `gate:${params.name}` }], details: {}", `text: \`gate:\${params.name}\` }], ${scenario.tool}, details: {}`);
      assert.notEqual(modified, original);
      writeFileSync(path, modified);
    }
    if (scenario.hook) writeFileSync(join(extensions, "result.ts"), `export default pi => pi.on('tool_result', event => (${scenario.hook}))`);
    if (scenario.blocked) writeFileSync(join(extensions, "block.ts"), `export default pi => pi.on('tool_call', () => ({ block: true, terminate: true, reason: 'blocked' }))`);
    const { client, socket } = await boot(t, env);
    const sessionId = await create(client, env);
    const observer = await Client.connect(socket);
    t.after(() => observer.close());
    assert.equal((await observer.request({ type: "subscribe", sessionId })).success, true);
    gate(env, "stop").release();
    await client.call({ type: "prompt", sessionId, message: "tool stop" });
    await waitFor("settlement", () => observer.events.some(row => row.event.type === "agent_settled"));
    const results = (await client.call({ type: "get_messages", sessionId })).data.messages.filter((message: { role: string }) => message.role === "toolResult");
    assert.equal(results.length, 1);
    const [result] = results;
    assert.equal(result.isError, !!scenario.blocked);
    assert.equal(result.structuredContent, undefined);
    assert.equal(result.terminate, undefined);
    if (!scenario.blocked) assert.deepEqual(result.details, scenario.details);
    assert.deepEqual(effects(env), scenario.blocked ? [] : ["stop"]);
    assert.equal(llmCalls(env).length, scenario.requests);
    const ends = observer.events.filter(row => row.event.type === "tool_execution_end");
    assert.equal(ends.length, 1);
    const end = ends[0].event;
    assert.equal(end.toolCallId, result.toolCallId);
    assert.deepEqual(end.result.content, result.content);
    assert.deepEqual(end.result.details, result.details);
    assert.deepEqual(end.result.structuredContent, scenario.structured);
    assert.equal(end.result.terminate, scenario.requests === 1 ? true : undefined);
  });
}

for (const [reason, expected] of [[undefined, "Tool execution was blocked"], ["", "Tool execution was blocked"], ["blocked by policy", "blocked by policy"]] as const) {
  for (const terminate of [false, true]) {
    test(`blocked tool lifecycle: reason ${JSON.stringify(reason)}, terminate ${terminate}`, { timeout: 25_000 }, async t => {
      for (const executor of ["native", "pi-durable"] as const) {
        const env = makeEnv();
        writeFileSync(join(env.agentDir, "extensions", "block.ts"), `export default pi => {
          pi.on('tool_call', () => (${JSON.stringify({ block: true, reason, terminate: terminate || undefined })}));
          pi.on('tool_result', () => ({ details: { unexpected: true } }));
        };`);
        const { client, socket } = await boot(t, env);
        const { sessionId } = await client.call({ type: "create_session", executor, cwd: env.cwd, model: { provider: "fake", modelId: "fake-1" } });
        assert.ok(sessionId);
        const observer = await Client.connect(socket);
        t.after(() => observer.close());
        assert.equal((await observer.request({ type: "subscribe", sessionId })).success, true);
        gate(env, "stop").release();
        await client.call({ type: "prompt", sessionId, message: "tool stop" });
        await waitFor("settlement", () => observer.events.some(row => row.event.type === "agent_settled"));
        const { data } = await client.call({ type: "get_messages", sessionId });
        const results = data.messages.filter((message: { role: string }) => message.role === "toolResult");
        assert.equal(results.length, 1);
        const [result] = results;
        const lifecycle = observer.events.map(row => row.event).filter(event => event.toolCallId === result.toolCallId);
        const requests = readFileSync(env.logFile + ".requests", "utf8").trim().split("\n").map(line => JSON.parse(line));
        const continuation = requests[1]?.find((message: { role: string }) => message.role === "toolResult");
        assert.deepEqual({
          history: { content: result.content, details: result.details, isError: result.isError },
          events: lifecycle.map(event => event.type), args: lifecycle.find(event => event.type === "tool_execution_start")?.args,
          end: lifecycle.find(event => event.type === "tool_execution_end")?.result,
          requestCount: requests.length, continuation, effects: effects(env),
        }, {
          history: { content: [{ type: "text", text: expected }], details: {}, isError: true },
          events: ["tool_execution_start", "tool_execution_end"], args: { name: "stop" },
          end: { content: [{ type: "text", text: expected }], details: {}, ...(terminate && { terminate: true }) },
          requestCount: terminate ? 1 : 2, continuation: terminate ? undefined : result, effects: [],
        }, executor);
      }
    });
  }
}

test("Durable retains usage returned directly by a tool without a result hook", { timeout: 25_000 }, async t => {
  const env = makeEnv();
  env.vars.PI_FAKE_GATE_USAGE = "1";
  const { client } = await boot(t, env);
  const sessionId = await create(client, env);
  gate(env, "review").release();
  await client.call({ type: "prompt", sessionId, message: "tool review" });
  const result = await waitFor("tool return", async () => (await client.call({ type: "get_messages", sessionId })).data.messages
    .find((message: { role: string }) => message.role === "toolResult"));
  assert.equal(result.usage.totalTokens, 3);
});

test("blocked user and tool images stay out of provider requests and tool usage survives reopen", { timeout: 35_000 }, async t => {
  for (const executor of ["native", "pi-durable"] as const) {
    const env = makeEnv();
    env.vars.PI_FAKE_GATE_USAGE = "1";
    writeFileSync(join(env.agentDir, "settings.json"), JSON.stringify({ defaultProvider: "fake", defaultModel: "fake-1", images: { blockImages: true } }));
    writeFileSync(join(env.agentDir, "extensions", "usage.ts"), `export default pi => pi.on('tool_result', event => ({
      content: [...event.content, { type: 'image', mimeType: 'image/png', data: 'dG9vbA==' }],
      usage: event.usage?.totalTokens === 3 ? { ...event.usage, input: 7, totalTokens: 8 } : undefined
    }));`);
    const first = await boot(t, env);
    const { client } = first;
    const { sessionId } = await client.call({ type: "create_session", executor, cwd: env.cwd, model: { provider: "fake", modelId: "fake-1" } });
    const result = async (connection: DaemonClient) => (await connection.call({ type: "get_messages", sessionId: sessionId! })).data.messages
      .find((message: { role: string }) => message.role === "toolResult");
    const idle = async () => !(await client.call({ type: "get_state", sessionId: sessionId! })).data.isStreaming;
    await client.call({ type: "prompt", sessionId: sessionId!, message: "image", images: [{ type: "image", mimeType: "image/png", data: "aGVsbG8=" }] });
    await waitFor("image turn", async () => llmCalls(env).length === 1 && await idle());
    gate(env, "review").release();
    await client.call({ type: "prompt", sessionId: sessionId!, message: "tool review" });
    await waitFor("provider continuation", async () => llmCalls(env).length === 3 && await idle());
    const requests = readFileSync(env.logFile + ".requests", "utf8");
    assert.match(requests, /gate:review/);
    assert.doesNotMatch(requests, /aGVsbG8=|dG9vbA==/);
    assert.equal((await result(client)).usage.totalTokens, 8);
    await first.kill();
    const second = await boot(t, env);
    await second.client.call({ type: "open_session", sessionId: sessionId! });
    assert.equal((await result(second.client)).usage.totalTokens, 8);
  }
});

test("Durable live cancellation commits the late tool return and original auth failure", { timeout: 25_000 }, async t => {
  const env = durableEnv();
  const settlements = join(env.gateDir, "settlements");
  writeFileSync(join(env.agentDir, "extensions", "settled.ts"), `import { appendFileSync } from 'node:fs';
    export default pi => pi.on('agent_settled', event => appendFileSync(${JSON.stringify(settlements)}, String(event.aborted) + '\\n'));`);
  env.vars.PI_FAKE_HOLD_GATE_ON_ABORT = "before-commit";
  const { client } = await boot(t, env);
  const sessionId = await create(client, env);
  const history = async () => (await client.call({ type: "get_entries", sessionId })).data.entries;
  const state = async () => (await client.call({ type: "get_state", sessionId })).data;
  const toolResults = async () => (await history()).filter((row: { message?: { role: string } }) => row.message?.role === "toolResult");
  const assistants = async () => (await history()).filter((row: { message?: { role: string } }) => row.message?.role === "assistant");
  const before = gate(env, "before-commit");
  t.after(before.release);

  await client.call({ type: "prompt", sessionId, message: "tool before-commit" });
  await waitFor("effect with tool still running", before.started);
  const beforeTask = checkpoint(env, sessionId).find(row => row.kind === "pi.tool" && row.status === "running");
  assert.ok(beforeTask);
  assert.deepEqual(await toolResults(), []);
  const cancel = { type: "cancel_run", sessionId, expectedRunId: (await state()).runId, action: "abort", operationId: "before-commit" };
  const dequeue = await client.call({ ...cancel, action: "dequeue", operationId: "only-dequeue" });
  assert.equal(dequeue.data.status, "accepted");
  const aborted = join(env.gateDir, "before-commit.aborted");
  assert.equal(existsSync(aborted), false);
  const first = client.call(cancel);
  void first.catch(() => undefined);
  await waitFor("abort signal before tool result", () => existsSync(aborted));
  assert.deepEqual(await toolResults(), []);
  assert.equal((await client.call(cancel)).data.status, "pending_verification");
  const racing = await client.call({ ...cancel, operationId: "racing" });
  assert.equal(racing.data.status, "rejected");
  assert.match(racing.data.error, /run changed/);
  assert.ok(checkpoint(env, sessionId).every(row => !JSON.parse(String(row.record)).abortRequested));
  before.release();
  const settled = (await first).data;
  assert.equal(settled.status, "terminated");
  assert.deepEqual((await client.call(cancel)).data, settled);
  assert.equal(before.finished(), true);
  const [returned] = await toolResults();
  assert.equal(returned.message.isError, false);
  assert.equal(returned.message.content[0].text, "gate:before-commit");
  const outcome = JSON.parse(String(checkpoint(env, sessionId).find(row => row.id === beforeTask.id)?.record)).state.outcome;
  assert.equal(outcome.status, "completed");
  assert.equal(returned.id, String(outcome.result.entryId));
  assert.equal(llmCalls(env).length, 1);
  const [original, continuation] = await assistants();
  assert.equal(original.message.stopReason, "toolUse");
  assert.equal(continuation.parentId, returned.id);
  assert.equal(continuation.message.stopReason, "error");
  assert.equal(continuation.message.errorMessage, "This operation was aborted");
  assert.equal(continuation.message.usage.totalTokens, 0);
  assert.deepEqual(effects(env), ["before-commit"]);

  await client.call({ type: "prompt", sessionId, message: "fresh input after cancellation" });
  await waitFor("fresh answer", async () => (await client.call({ type: "get_last_assistant_text", sessionId })).data.text === "echo:fresh input after cancellation");
  const [, later] = readFileSync(env.logFile + ".requests", "utf8").trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(later.slice(-3, -1), [returned.message, continuation.message]);
  assert.equal(llmCalls(env).length, 2);
  await waitFor("both settlement hooks", () => existsSync(settlements) && readFileSync(settlements, "utf8").split("\n").length === 3);
  assert.equal(readFileSync(settlements, "utf8"), "true\nfalse\n");
});

test("Durable revocation during continuation setup preserves the committed return and stops the provider", { timeout: 25_000 }, async t => {
  const env = durableEnv();
  env.vars.PI_FAKE_HOLD_RESULT_CONTEXT = "gate:after-commit";
  const { client } = await boot(t, env);
  const sessionId = await create(client, env);
  const after = gate(env, "after-commit");
  const commitBoundary = gate(env, "after-tool-commit");
  t.after(() => { after.release(); commitBoundary.release(); });
  await client.call({ type: "prompt", sessionId, message: "tool after-commit" });
  await waitFor("tool running", after.started);
  after.release();
  await waitFor("result committed and next provider call held", commitBoundary.started);
  const close = client.call({ type: "close_session", sessionId });
  void close.catch(() => undefined);
  await waitFor("session writer is fenced", async () => !(await client.request({ type: "get_state", sessionId })).success);
  await waitFor("SDK close abort is committed", () => checkpoint(env, sessionId)
    .some(row => row.kind === "pi.generation" && JSON.parse(String(row.record)).abortRequested === true));
  commitBoundary.release();
  await close;
  await client.call({ type: "open_session", sessionId });
  const { data } = await client.call({ type: "get_entries", sessionId });
  assert.equal(data.entries.at(-1).message.content[0].text, "gate:after-commit");
  assert.equal(llmCalls(env).length, 1);
  assert.deepEqual(effects(env), ["after-commit"]);
});

test("Durable enforces input, provider and tool permission on the public route", { timeout: 30_000 }, async t => {
  const env = durableEnv();
  const { client, socket } = await boot(t, env);
  const sessionId = await create(client, env);
  const observer = await Client.connect(socket);
  t.after(() => observer.close());
  assert.equal((await observer.request({ type: "subscribe", sessionId })).success, true);

  const deny = await client.request({ type: "prompt", sessionId, messageId: "deny-admit", message: "deny admission" });
  assert.equal(deny.success, false);
  assert.match(deny.error!, /input permission check failed/);
  assert.deepEqual(checkpoint(env, sessionId), []);
  assert.deepEqual(llmCalls(env), []);

  await client.call({ type: "prompt", sessionId, messageId: "deny-effect", message: "deny provider" });
  await waitFor("provider refusal event", () => observer.events.some(row => row.sessionId === sessionId &&
    row.event.type === "prompt_error" && /context permission check failed/.test(row.event.error)));
  const receipt = await client.getHostedInputReceipt(sessionId, "deny-effect");
  assert.equal(receipt.history.status, "confirmed");
  assert.deepEqual(receipt.modelRequest, { status: "unknown" });
  assert.deepEqual(llmCalls(env), []);

  await client.call({ type: "prompt", sessionId, messageId: "deny-tool", message: "tool denied-tool" });
  await waitFor("blocked tool is represented as an error result", async () => (await client.call({ type: "get_messages", sessionId })).data.messages
    .some((message: { role: string; toolName?: string; isError?: boolean }) => message.role === "toolResult" && message.toolName === "gate" && message.isError));
  assert.equal(gate(env, "denied-tool").started(), false);
  assert.deepEqual(effects(env), []);
  assert.ok(llmCalls(env).some(call => call.messages.at(-1)?.text === "tool denied-tool"));
});

test("Durable restores the original tool checkpoint without a second provider or tool effect", { timeout: 35_000 }, async t => {
  const env = durableEnv();
  const first = await boot(t, env, "no-receipt");
  const sessionId = await create(first.client, env);
  const input = { type: "prompt", sessionId, messageId: "checkpoint", message: "tool durable-crash" };
  const reply = await first.client.request(input);
  assert.equal(reply.success, false);
  await waitFor("external effect", gate(env, "durable-crash").started);
  assert.deepEqual(effects(env), ["durable-crash"]);
  assert.equal(llmCalls(env).length, 1);
  const task = checkpoint(env, sessionId).find(row => row.kind === "pi.tool" && row.status === "running");
  assert.ok(task, "the real SDK stored a live tool checkpoint before the effect");
  const committedBeforeCrash = (await first.client.call({ type: "get_entries", sessionId })).data.entries;
  assert.deepEqual(committedBeforeCrash.map((entry: { type: string; message?: { role: string } }) => entry.message?.role ?? entry.type),
    ["thinking_level_change", "model_change", "system", "user", "assistant"]);
  assert.equal((await first.client.getHostedInputReceipt(sessionId, input.messageId)).recovery?.status, "pending_verification");
  await first.kill();

  const second = await boot(t, env);
  const reopened = await second.client.call({ type: "open_session", sessionId });
  assert.equal(reopened.data.executor, "pi-durable");
  const interrupted = checkpoint(env, sessionId).find(row => row.id === task.id);
  assert.equal(interrupted?.status, "terminal");
  const outcome = JSON.parse(String(interrupted?.record)).state.outcome;
  assert.equal(outcome.status, "aborted");
  const after = await second.client.getHostedInputReceipt(sessionId, input.messageId);
  assert.equal(after.recovery?.status, "pending_verification");
  assert.deepEqual(after.modelRequest, { status: "unknown" });
  const retry = await second.client.request({ ...input, retryOnly: true });
  assert.equal(retry.success, false);
  assert.match(retry.error!, /Pi outcome is unknown/);
  const { data } = await second.client.call({ type: "get_entries", sessionId });
  assert.deepEqual(data.entries, committedBeforeCrash);
  const db = new DatabaseSync(join(env.serverDir, "durable", `${sessionId}.sqlite`), { readOnly: true });
  try {
    const record = db.prepare("SELECT record FROM entries WHERE id = ?").get(outcome.result.entryId);
    const abortEntry = JSON.parse(String(record?.record));
    assert.equal(abortEntry.model[0].role, "toolResult");
    assert.equal(abortEntry.model[0].toolCallId, committedBeforeCrash.at(-1).message.content[0].id);
    assert.equal(abortEntry.data.diagnostics[0].code, "aborted");
  } finally { db.close(); }
  assert.equal(llmCalls(env).length, 1);
  assert.deepEqual(effects(env), ["durable-crash"]);

  await second.client.call({ type: "prompt", sessionId, messageId: "new-input", message: "explicit new input" });
  await waitFor("new input finishes", async () => (await second.client.call({ type: "get_last_assistant_text", sessionId })).data.text === "echo:explicit new input");
  assert.equal(llmCalls(env).length, 2);
  assert.deepEqual(effects(env), ["durable-crash"]);
  const [, later] = llmCalls(env);
  assert.deepEqual(later?.messages.slice(-3).map(message => message.role), ["user", "assistant", "user"]);
  const { data: latest } = await second.client.call({ type: "get_entries", sessionId });
  assert.equal(latest.entries[committedBeforeCrash.length].parentId, committedBeforeCrash.at(-1).id);
});

test("Durable scoped cancellation rejects a late request against an earlier run", { timeout: 30_000 }, async t => {
  const env = durableEnv();
  const { client } = await boot(t, env);
  const sessionId = await create(client, env);
  await client.call({ type: "prompt", sessionId, message: "tool cancel-first" });
  await waitFor("first effect is active", gate(env, "cancel-first").started);
  const first = (await client.call({ type: "get_state", sessionId })).data.runId;
  await client.call({ type: "cancel_run", sessionId, action: "abort", expectedRunId: first });
  assert.equal(gate(env, "cancel-first").finished(), true);
  assert.equal(llmCalls(env).length, 1);

  await client.call({ type: "prompt", sessionId, message: "tool cancel-second" });
  await waitFor("replacement effect is active", gate(env, "cancel-second").started);
  const second = (await client.call({ type: "get_state", sessionId })).data.runId;
  assert.notEqual(second, first);
  const late = await client.request({ type: "cancel_run", sessionId, action: "abort", expectedRunId: first });
  assert.equal(late.success, false);
  assert.match(late.error!, /run changed/);
  assert.equal(gate(env, "cancel-second").finished(), false);
  gate(env, "cancel-second").release();
  await waitFor("replacement completes", async () => (await client.call({ type: "get_last_assistant_text", sessionId })).data.text === "tool-done:gate:cancel-second");
  assert.deepEqual(effects(env), ["cancel-first", "cancel-second"]);
});

test("subscribers and tail receive complete turns before agent_end, including on replay", { timeout: 30_000 }, async t => {
  for (const executor of ["native", "pi-durable"] as const) {
    const env = makeEnv();
    const fake = join(env.agentDir, "extensions", "fake.ts");
    const source = readFileSync(fake, "utf8");
    const marker = 'stream.push({ type: "start",';
    assert.ok(source.includes(marker));
    writeFileSync(fake, source.replace(marker, `if (text === 'abort fixture' || text === 'error fixture') {
      const reason = text === 'abort fixture' ? 'aborted' : 'error';
      const error = {...message, content:[], stopReason:reason, errorMessage:reason};
      if (reason === 'aborted') stream.push({type:'start', partial:error});
      stream.push({type:'error', reason, error});
      return;
    }
    ${marker}`));
    const { client, socket } = await boot(t, env);
    const { sessionId } = await client.call({ type: "create_session", executor, cwd: env.cwd, model: { provider: "fake", modelId: "fake-1" } });
    assert.ok(sessionId);
    const observer = await Client.connect(socket);
    t.after(() => observer.close());
    const subscription = await observer.request({ type: "subscribe", sessionId });
    assert.equal(subscription.success, true);
    const cursor = (await client.call({ type: "get_state", sessionId })).data.lastSeq;
    const render = createRenderer();
    const check = async (prompt: string, roles: string[], final: { text: string } | { stopReason: string }) => {
      const offset = observer.events.length;
      await client.call({ type: "prompt", sessionId, message: prompt });
      await waitFor(`${executor} ${prompt} settles`, () => observer.events.slice(offset).some(row => row.event.type === "agent_settled"));
      const events = observer.events.slice(offset).map(row => row.event);
      const messages = events.filter(e => e.type === "message_end").map(e => e.message);
      assert.deepEqual(messages.map(m => m.role), roles);
      const boundaries = events.filter(e => ["agent_start", "message_start", "message_end", "agent_end", "agent_settled"].includes(e.type));
      assert.deepEqual(boundaries.map(e => [e.type, e.message?.role]), [
        ["agent_start", undefined],
        ...roles.flatMap(role => [["message_start", role], ["message_end", role]]),
        ["agent_end", undefined], ["agent_settled", undefined],
      ], `${executor} ${prompt}`);
      assert.deepEqual(boundaries.at(-2).messages, messages);
      if ("text" in final) assert.deepEqual(messages.at(-1).content, [{ type: "text", text: final.text }]);
      else assert.equal(messages.at(-1).stopReason, final.stopReason);
      const output = events.map(render).join("");
      assert.ok(output.includes(`\n> ${prompt}\n`));
      if ("text" in final) assert.ok(output.includes(`${final.text}\n\n-- turn ended --`));
    };
    await check("prior", ["system", "user", "assistant"], { text: "echo:prior" });
    gate(env, "lifecycle").release();
    await check("tool lifecycle", ["user", "assistant", "toolResult", "assistant"], { text: "tool-done:gate:lifecycle" });
    await check("abort fixture", ["user", "assistant"], { stopReason: "aborted" });
    await check("error fixture", ["user", "assistant"], { stopReason: "error" });
    assert.deepEqual(effects(env), ["lifecycle"]);
    const replay = await Client.connect(socket);
    t.after(() => replay.close());
    assert.equal((await replay.request({ type: "subscribe", sessionId, sinceSeq: cursor })).success, true);
    const lifecycle = (events: typeof observer.events) => events.filter(row => row.seq > cursor && /^(agent_|message_)/.test(row.event.type));
    await waitFor("replayed settlement", () => lifecycle(replay.events).filter(row => row.event.type === "agent_settled").length === 4);
    assert.deepEqual(lifecycle(replay.events), lifecycle(observer.events));
  }
});

test("queued successor lifecycle matches native on live and replayed subscriptions", { timeout: 25_000 }, async t => {
  const tails: string[] = [];
  for (const executor of ["native", "pi-durable"] as const) {
    const env = makeEnv();
    const { client, socket } = await boot(t, env);
    const { sessionId } = await client.call({ type: "create_session", executor, cwd: env.cwd, model: { provider: "fake", modelId: "fake-1" } });
    assert.ok(sessionId);
    const observer = await Client.connect(socket);
    t.after(() => observer.close());
    assert.equal((await observer.request({ type: "subscribe", sessionId })).success, true);
    const held = gate(env, "first");
    t.after(held.release);
    await client.call({ type: "prompt", sessionId, message: "tool first" });
    await waitFor("first tool", held.started);
    await client.call({ type: "follow_up", sessionId, message: "next" });
    held.release();
    await waitFor("queue drains", () => observer.events.some(row => row.event.type === "agent_settled"));
    const events = observer.events.map(row => row.event);
    const pairs = ["system", "user", "assistant", "toolResult", "assistant", "user", "assistant"];
    const lifecycle = events.filter(event => /^(agent_(start|end|settled)|message_(start|end))$/.test(event.type));
    assert.deepEqual(lifecycle.map(event => [event.type, event.message?.role]), [
      ["agent_start", undefined], ...pairs.flatMap(role => [["message_start", role], ["message_end", role]]),
      ["agent_end", undefined], ["agent_settled", undefined],
    ], executor);
    const messages = events.filter(event => event.type === "message_end").map(event => event.message);
    assert.deepEqual(lifecycle.at(-2).messages, messages);
    assert.deepEqual(messages.slice(4).map(message => message.content), [
      [{ type: "text", text: "tool-done:gate:first" }], [{ type: "text", text: "next" }], [{ type: "text", text: "echo:next" }],
    ]);
    assert.deepEqual(effects(env), ["first"]);
    const replay = await Client.connect(socket);
    t.after(() => replay.close());
    assert.equal((await replay.request({ type: "subscribe", sessionId, sinceSeq: 0 })).success, true);
    await waitFor("queued lifecycle replay", () => replay.events.some(row => row.event.type === "agent_settled"));
    const firstSeq = observer.events[0].seq;
    assert.deepEqual(replay.events.filter(row => row.seq >= firstSeq), observer.events);
    const tail = events.map(createRenderer()).join("");
    assert.equal(replay.events.map(row => row.event).map(createRenderer()).join(""), tail);
    tails.push(tail);
  }
  assert.equal(tails[1], tails[0]);
});

test("a queued Durable successor rotates its cancellation target within the public lifecycle", { timeout: 25_000 }, async t => {
  const env = makeEnv();
  const { client, socket } = await boot(t, env);
  const sessionId = await create(client, env);
  const observer = await Client.connect(socket);
  t.after(() => observer.close());
  assert.equal((await observer.request({ type: "subscribe", sessionId })).success, true);
  const first = gate(env, "first");
  const next = gate(env, "next");
  t.after(() => { first.release(); next.release(); });
  await client.call({ type: "prompt", sessionId, message: "tool first" });
  await waitFor("first tool", first.started);
  const original = (await client.call({ type: "get_state", sessionId })).data.runId;
  await client.call({ type: "follow_up", sessionId, message: "tool next", messageId: "queued-next" });
  first.release();
  await waitFor("successor tool", next.started);
  const current = (await client.call({ type: "get_state", sessionId })).data.runId;
  assert.notEqual(current, original);
  await waitFor("published successor target", () => observer.events.some(row => row.event.type === "queue_update" && row.event.runId === current));
  const stale = await client.call({ type: "cancel_run", sessionId, action: "abort", expectedRunId: original, operationId: "late-abort" });
  assert.equal(stale.data.status, "rejected");
  assert.equal(observer.events.some(row => row.event.type === "agent_end"), false);
  next.release();
  await waitFor("settlement", () => observer.events.some(row => row.event.type === "agent_settled"));
  assert.deepEqual(effects(env), ["first", "next"]);
  const receipt = await client.getHostedInputReceipt(sessionId, "queued-next");
  assert.equal(receipt.history.status, "confirmed");
  assert.equal(receipt.modelRequest.status, "confirmed");
});

test("Durable finishes agent_settled before admitting another prompt", { timeout: 20_000 }, async t => {
  const env = makeEnv();
  env.vars.PI_FAKE_DURABLE_FOCUSED = "0";
  const { client, socket } = await boot(t, env);
  const sessionId = await create(client, env);
  const observer = await Client.connect(socket);
  t.after(() => observer.close());
  assert.equal((await observer.request({ type: "subscribe", sessionId })).success, true);
  const held = gate(env, "settle");
  writeFileSync(join(env.gateDir, "settle.hold"), "1");
  t.after(held.release);

  await client.call({ type: "prompt", sessionId, message: "first turn" });
  await waitFor("the settled handler is held", held.started);
  assert.equal((await client.call({ type: "get_last_assistant_text", sessionId })).data.text, "echo:first turn");
  const next = client.call({ type: "prompt", sessionId, messageId: "next-turn", message: "second turn" });
  void next.catch(() => undefined);
  const receipt = await waitFor("the next prompt has reached the ledger", async () => {
    try { return await client.getHostedInputReceipt(sessionId, "next-turn"); }
    catch (error) {
      if (!(error instanceof Error) || !/No hosted input/.test(error.message)) throw error;
    }
  });
  assert.deepEqual(receipt.handedToPi, { status: "unknown" });
  assert.deepEqual(llmCalls(env).map(call => call.messages.at(-1)?.text), ["first turn"]);
  assert.equal(observer.events.some(row => row.event.type === "agent_settled"), false);

  held.release();
  assert.equal((await next).data.disposition, "started");
  await waitFor("both committed turns settle", () => observer.events.filter(row => row.event.type === "agent_settled").length === 2);
  assert.deepEqual(llmCalls(env).map(call => call.messages.at(-1)?.text), ["first turn", "second turn"]);
  const boundaries = observer.events.map(row => row.event.type).filter(type => type === "agent_start" || type === "agent_settled");
  assert.deepEqual(boundaries, ["agent_start", "agent_settled", "agent_start", "agent_settled"]);
});
