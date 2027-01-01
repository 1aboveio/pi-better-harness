import assert from "node:assert/strict";
import { getCurrentSystemMessage } from "@earendil-works/pi-ai";
import { assertPrefix, requestParts, toolNames } from "./kv-prefix.mjs";

export async function exerciseWorkflow(fixture, { automatic = false, afterActivation } = {}) {
  const { session, capture, queueTool } = fixture;
  const [initial] = await capture("initial", () => session.prompt("Hello."));
  assert.equal(toolNames(initial).includes("dynamic_workflow"), automatic, "initial workflow tool eligibility");
  assert.equal(Boolean(getCurrentSystemMessage(session.messages)?.sections?.dynamic_workflow), automatic, "initial workflow section eligibility");
  const definition = { objective: "Run the checks", criteria: ["Checks passed"],
    steps: [{ id: "build", title: "Build package", output: "Build log" }] };
  const result = () => session.messages.findLast(message => message.role === "toolResult" && message.toolName === "dynamic_workflow");
  const run = () => {
    const last = result();
    assert.equal(last?.isError, false, "workflow call did not succeed");
    return last.details.run;
  };

  queueTool("dynamic_workflow", { action: "define", definition });
  const define = await capture("define", () => session.prompt(automatic ? "Plan and execute a workflow." : `/harness-settings dynamic-workflow ${definition.objective}`), 2);
  assert.ok(toolNames(define[0]).includes("dynamic_workflow"), "activation must expose the workflow tool on its first request");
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
  await afterActivation?.();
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
  if (!automatic) {
    queueTool("dynamic_workflow", { action: "define", definition });
    const refused = await capture("unauthorized second definition", () => session.prompt("Repeat the checks."), 2);
    const rejection = result();
    assert.ok(rejection?.isError, "the available tool must refuse another definition without explicit activation");
    assert.ok(rejection.content.some(block => block.type === "text" && block.text.includes("Automatic workflows are off")));
    requests.push(...refused);
  }
  for (let i = 1; i < requests.length; i++) assertPrefix(requests[i - 1], requests[i], `workflow request ${i + 1}`);
  return [initial, define[0]];
}
