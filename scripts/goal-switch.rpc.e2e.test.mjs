import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { RpcClient } from "@earendil-works/pi-coding-agent";

const root = fileURLToPath(new URL("../", import.meta.url));
const next = "/skill:rush-issues #1372";
const original = "Verify the original receipt against the delivery record before closing this task";
const receiptRead = "Read original-receipt.txt";
const isDialog = event => event.type === "extension_ui_request" && event.method === "confirm";
const isSettled = event => event.type === "agent_settled";

// Keep model traffic offline. A second RPC command releases the busy run, so
// the client can exercise real steering without depending on token timing.
function provider() {
  return `import { createFauxCore, fauxAssistantMessage, fauxToolCall } from ${JSON.stringify(import.meta.resolve("@earendil-works/pi-ai"))};
export default function (pi) {
  let release, ui;
  const gate = new Promise(resolve => { release = resolve; });
  pi.registerCommand("release-probe", { handler: async () => release() });
  const core = createFauxCore({ provider: "probe", api: "rpc-test", models: [{ id: "local" }] });
  core.setResponses(Array.from({ length: 10 }, () => async context => {
    // Harness can append a Goal reminder after the expanded user prompt.
    const turn = context.messages.slice(context.messages.findLastIndex(m => m.role === "assistant") + 1);
    const text = JSON.stringify(turn);
    const result = turn.find(m => m.role === "toolResult");
    if (result?.isError) throw new Error(JSON.stringify(result.content));
    const kind = result?.toolName === "update_goal" ? "checked" : result ? "tool"
      : text.includes("RPC switch fixture") && text.includes("#1372") ? "skill"
      : text.includes("Busy task") ? "busy" : text.includes(${JSON.stringify(original)}) ? "seed" : "unexpected";
    ui.notify("model:" + kind);
    if (kind === "busy") await gate;
    if (kind === "seed") return fauxAssistantMessage([fauxToolCall("update_goal", {
      status: "check", scopeAction: { kind: "validate", criterionId: "objective",
        gap: "The original receipt has not been inspected against the delivery record.",
        smallestAction: ${JSON.stringify(receiptRead)}, verification: { readPath: "original-receipt.txt" },
        returnCondition: "The receipt can be compared with the delivery record." },
    })], { stopReason: "toolUse" });
    if (kind === "checked") {
      if (result.details?.ok !== true) throw new Error(JSON.stringify(result.content));
      return fauxAssistantMessage([fauxToolCall("update_todo", {
        todo: [{ step: ${JSON.stringify(receiptRead)}, status: "pending" }],
      })], { stopReason: "toolUse" });
    }
    return fauxAssistantMessage(kind + " done");
  }));
  pi.registerProvider("probe", { baseUrl: "http://localhost:0", apiKey: "offline", api: "rpc-test",
    streamSimple: core.streamSimple, models: [{ id: "local", name: "Local", reasoning: false, input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 4096 }] });
  pi.on("session_start", async (_event, ctx) => {
    ui = ctx.ui;
    if (!(await pi.setModel(ctx.modelRegistry.find("probe", "local")))) throw new Error("Local model unavailable");
  });
}`;
}

async function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), "goal-rpc-"));
  const skill = join(cwd, "rush-issues.md");
  const model = join(cwd, "provider.mjs");
  writeFileSync(skill, "---\nname: rush-issues\ndescription: RPC switch test\nmetadata:\n  workflow-role: coordinator\n---\nRPC switch fixture\n");
  writeFileSync(join(cwd, "original-receipt.txt"), "Delivery record: original receipt matched.\n");
  writeFileSync(model, provider());
  const client = new RpcClient({ cwd, cliPath: join(root, "node_modules/@earendil-works/pi-coding-agent/dist/cli.js"),
    env: { PI_CODING_AGENT_DIR: join(cwd, "agent"), PI_OFFLINE: "1", OPENAI_API_KEY: "offline" },
    args: ["--approve", "--no-session", "--no-context-files", "--no-skills", "--skill", skill, "--no-extensions",
      "-e", join(root, "packages/pi-better-goal/src/index.ts"),
      "-e", join(root, "packages/pi-better-harness/extensions/task-context/index.ts"), "-e", model] });
  t.after(async () => { await client.stop(); rmSync(cwd, { recursive: true, force: true }); });
  const events = [];
  client.onEvent(event => events.push(event));
  await client.start();
  assert.equal((await client.getState()).model?.provider, "probe");
  const calls = () => events.filter(e => e.method === "notify" && e.message.startsWith("model:")).map(e => e.message.slice(6));
  function waitFor(predicate, from = events.length) {
    const seen = events.slice(from).find(predicate);
    if (seen) return Promise.resolve(seen);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        unsubscribe();
        reject(new Error(`Missing RPC event. Received ${events.slice(from).map(e => e.method ?? e.type).join(", ")}`));
      }, 15000);
      const unsubscribe = client.onEvent(event => {
        if (!predicate(event)) return;
        clearTimeout(timer);
        unsubscribe();
        resolve(event);
      });
    });
  }
  async function state() {
    const { entries } = await client.getEntries();
    const latest = (key, kind) => entries.findLast(e => e.customType === key && (!kind || e.data?.kind === kind))?.data;
    return { goal: latest("pi-better-goal", "set")?.goal, owner: latest("pi-better-workflow")?.owner,
      plan: latest("pi-better-plan"), outcome: latest("pi-better-harness:outcome")?.outcome };
  }
  // RpcClient 1.0 exposes UI events but no public reply helper. UI responses
  // echo the dialog ID and do not receive a normal command response.
  function reply(dialog, answer) {
    assert.ok(dialog.id);
    assert.equal(dialog.title, "Replace active goal?");
    assert.ok(dialog.message.includes(next));
    client.process.stdin.write(JSON.stringify({ type: "extension_ui_response", id: dialog.id, ...answer }) + "\n");
  }
  async function checkDelivery() {
    const users = (await client.getMessages()).filter(m => m.role === "user");
    const inputs = users.map(m => JSON.stringify(m.content));
    const delivered = inputs.filter(text => text.includes("RPC switch fixture"));
    assert.equal(delivered.length, 1);
    assert.ok(delivered[0].includes("#1372"));
    assert.ok(!inputs.some(text => text.includes("#999")));
  }
  return { client, events, calls, waitFor, state, reply, checkDelivery };
}

