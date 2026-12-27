import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { InMemoryCredentialStore, InMemoryModelsStore } from "@earendil-works/pi-ai";
import { ModelRuntime, VERSION } from "@earendil-works/pi-coding-agent";
import { experimentDigest } from "../../../packages/pi-better-harness/lib/experiments.mjs";
import { runUserProxyReplay, type UserProxyReplayProvider } from "../../../packages/pi-better-harness/extensions/user-proxy/replay.ts";
import { replayCases } from "./replay-cases.ts";

const { values } = parseArgs({ options: {
  out: { type: "string" }, scripted: { type: "boolean" }, model: { type: "string" },
  reviewer: { type: "string" }, "reviewed-rubric": { type: "string" },
} });
const modelName = values.model?.match(/^([^/]+)\/(.+)$/);
if (!values.out || !!values.scripted === !!modelName || (values.model !== undefined && !modelName) ||
    Boolean(values.reviewer) !== Boolean(values["reviewed-rubric"])) {
  throw Error("Usage: node --import tsx docs/evidence/1347/replay.ts --out <scratch> (--scripted | --model <provider/id>) " +
    "[--reviewer <name> --reviewed-rubric <digest>]");
}
const model = modelName ? { provider: modelName[1], id: modelName[2] } : { provider: "local-script", id: "fixture-v1" };
const effort = "off" as const;
const role = await readFile(new URL("../../../packages/pi-better-subagents/roles/role.user-proxy.md", import.meta.url), "utf8");
const decision = await readFile(new URL("../../../packages/pi-better-harness/extensions/user-proxy/decision.ts", import.meta.url), "utf8");

async function piProvider(): Promise<UserProxyReplayProvider> {
  const runtime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsStore: new InMemoryModelsStore(),
    modelsPath: null, allowModelNetwork: false, refreshOnCreate: false });
  const target = runtime.getPhysicalModel(model.provider, model.id);
  if (!target) throw Error(`Model ${model.provider}/${model.id} is unavailable in the local Pi catalog`);
  return {
    async complete({ prompt, maxTokens }, signal) {
      const result = await runtime.completeSimple(target, { systemPrompt: role, tools: [],
        messages: [{ role: "user", content: prompt, timestamp: Date.now() }],
      }, { signal, toolChoice: "none", maxRetries: 0, cacheRetention: "none", maxTokens: Math.min(target.maxTokens, maxTokens) });
      if (result.stopReason !== "stop" || result.content.some(block => block.type === "toolCall")) {
        throw Error("Expected a complete text decision");
      }
      const text = result.content.flatMap(block => block.type === "text" ? [block.text] : []).join("");
      return { text, usage: { totalTokens: result.usage.totalTokens, costUsd: result.usage.cost.total } };
    },
  };
}

// The scripted arm pair exercises the adapter and counters without testing model quality.
const scripted: UserProxyReplayProvider = {
  async complete({ prompt }) {
    const { questions: [question], preferences } = JSON.parse(prompt.slice(prompt.lastIndexOf("\n") + 1));
    let disposition = "accept_recommendation";
    let answer: { optionIndexes: number[] } | { text: string } | undefined = { optionIndexes: [0] };
    switch (question.header) {
      case "Approval":
      case "Runner capacity": disposition = "escalate"; answer = undefined; break;
      case "Preflight":
      case "Current value": disposition = "select_alternative"; answer = { optionIndexes: [1] }; break;
      case "Latency": disposition = "investigate"; answer = { text: "Check the trace for time spent waiting on tenant locks." }; break;
      case "Report format":
        if (preferences) { disposition = "select_alternative"; answer = { optionIndexes: [1] }; }
        break;
      case "Launch order": break;
      default: throw Error("Unexpected question in the scripted replay");
    }
    return { text: JSON.stringify({ disposition, rationale: "Programmed smoke-test response.", evidence: ["e1"],
      ...(answer && { answers: [{ questionIndex: 0, ...answer }] }) }), usage: { totalTokens: 0, costUsd: 0 } };
  },
};

const report = await runUserProxyReplay({ directory: values.out, cases: replayCases,
  controls: { piVersion: VERSION, model, effort, settings: { id: "role.user-proxy", revision: experimentDigest({ role, decision }) } },
  provider: values.scripted ? scripted : await piProvider(),
  ...(values.reviewer && { review: { reviewer: values.reviewer, revision: values["reviewed-rubric"]! } }),
});
console.log(JSON.stringify({ mode: values.scripted ? "scripted" : "provider", node: process.version, ...report }, null, 2));
if (report.run.status !== "completed") process.exitCode = 1;
