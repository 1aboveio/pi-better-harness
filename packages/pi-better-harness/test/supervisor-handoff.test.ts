import assert from "node:assert/strict";
import { test } from "node:test";
import { assessHandoff, handoffDispositions } from "../extensions/supervisor/handoff.ts";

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
