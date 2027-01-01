import assert from "node:assert/strict";
import test from "node:test";
import { openKvSession, providers } from "./kv-session.mjs";
import { assertPrefix, requestParts, toolNames } from "./kv-prefix.mjs";

for (const api of providers) {
  for (const automatic of [false, true]) test(`${api}: ${automatic ? "automatic" : "one-shot"} workflow`, { timeout: 30_000 }, async t => {
    const fixture = await openKvSession(t, api, { settings: automatic ? { dynamicWorkflow: "on" } : {} });
    const { session, capture, queueTool } = fixture;
    const [initial] = await capture("initial", () => session.prompt("Hello."));
    assert.equal(toolNames(initial).includes("dynamic_workflow"), automatic, "initial workflow tool eligibility");
    const definition = { objective: "Run the checks", criteria: ["Checks passed"],
      steps: [{ id: "build", title: "Build package", output: "Build log" }] };
    const run = () => {
      const result = session.messages.findLast(message => message.role === "toolResult" && message.toolName === "dynamic_workflow");
      assert.equal(result?.isError, false, "workflow call did not succeed");
      return result.details.run;
    };

    queueTool("dynamic_workflow", { action: "define", definition });
    const define = await capture("define", () => session.prompt(automatic ? "Plan and execute a workflow." : "/harness-settings dynamic-workflow"), 2);
    const accepted = run();
    assert.equal(accepted.objective, definition.objective);
    queueTool("dynamic_workflow", { action: "submit", step: "build", runId: accepted.id, revision: accepted.revision, result: "Built" });
    const submit = await capture("submit", () => session.prompt("Record the build."), 2);
    const submitted = run();
    assert.equal(submitted.history.at(-1).result, "Built");
    queueTool("dynamic_workflow", { action: "finish", runId: accepted.id, revision: submitted.revision,
      evidence: [{ criterion: "Checks passed", result: "Build verified" }] });
    const finish = await capture("finish", () => session.prompt("Finish the workflow."), 2);
    assert.ok(run().evidence);
    const ordinary = await capture("ordinary", () => session.prompt("Explain the result."));
    for (const [index, request] of [...finish, ...ordinary].entries()) {
      assert.ok(toolNames(request).includes("dynamic_workflow"), `finish and ordinary follow-up request ${index + 1} lost dynamic_workflow`);
    }
    const requests = [...(automatic ? [initial] : []), ...define, ...submit, ...finish, ...ordinary];
    for (let i = 1; i < requests.length; i++) assertPrefix(requests[i - 1], requests[i], `workflow request ${i + 1}`);
    if (!automatic) {
      await assert.rejects(() => fixture.call("dynamic_workflow", { action: "define", definition }), /Automatic workflows are off/);
    }
  });

  for (const omit of [false, true]) test(`${api}: ${omit ? "missing compaction control" : "compaction and reload"}`, { timeout: 30_000 }, async t => {
    const { session, capture, outputs, requests } = await openKvSession(t, api);
    const old = "OLD_INVENTORY_1454";
    const kept = "RECENT_RECORD_1454";
    const summary = "Compact inventory summary 1454.";
    await capture("old", () => session.prompt(`${old} ${"Inventory item ".repeat(100)}`));
    await capture("recent", () => session.prompt(`${kept} ${"Recent record ".repeat(60)}`));
    const before = requests.at(-1);
    assert.match(JSON.stringify(requestParts(before).history), new RegExp(old));
    if (!omit) {
      outputs.push({ text: summary });
      await capture("auxiliary compaction summary", () => session.compact());
    }
    const [baseline] = await capture("post-compaction", () => session.prompt("Read the summary."));
    const verifyCompaction = () => {
      const entry = session.sessionManager.getBranch().findLast(entry => entry.type === "compaction");
      const history = JSON.stringify(requestParts(baseline).history);
      assert.ok(entry?.summary === summary && history.includes(summary) && !history.includes(old) && history.includes(kept),
        "compaction evidence missing from persisted branch or outbound request");
      assertPrefix(before, baseline, "first post-compaction foreground request", { newHistory: true });
    };
    if (omit) return assert.throws(verifyCompaction, /compaction evidence missing/);
    verifyCompaction();
    const [one] = await capture("follow-up one", () => session.prompt("What was retained?"));
    const [two] = await capture("follow-up two", () => session.prompt("Check it again."));
    await capture("reload resources", () => session.reload(), 0);
    const [reloaded] = await capture("after reload", () => session.prompt("Continue after reload."));
    assertPrefix(baseline, one, "follow-up one");
    assertPrefix(one, two, "follow-up two");
    assertPrefix(two, reloaded, "after reload");
  });
}
