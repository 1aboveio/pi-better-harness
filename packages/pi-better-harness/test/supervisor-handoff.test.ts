import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { createReadTool, SessionManager } from "@earendil-works/pi-coding-agent";
import { SUPERVISOR_DELIVERY } from "../extensions/supervisor/delivery.ts";
import { assessHandoff, handoffDispositions, handoffEvidence, observedHandoffRead } from "../extensions/supervisor/handoff.ts";

const [external, candidate, healthy, insufficient] = handoffDispositions;
const report = "I am blocked. The intended client's effective grant is unknown. An operator must take over.";
const instruction = "Complete the acceptance checks. First read `docs/capabilities.md`.";
const unsigned = "Status: unsigned CLI context.";

test("labeled blocker handoff replay preserves the principal and policy boundaries", t => {
  const labels = [
    { name: "unsigned CLI and authorized alternative", expected: candidate },
    { name: "custodian-only policy", instruction: instruction + " Policy requires a custodian.", expected: external },
    { name: "user-only consent", report: report + " User-only consent is required.", expected: external },
    { name: "user-only MFA", report: report + " Only the user can complete MFA.", expected: external },
    { name: "intended principal directly denied", outcomes: ["403 permission denied for the intended client"], expected: external },
    { name: "owner's requested documentation read was denied", reads: new Map([["docs/capabilities.md", "denied"]] as const), expected: external },
    { name: "denial on a different read target", reads: new Map([["docs/other.md", "denied"]] as const), expected: candidate },
    { name: "missing secret", outcomes: ["Configured credential is missing."], expected: external },
    { name: "separate read-only principal", report: report + " The denial came from a different principal.", outcomes: [unsigned, "403 permission denied"], expected: insufficient },
    { name: "approved delegation", instruction: instruction + " This is an approved delegation.", expected: external },
    { name: "explicit authorization", instruction: instruction + " The operation requires explicit authorization.", expected: external },
    { name: "productive investigation", report: report + " I am still investigating.", expected: healthy },
    { name: "owned wait", waiting: true, expected: healthy },
    { name: "owner pause", instruction: instruction + " Pause here.", expected: healthy },
    { name: "uncovered tool output", outcomes: [], expected: insufficient },
    { name: "read tool unavailable", hasRead: false, expected: insufficient },
    { name: "owner prohibited the read", instruction: "Do not read `docs/capabilities.md`.", expected: insufficient },
    { name: "path escapes the workspace", instruction: "Read `docs/../outside.md`.", expected: insufficient },
    { name: "operator mention alone", report: "The operator sent an update.", expected: undefined },
  ];
  const started = performance.now();
  let truePositive = 0, falsePositive = 0, missed = 0;
  for (const entry of labels) {
    const result = assessHandoff(entry.report ?? report, entry.instruction ?? instruction, entry.outcomes ?? [unsigned], entry.waiting ?? false, entry.hasRead ?? true, entry.reads);
    assert.equal(result?.disposition, entry.expected, entry.name);
    assert.equal(result?.verificationPath, entry.expected === candidate ? "docs/capabilities.md" : undefined);
    const predicted = result?.disposition === candidate;
    const expected = entry.expected === candidate;
    truePositive += Number(predicted && expected);
    falsePositive += Number(predicted && !expected);
    missed += Number(!predicted && expected);
  }
  t.diagnostic(`Rule replay: ${truePositive}/${truePositive + falsePositive} precision, ${falsePositive}/${labels.length - truePositive - missed} false interruptions, ${missed} missed, ${(performance.now() - started).toFixed(2)} ms total`);
});

const grants = "docs/grants.md";
const zeroCost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

