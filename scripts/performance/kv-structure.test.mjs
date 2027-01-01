import assert from "node:assert/strict";
import test from "node:test";
import { openKvSession, providers } from "./kv-session.mjs";
import { assertPrefix, enginePrompt, requestParts, toolNames } from "./kv-prefix.mjs";
import { exerciseWorkflow } from "./kv-workflow.mjs";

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
    const [initial, activated] = await exerciseWorkflow(fixture, { automatic });
    if (automatic) assertSerializedConditioning(initial, activated);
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
