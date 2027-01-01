const serverTests = "../../packages/pi-better-server/test/";

export const runtimeTestCases = {
  "background-legacy": [serverTests + "background-notification-reads.test.ts", [1, 16].flatMap(count => [false, true].map(legacy =>
    `publishing with ${count} unrelated sessions (legacy tasks: ${legacy})`))],
  "receipt-recovery": [serverTests + "runtime-embedded-background-observation.test.ts", [
    "Embedded takeover imports late exact Background evidence once and preserves owner delivery",
  ]],
  "expiry-backoff": [serverTests + "runtime-expiry-budget.test.ts", [
    "fenced expiry advances past eight unreadable launches and backs off",
    "a failed stop does not suppress the next one and a replacement host finishes both",
  ]],
  "subagent-park-resume": ["./fixtures/subagent-lifecycle.ts", ["managed worker continuation recovery: parent"]],
  "subagent-cancel": ["./fixtures/subagent-cancel.ts", ["managed worker continuation recovery: cancel"]],
  "receipt-replay": ["./fixtures/background-receipt.ts", ["the same Background completion is reoffered after accepted delivery loses its receipt"]],
  "runtime-cancel": [serverTests + "runtime-cancellation.test.ts", [
    "registered stop tool cancels through authorized socket and another connection recovers the exact receipt",
    "real Pi SDK loads the Background extension and executes the socket cancellation tool",
  ]],
};

export function runtimeTestPattern(names) {
  return `^(?:${names.map(name => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})$`;
}

export function runtimeTestArgs(id) {
  // Node 24.14.1's in-process runner reads name patterns from the CLI.
  return Object.hasOwn(runtimeTestCases, id) ? [`--test-name-pattern=${runtimeTestPattern(runtimeTestCases[id][1])}`] : [];
}

export function runtimeWorkloadNodeArgs(id) {
  // These entry points need no tsx resolution. Keep loader descriptors and
  // source-open bursts inside the same process-tree budget as their children.
  const loader = ["background-legacy", "receipt-recovery", "receipt-replay", "subagent-cancel"].includes(id)
    ? ["--experimental-transform-types"] : ["--import", "tsx"];
  return [...runtimeTestArgs(id), ...loader];
}