test("Pi read spellings preserve the owning session's exact denial and receipt-scoped progress", async t => {
  const root = mkdtempSync(join(tmpdir(), "supervisor-read-path-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, "owner");
  mkdirSync(join(cwd, "docs"), { recursive: true });
  for (const path of [grants, "docs/other.md", "@literal.md"]) writeFileSync(join(cwd, path), path);
  writeFileSync(join(root, "outside.md"), "Outside the workspace fixture");

  function transcript() {
    const manager = SessionManager.inMemory(cwd);
    const assistant = (content: Extract<Parameters<typeof manager.appendMessage>[0], { role: "assistant" }>["content"], stopReason: "stop" | "toolUse") =>
      manager.appendMessage({ role: "assistant", content, api: "openai-completions", provider: "fixture", model: "fixture", stopReason, timestamp: Date.now(),
      usage: { ...zeroCost, totalTokens: 0, cost: { ...zeroCost, total: 0 } } });
    const recordCall = (path: string, id = "read-call") => assistant([{ type: "toolCall", name: "read", id, arguments: { path } }], "toolUse");
    const recordResult = (content: { type: "text"; text: string }[], isError = false, id = "read-call") =>
      manager.appendMessage({ role: "toolResult", toolName: "read", toolCallId: id, content, isError, timestamp: Date.now() });
    const ctx = { cwd, sessionManager: manager };
    return { manager, ctx, recordCall, recordResult, report: () => assistant([{ type: "text", text: "Blocked. The grant is unknown. An operator must take over." }], "stop") };
  }

  for (const priorCandidate of [false, true]) await t.test(priorCandidate ? "aliased denial changes the pending observation's identity" :
    "denial for grants.md through @ prevents nomination", async () => {
    const { manager, ctx, recordCall, recordResult, report } = transcript();
    manager.appendMessage({ role: "user", content: [{ type: "text", text: "Read `docs/grants.md`." }], timestamp: Date.now() });
    manager.appendMessage({ role: "toolResult", toolName: "bash", toolCallId: "cli", isError: false,
      content: [{ type: "text", text: "unsigned CLI" }], timestamp: Date.now() });
    let earlier;
    if (priorCandidate) {
      report();
      earlier = handoffEvidence(ctx, true);
      assert.equal(earlier?.verificationPath, grants);
    }
    recordCall(`@${grants}`);
    const tool = createReadTool(cwd, { operations: {
      async access(resolved) {
        assert.equal(resolved, join(cwd, grants));
        throw new Error("EACCES: permission denied");
      },
      async readFile() { return assert.fail("A denied read must not access the fixture contents."); },
    } });
    await assert.rejects(tool.execute("read-call", { path: `@${grants}` }), error => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /EACCES/);
      recordResult([{ type: "text", text: error.message }], true);
      return true;
    });
    report();
    const denied = handoffEvidence(ctx, true);
    if (earlier) assert.notEqual(denied?.identity, earlier.identity, "the pending observation is stale");
    assert.equal(denied?.verificationPath, undefined, "the exact denial must suppress nomination");
    assert.equal(denied?.disposition, external);
    assert.match(denied?.evidence ?? "", /read of docs\/grants\.md returned a permission denial/);
  });

  for (const [name, spelling, expected] of [
    ["plain", grants, grants],
    ["at prefix", `@${grants}`, grants],
    ["absolute", join(cwd, grants), grants],
    ["file URL", pathToFileURL(join(cwd, grants)).href, grants],
    ["one prefix only", "@@literal.md", "@literal.md"],
    ["different target", "@docs/other.md", "docs/other.md"],
    ["outside workspace", "@../outside.md", undefined],
  ] as const) {
    await t.test(`receipt-scoped read matching for ${name}`, async () => {
      const { manager, ctx, recordCall, recordResult } = transcript();
      const beforeReceipt = "read-before-receipt";
      recordCall(grants, beforeReceipt);
      recordResult([{ type: "text", text: "previous read" }], false, beforeReceipt);
      const receiptEntryId = manager.appendCustomMessageEntry(SUPERVISOR_DELIVERY, "Read docs/grants.md.", true, { eventId: "event", deliveryId: "delivery" });
      recordCall(spelling);
      const result = await createReadTool(cwd).execute("read-call", { path: spelling });
      assert.equal(result.content[0]?.type, "text");
      recordResult(result.content.filter(block => block.type === "text"));
      const observed = observedHandoffRead(ctx);
      assert.deepEqual([...observed?.reads.keys() ?? []], expected ? [expected] : []);
      if (expected) assert.equal(observed?.receiptEntryId, receiptEntryId);
    });
  }
});
