import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";
import { openKvSession, providers } from "./kv-session.mjs";
import { startBackground } from "./kv-background.mjs";
import { assertPrefix, enginePrompt, requestDigests, requestParts, toolNames } from "./kv-prefix.mjs";
import { startEngine } from "./kv-engine.mjs";
import { goal20kControlTrial, goal20kTrial, validateTrial } from "./kv-measurement.mjs";

const longInput = "The cat sat on the mat. ".repeat(570);
const goal = "Inspect the synthetic inventory";
const priorRegression = "Some background tasks are executing for the current Goal. Do not launch duplicate work.";

function rewriteSystem(request) {
  const rewritten = structuredClone(request);
  const first = requestParts(rewritten).history[0];
  assert.equal(typeof first.content, "string");
  first.content += `\n${priorRegression}`;
  return rewritten;
}

function withdrawResume(request) {
  const rewritten = structuredClone(request);
  rewritten.body.tools = rewritten.body.tools.filter(tool => (tool.function?.name ?? tool.name) !== "goal_resume");
  return rewritten;
}

for (const api of providers) test(`${api}: measured Goal cache reuse`, { timeout: 195_000 }, async t => {
  const cache = process.env.PI_KV_CACHE;
  const evidence = process.env.PI_KV_REPORT_DIR;
  assert.ok(cache && evidence, "Set PI_KV_CACHE and PI_KV_REPORT_DIR for the measured workload");
  const work = join(resolve(evidence), api);
  mkdirSync(resolve(evidence), { recursive: true });
  mkdirSync(work, { mode: 0o700 });
  const expected = goal20kTrial(api);
  const plan = expected.turns;
  const report = { version: 1, case: "warm-kv-20k", provider: api, candidate: process.env.PI_KV_CANDIDATE,
    expected, status: "failed", turns: [], controls: [] };
  const started = performance.now();
  let engine;
  t.after(async () => {
    report.wallMs = performance.now() - started;
    writeFileSync(join(work, "report.json"), `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
    await engine?.close();
  });
  const captures = [];
  const capturedTurns = [];
  const fixture = await openKvSession(t, api, { tools: ["get_goal", "update_goal", "goal_resume", "get_todo", "bg_task_spawn", "bg_task_status"] });
  const { session, capture, queueTool, outputs } = fixture;
  const turn = async (id, text, continuations = []) => {
    const ids = [id, ...continuations];
    const requests = await capture(id, () => session.prompt(text), ids.length);
    capturedTurns.push(...ids);
    captures.push(...requests);
    return requests.at(-1);
  };
  const historyContains = (req, value) => JSON.stringify(requestParts(req).history).includes(value);
  const appended = (before, after) => JSON.stringify(requestParts(after).history.slice(requestParts(before).history.length));
  try {
    await capture("start Goal outside measured trial", () => session.prompt(`/goal ${goal}`));
    const initial = await turn("initial", `SYNTHETIC_INVENTORY_1454 ${longInput}`);
    assert.ok(toolNames(initial).includes("goal_resume"));
    await turn("ordinary", "Describe the inventory.");
    const first = await startBackground(fixture, "first-check", false);
    const second = await startBackground(fixture, "second-check", false);
    const active = await turn("active", "Which checks are still running?");
    for (const task of [first, second]) assert.ok(historyContains(active, task.id), "Goal active guidance missing task");
    await first.complete();
    const partial = await turn("partial-completion", "Has the first check finished?");
    assert.ok(appended(active, partial).includes(second.id) && !appended(active, partial).includes(first.id), "partial completion guidance missing");
    await second.complete();
    const drain = await turn("drained", "Have the checks drained?");
    assert.match(appended(partial, drain), /superseded|replaces earlier/i, "drain guidance missing");
    const handback = await fixture.call("update_goal", { status: "human", nextAction: "Approve the next check" });
    assert.equal(handback.details?.ok, true, "Goal handback did not pause execution");
    const paused = await turn("paused", "Explain the pause.");
    assert.ok(historyContains(paused, "is paused"), "pause guidance missing");
    await turn("paused-question", "What remains to do? This is a question.");
    queueTool("goal_resume", { reason: "User explicitly asked to resume" });
    await turn("resume", "Go ahead and resume the Goal.", ["resume-tool-result", "resume-follow-up"]);
    const resume = session.messages.findLast(message => message.role === "toolResult" && message.toolName === "goal_resume");
    assert.equal(resume?.details?.goal?.status, "active");
    await turn("resumed-conversation", "Summarize where we are now.");
    outputs.push({ text: "Inventory and checks summarized successfully." });
    await capture("auxiliary compaction", () => session.compact());
    const compacted = await turn("compaction-baseline", "Read the compacted history.");
    assert.ok(session.sessionManager.getBranch().some(entry => entry.type === "compaction") &&
      historyContains(compacted, "Inventory and checks summarized successfully.") && !historyContains(compacted, "SYNTHETIC_INVENTORY_1454"),
    "missing compaction evidence");
    await turn("compaction-follow-up", "Check the summary once more.");
    await capture("reload", () => session.reload(), 0);
    await turn("reload-follow-up", "Continue after reload.");
    assert.deepEqual(capturedTurns, plan.map(turn => turn.id), "captured foreground turns differ from committed trial");

    const path = `body.${requestParts(initial).key}`;
    assert.throws(() => assertPrefix(captures[1], rewriteSystem(captures[2]), "1417 system control"),
      error => error.message.startsWith(`1417 system control: cached prefix changed at ${path}[0]`));
    assert.throws(() => assertPrefix(captures[4], withdrawResume(captures[5]), "1417 tool control"), /1417 tool control: cached prefix changed at body.tools\[/);
    report.controls.push({ id: "1417-system" }, { id: "1417-tool" });

    engine = await startEngine({ cache: resolve(cache), work });
    report.engine = engine.identity;
    const rowFor = async (trial, planned, request) => {
      const digests = requestDigests(request);
      const observed = await engine.observe(enginePrompt(request), planned.eligibility === "cold" ? expected : undefined);
      const { engine: kind, engineSha256, modelSha256, context } = engine.identity;
      return { trial, turn: planned.id, eligibility: planned.eligibility, digests, engine: kind, engineSha256, modelSha256, context,
        ...observed, ratio: observed.cache_n / observed.total };
    };
    for (const [i, request] of captures.entries()) {
      const planned = plan[i];
      if (i) assertPrefix(captures[i - 1], request, `${api}/${planned.id}`, { newHistory: planned.eligibility === "post-compaction" });
      report.step = planned.id;
      report.turns.push(await rowFor(expected.trial, planned, request));
    }
    validateTrial(expected, engine.identity, report.turns);

    // The engine still finds a long prefix after a late rewrite. The provider comparison must fail independently.
    const rewrite = goal20kControlTrial(expected, "late-rewrite");
    const last = captures.at(-1);
    const rewritten = structuredClone(last);
    const items = requestParts(rewritten).history;
    const end = items.at(-1);
    if (typeof end.content === "string") end.content += " A bounded rewrite.";
    else end.content.at(-1).text += " A bounded rewrite.";
    const hit = await rowFor(rewrite.trial, rewrite.turns[0], rewritten);
    validateTrial(rewrite, engine.identity, [hit]);
    assert.throws(() => assertPrefix(last, rewritten, "late rewrite"), /late rewrite: cached prefix changed at body\./);
    report.controls.push({ id: "late-rewrite", observed: hit });
    // Intentionally use a small independent probe for the detector control.
    // Warm the probe, then force a real slot miss on its identical input.
    const historyKey = requestParts(last).key;
    const short = { headers: {}, body: { model: last.body.model, [historyKey]: [{ role: "user", content: "Check the inventory." }] } };
    report.step = "cache-erased";
    await engine.observe(enginePrompt(short));
    await engine.reset();
    const erased = goal20kControlTrial(expected, "cache-erased");
    const miss = await rowFor(erased.trial, erased.turns[0], short);
    assert.throws(() => validateTrial(erased, engine.identity, [miss]), /reuse .* must exceed 0.95/);
    report.controls.push({ id: "cache-erased", observed: miss });
    report.status = "passed";
  } catch (error) {
    report.failure = error.message;
    throw error;
  }
});
