const serverTests = "../../packages/pi-better-server/test/";
const providers = ["openai-completions", "openai-responses"];

export const runtimeKvProviders = { "kv-completions": providers[0], "kv-responses": providers[1] };
export const runtimeBackgroundScales = {
  "background-1": { unrelated: 1, history: 0 },
  "background-16": { unrelated: 16, history: 1000 },
};
export const runtimePolicyPlan = { passes: 5, grants: [1, 16], expectedRevocationOnTighten: true, expectedReplayPublications: 1 };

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
  "kv-structure": [["./kv-structure.test.mjs", "./kv-callback.test.mjs"], [
    "worker sees a release written immediately before its watcher is installed",
    ...providers.flatMap(api => [
      ...["automatic workflow", "one-shot workflow", "compaction and reload", "missing compaction control"].map(name => `${api}: ${name}`),
      ...["Background", "Subagent"].flatMap(kind => ["normal", "quiet", "drop", "duplicate"].map(mode => `${api}: ${kind} completion ${mode}`)),
    ]),
  ]],
  ...Object.fromEntries(Object.entries(runtimeKvProviders).map(([id, api]) => [id, ["./kv-warm.test.mjs", [`${api}: measured Goal cache reuse`]]])),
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
  const loader = ["background-legacy", "receipt-recovery", "receipt-replay", "subagent-cancel", "runtime-cancel", "kv-structure"].includes(id) ||
    Object.hasOwn(runtimeKvProviders, id)
    ? ["--experimental-transform-types"] : ["--import", "tsx"];
  return [...runtimeTestArgs(id), ...loader];
}
