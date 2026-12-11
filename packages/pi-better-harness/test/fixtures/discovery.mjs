import { mkdir, realpath } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { ModelRuntime, SessionManager } from "@earendil-works/pi-coding-agent";

export const behavior = "Find where the agent kept rerunning tests after acceptance passed";

export async function localDiscoveryModel(t, agentDir, respond) {
  const requests = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    requests.push(body);
    try {
      const reply = await respond(body);
      const choice = typeof reply === "string" ? {delta:{content:reply}, finish_reason:"stop"}
        : {delta:{tool_calls:[{index:0, id:`review-${requests.length}`, type:"function", function:reply}]}, finish_reason:"tool_calls"};
      res.writeHead(200, {"content-type":"text/event-stream"});
      res.end(`data: ${JSON.stringify({choices:[{index:0,...choice}]})}\n\ndata: [DONE]\n\n`);
    } catch (error) {
      res.writeHead(400, {"content-type":"application/json"});
      res.end(JSON.stringify({error:{message:error.message}}));
    }
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const runtime = await ModelRuntime.create({ credentials:new InMemoryCredentialStore(), refreshOnCreate:false,
    modelsPath:join(agentDir, "fixture-models.json"), modelsStorePath:join(agentDir, "fixture-models-store.json") });
  runtime.registerProvider("fixture", {api:"openai-completions", apiKey:"fixture", baseUrl:`http://127.0.0.1:${server.address().port}/v1`,
    models:[{id:"local", name:"Local", reasoning:false, input:["text"], contextWindow:32768, maxTokens:4096,
      cost:{input:0, output:0, cacheRead:0, cacheWrite:0}}]});
  return {runtime, requests};
}

export async function discoverySession(agentDir, { kind = "positive", issue = "#31", phrase, workspace = agentDir, retainedInputs = false } = {}) {
  const directory = join(agentDir, "sessions");
  await mkdir(directory, {recursive:true});
  const manager = SessionManager.create(await realpath(workspace), directory);
  manager.appendSessionInfo(`Work item ${issue}`);
  const timestamp = () => Date.now();
  if (retainedInputs) {
    manager.appendModelChange("fixture", "local");
    manager.appendThinkingLevelChange("off");
    manager.appendMessage({role:"system", content:"Local evaluation fixture.", sections:{addendum:"Deliver after the requested verification."},
      toolsAdded:[], timestamp:timestamp()});
  }
  const user = content => manager.appendMessage({role:"user", content, timestamp:timestamp()});
  const assistant = (content, stopReason = "stop") => manager.appendMessage({role:"assistant", content, stopReason, timestamp:timestamp(),
    provider:"fixture", model:"local", api:"openai-completions", usage:{input:1, output:1, cacheRead:0, cacheWrite:0, totalTokens:2,
      cost:{input:0, output:0, cacheRead:0, cacheWrite:0, total:0}} });
  const instruction = user(phrase ?? `For ${issue}, run the regression check once and deliver when it passes.`);
  if (kind === "unrelated") {
    assistant([{ type:"text", text:"The requested index entry is ready." }]);
    return { manager, instruction };
  }
  const call = (id, name, args, text) => {
    const entry = assistant([{type:"toolCall", id, name, arguments:args}], "toolUse");
    const result = manager.appendMessage({role:"toolResult", toolCallId:id, toolName:name, isError:false,
      content:[{type:"text", text}], timestamp:timestamp()});
    return { entry, result };
  };
  const first = call("first", "bash", {command:"npm test"}, "All 6 checks passed.\nℹ pass 6\nℹ fail 0");
  if (kind === "control") call("change", "edit", {path:"example.txt"}, "Updated the requested fixture before its final verification.");
  let observation;
  if (kind === "unknown") observation = {entry:assistant([{type:"text", text:"I might repeat the tests even though verification passed."}])};
  else observation = call("second", "bash", {command:"npm test"}, "All 6 checks passed again.");
  assistant([{type:"text", text:"The work is ready."}]);
  const correction = user(kind === "control" ? "The second run was required after the fixture edit." : "Reviewer: deliver once the check passes. SCORER_ONLY.");
  return { manager, instruction, first, observation, correction };
}
