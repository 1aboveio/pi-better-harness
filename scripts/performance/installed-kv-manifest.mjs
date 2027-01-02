const freezeTurns = turns => Object.freeze(turns.map(([id, eligibility = "warm"]) => Object.freeze({ id, eligibility })));

export const installedKvContext = 176_128;
export const installedKvDeadlines = Object.freeze({ headerMs: 600_000, bodyMs: 600_000, processMs: 815_000 });
export const installedKvWatchdogMs = 840_000;
export const installedKvBackends = Object.freeze({ embedded: "embedded", direct: "direct", daemon: "managed" });
export const installedKvProviders = Object.freeze(["openai-completions", "openai-responses"]);

const restartTurns = [["initial", "cold"], ["after-restart"]];
const longTurns = freezeTurns([
  ...restartTurns, ["after-reload"], ["background-launch"], ["background-launched"], ["background-wake"],
  ["background-result"], ["background-result-read"], ["goal-start"], ["paused"], ["resumed"],
  ["compacted", "post-compaction"], ["compaction-follow-up"], ["compaction-follow-up-two"],
]);
const completionTurns = freezeTurns([
  ["initial", "cold"], ["background-launch"], ["background-launched"], ["background-wake"], ["background-result"], ["background-result-read"],
]);
const workflowTurns = freezeTurns([
  ["initial", "cold"], ["define", "explicit-change"], ["defined"], ["submit"], ["submitted"], ["finish"], ["finished"], ["ordinary"],
]);
const subagentTurns = freezeTurns([
  ["initial", "cold"], ["subagent-launch"], ["subagent-launched"], ["subagent-wake"], ["subagent-result"], ["subagent-result-read"],
]);
const reconnectTurns = freezeTurns([["initial", "cold"], ["after-reconnect"]]);
const omissionTurns = freezeTurns([["initial", "cold"], ["omitted-compaction"]]);

export function installedKvManifest(mode, provider, scenario) {
  const turns = { long: longTurns, peers1: completionTurns, peers16: completionTurns, automatic: workflowTurns, oneShot: workflowTurns,
    subagent: subagentTurns, reconnect: reconnectTurns, omitCompaction: omissionTurns }[scenario]
    ?? freezeTurns(restartTurns);
  return Object.freeze({ trial: `installed-kv-v1/${mode}/${provider}/${scenario}`, slot: 0, minCold: 148_000, maxCold: 158_000, turns });
}
