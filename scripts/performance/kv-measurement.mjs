import assert from "node:assert/strict";

const goalTurns = Object.freeze([
  ["initial", "cold"], ["ordinary", "warm"], ["active", "warm"], ["partial-completion", "warm"], ["drained", "warm"],
  ["paused", "warm"], ["paused-question", "warm"], ["resume", "warm"], ["resume-tool-result", "warm"],
  ["resume-follow-up", "warm"], ["resumed-conversation", "warm"], ["compaction-baseline", "post-compaction"],
  ["compaction-follow-up", "warm"], ["reload-follow-up", "warm"],
].map(([id, eligibility]) => Object.freeze({ id, eligibility })));

export function goal20kTrial(provider) {
  return Object.freeze({ trial: `goal-20k/${provider}`, slot: 0, minCold: 18_500, maxCold: 21_500, turns: goalTurns });
}

export function goal20kControlTrial(expected, id) {
  assert.ok(["late-rewrite", "cache-erased"].includes(id), `Unknown KV measurement control: ${id}`);
  return { trial: `${expected.trial}/controls`, slot: expected.slot, turns: [{ id, eligibility: "warm" }] };
}

// The manifest is supplied by the workload before capture. A report may not
// invent a turn or use its own eligibility flags to waive a failed measurement.
export function validateTrial(expected, identity, rows) {
  assert.equal(rows.length, expected.turns.length, `${expected.trial}: missing or extra turns`);
  const seen = new Set();
  for (const [i, turn] of expected.turns.entries()) {
    const row = rows[i];
    const label = `${expected.trial}/${turn.id}`;
    assert.ok(["cold", "warm", "post-compaction", "explicit-change"].includes(turn.eligibility), `${label}: invalid planned eligibility`);
    assert.ok(!seen.has(turn.id), `${label}: duplicate planned turn`);
    seen.add(turn.id);
    assert.ok(row.trial === expected.trial && row.turn === turn.id && row.eligibility === turn.eligibility &&
      row.slot === expected.slot && identity.slot === expected.slot, `${label}: trial, turn, eligibility or slot mismatch`);
    assert.ok(row.engine === identity.engine && identity.engine === "llama-server-cpu" &&
      row.engineSha256 === identity.engineSha256 && row.modelSha256 === identity.modelSha256 &&
      [row.engineSha256, row.modelSha256].every(hash => /^[0-9a-f]{64}$/.test(hash)) &&
      row.context === identity.context && row.seed === identity.seed, `${label}: engine identity mismatch`);
    assert.ok(/^[0-9a-f]{64}$/.test(row.digests?.request) && row.digests.request === row.request,
      `${label}: engine observation belongs to a different serialized request`);
    const { cache_n: cache, prompt_n: prompt, total } = row;
    assert.ok([total, cache, prompt].every(Number.isSafeInteger) && cache >= 0 && prompt > 0 &&
      row.evaluated === total && cache + prompt === total && total + 1 < row.context && row.truncated === false && row.generated === 1 &&
      Number.isFinite(row.prefillMs) && row.prefillMs > 0, `${label}: incomplete, empty or truncated engine observation`);
    if (turn.eligibility === "cold") {
      assert.ok(total >= expected.minCold && total <= expected.maxCold, `${label}: expected ${expected.minCold}–${expected.maxCold} input tokens, got ${total}`);
      assert.equal(cache, 0, `${label}: slot was already warm`);
    }
    assert.equal(row.ratio, cache / total, `${label}: incorrect reported ratio`);
    if (turn.eligibility === "warm") assert.ok(cache * 100 > total * 95, `${label}: reuse ${row.ratio} must exceed 0.95`);
  }
}
