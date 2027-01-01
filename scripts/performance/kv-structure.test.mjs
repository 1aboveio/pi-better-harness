import assert from "node:assert/strict";
import test from "node:test";
import { getCurrentSystemMessage } from "@earendil-works/pi-ai";
import { openKvSession, providers } from "./kv-session.mjs";
import { assertPrefix, enginePrompt, requestParts, toolNames } from "./kv-prefix.mjs";

function assertSerializedConditioning(before, appended) {
  assert.ok(enginePrompt(appended).startsWith(enginePrompt(before)), "ordinary history should append to the replayed input");
  assertPrefix(before, appended, "ordinary append");

  const reordered = structuredClone(appended);
  const index = toolNames(reordered).indexOf("update_todo");
  const tool = reordered.body.tools[index];
  const schema = (tool.function ?? tool).parameters;
  assert.ok(Object.keys(schema.properties).length > 1, "expected a tool schema with ordered properties");
  schema.properties = Object.fromEntries(Object.entries(schema.properties).reverse());
  assert.equal(enginePrompt(reordered).startsWith(enginePrompt(before)), false);
  assert.throws(() => assertPrefix(before, reordered, "reordered tool schema"), {
    message: `reordered tool schema: cached prefix changed at body.tools[${index}]${tool.function ? ".function" : ""}.parameters.properties`,
  });

  const reorderedSettings = structuredClone(appended);
  reorderedSettings.body = Object.fromEntries(Object.entries(reorderedSettings.body).reverse());
  assert.equal(enginePrompt(reorderedSettings).startsWith(enginePrompt(before)), false);
  assert.throws(() => assertPrefix(before, reorderedSettings, "reordered settings"), { message: "reordered settings: cached prefix changed at body" });

  const { key } = requestParts(before);
  const rewritten = structuredClone(appended);
  const userIndex = rewritten.body[key].findIndex(item => item.role === "user");
  const { content, ...item } = rewritten.body[key][userIndex];
  rewritten.body[key][userIndex] = { ...item, private_field_value: content };
  assert.throws(() => assertPrefix(before, rewritten, "rewritten history"), {
    message: `rewritten history: cached prefix changed at body.${key}[${userIndex}]`,
  });
}

for (const api of providers) {
  for (const automatic of [false, true]) test(`${api}: ${automatic ? "automatic" : "one-shot"} workflow`, { timeout: 30_000 }, async t => {
    const fixture = await openKvSession(t, api, { settings: automatic ? { dynamicWorkflow: "on" } : {} });
    const { session, capture, queueTool } = fixture;
    const [initial] = await capture("initial", () => session.prompt("Hello."));
    assert.equal(toolNames(initial).includes("dynamic_workflow"), automatic, "initial workflow tool eligibility");
    assert.equal(Boolean(getCurrentSystemMessage(session.messages)?.sections?.dynamic_workflow), automatic, "initial workflow section eligibility");
    const definition = { objective: "Run the checks", criteria: ["Checks passed"],
      steps: [{ id: "build", title: "Build package", output: "Build log" }] };
    const run = () => {
      const result = session.messages.findLast(message => message.role === "toolResult" && message.toolName === "dynamic_workflow");
      assert.equal(result?.isError, false, "workflow call did not succeed");
      return result.details.run;
    };

    queueTool("dynamic_workflow", { action: "define", definition });
    const define = await capture("define", () => session.prompt(automatic ? "Plan and execute a workflow." : `/harness-settings dynamic-workflow ${definition.objective}`), 2);
    const section = getCurrentSystemMessage(session.messages)?.sections?.dynamic_workflow;
    assert.ok(section?.includes("dynamic_workflow action define") && section.includes("submit its required output"),
      "before_agent_start must publish workflow planning and execution in sections.dynamic_workflow");
    const { history } = requestParts(define[0]);
    assert.ok(history.some(item => ["system", "developer"].includes(item.role) &&
      JSON.stringify(item.content).includes("<dynamic_workflow>")), "provider system instructions must include the named section");
    if (!automatic) {
      const objective = `Plan a dynamic workflow for the current task.\n${definition.objective}`;
      const { content } = history.findLast(item => item.role === "user");
      const text = typeof content === "string" ? content : content.map(part => part.text).join("\n");
      assert.equal(text, objective, "one-shot user input contains only the task request");
    }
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
    if (automatic) assertSerializedConditioning(initial, define[0]);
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