test("RPC preserves a paused Goal and Todo on cancel or refusal and switches exactly once", async t => {
  const { client, events, calls, waitFor, state, reply, checkDelivery } = await fixture(t);
  const start = events.length;
  await client.prompt(`/goal ${original}`);
  await waitFor(isSettled, start);
  await client.prompt("/goal pause");
  const old = await state();
  assert.equal(old.goal.status, "paused");
  assert.equal(old.goal.objective, original);
  assert.equal(old.outcome.goalId, old.goal.goalId);
  assert.equal(old.plan?.plan.steps[0].step, receiptRead);
  assert.equal(old.plan.plan.steps[0].status, "pending");
  assert.deepEqual(calls(), ["seed", "checked", "tool"]);
  for (const [message, answer] of [[next, { cancelled: true }], [`/goal ${next}`, { confirmed: false }], [next, { confirmed: true }]]) {
    const from = events.length;
    const submitted = client.prompt(message);
    const dialog = await waitFor(isDialog, from);
    assert.ok(dialog.message.includes(old.goal.objective));
    assert.deepEqual(await state(), old);
    assert.deepEqual(calls(), ["seed", "checked", "tool"]);
    reply(dialog, answer);
    assert.equal(await submitted, answer.confirmed ? "started" : "handled");
    if (answer.confirmed) await waitFor(isSettled, from);
    else assert.deepEqual(await state(), old);
  }
  const active = await state();
  assert.notEqual(active.goal.goalId, old.goal.goalId);
  assert.equal(active.goal.status, "active");
  assert.equal(active.goal.objective, next);
  assert.equal(active.outcome.goalId, active.goal.goalId);
  assert.equal(active.owner.name, "rush-issues");
  assert.equal(active.plan.kind, "clear");
  assert.equal(await client.prompt(next), "handled");
  assert.deepEqual(await state(), active);
  assert.equal(events.filter(isDialog).length, 3);
  assert.deepEqual(calls(), ["seed", "checked", "tool", "skill"]);
  await checkDelivery();
});

test("RPC defers a busy switch, refuses a competing request and delivers the accepted skill once", async t => {
  const { client, events, calls, waitFor, state, reply, checkDelivery } = await fixture(t);
  const start = events.length;
  await client.prompt("/goal Busy task");
  await waitFor(e => e.method === "notify" && e.message === "model:busy", start);
  assert.equal((await client.getState()).isStreaming, true);
  assert.equal(await client.steer(next), "handled");
  assert.equal(await client.followUp("/skill:rush-issues #999"), "handled");
  assert.ok(events.some(e => e.method === "notify" && e.message.includes("not queued")));
  assert.equal(events.filter(isDialog).length, 0);
  assert.equal((await state()).goal.objective, "Busy task");
  const from = events.length;
  await client.prompt("/release-probe");
  const dialog = await waitFor(isDialog, from);
  assert.ok(dialog.message.includes("Busy task"));
  assert.deepEqual(calls(), ["busy"]);
  reply(dialog, { confirmed: true });
  await waitFor(e => e.method === "notify" && e.message === "model:skill", from);
  const skill = events.findIndex(e => e.message === "model:skill");
  await waitFor(isSettled, skill);
  const active = await state();
  assert.equal(active.goal.objective, next);
  assert.equal(active.owner.name, "rush-issues");
  assert.equal(events.filter(isDialog).length, 1);
  assert.deepEqual(calls(), ["busy", "skill"]);
  await checkDelivery();
});