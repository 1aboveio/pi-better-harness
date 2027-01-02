import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const [mode, policyPath, ...paths] = process.argv.slice(2);
assert.ok(['aa', 'ab'].includes(mode) && policyPath && paths.length >= 4 && paths.length % 2 === 0,
  'Usage: node summarize-hosted-pairs.mjs aa|ab POLICY A1 B1 A2 B2 ... (columns always A then B)');
const policyBytes = readFileSync(policyPath);
const policy = JSON.parse(policyBytes);
assert.ok(Number.isSafeInteger(policy.pairs) && policy.pairs >= 40 && policy.pairs % 2 === 0, 'Lock at least 40 balanced pairs');
assert.ok(paths.length / 2 <= policy.pairs, 'Unexpected sample count');
const records = paths.map(path => JSON.parse(readFileSync(path)));
const first = records[0];
const trialIds = new Set();

const point = (values, p) => [...values].sort((a, b) => a - b)[Math.ceil(values.length * p) - 1];
function cpuMs(value) {
  assert.match(value, /^(?:\d+-)?(?:\d+:){1,2}\d+(?:\.\d+)?$/);
  const [days, elapsed] = value.includes('-') ? value.split('-') : [0, value];
  return (Number(days) * 86400 + elapsed.split(':').reduce((time, part) => time * 60 + Number(part), 0)) * 1000;
}

function metrics(report) {
  const result = { restartAndAttachMs: report.restartAndAttachMs };
  for (const [i, turn] of report.turns.entries()) {
    for (const name of ['replyMs', 'clientFirstTokenMs', 'settledMs']) result[`${turn.phase}.${name}`] = turn[name];
    result[`${turn.phase}.prefillMs`] = report.requests[i].usage.prefillMs;
    if (i) result[`${turn.phase}.reuseLossPoints`] = 100 * (1 - report.requests[i].usage.reuse);
    for (const kind of ['daemon', 'engine']) {
      result[`${turn.phase}.${kind}CpuMs`] = Math.round(cpuMs(turn.after[kind].cpuTime) - cpuMs(turn.before[kind].cpuTime));
      result[`${turn.phase}.${kind}RssKiB`] = turn.after[kind].rssKiB;
    }
  }
  return result;
}

function comparable(report) {
  return {
    requests: report.requests.map(({ phase, prefix, tools, settingsSha256, userInputs, generatedSha256 }) =>
      ({ phase, prefix, tools, settingsSha256, userInputs, generatedSha256 })),
    turns: report.turns.map(({ phase, receipt, inputEvidence, historyRoles, assistantSha256 }) => ({ phase, receipt, historyRoles,
      assistantSha256, messageId: inputEvidence.messageId, modelIndex: inputEvidence.modelRequest.messageIndex,
      stages: ['received', 'handedToPi', 'history', 'modelRequest'].map(stage => inputEvidence[stage].status) })),
    retries: report.retries.map(({ receipt, requests }) => ({ receipt, requests })),
  };
}

const pairs = [];
for (let i = 0; i < records.length; i += 2) {
  const pair = records.slice(i, i + 2);
  for (const [side, report] of pair.entries()) {
    assert.ok(report.target && report.host === 'source-archive-daemon' && report.executor === 'native' &&
      report.workload === 'hosted-input/1', 'Expected verified native archive trial');
    assert.equal(report.control, null);
    assert.equal(report.outcome, 'pass');
    assert.equal(report.cleanupErrors, undefined);
    assert.equal(report.measurement, 'pass');
    assert.deepEqual(report.machine, first.machine);
    assert.deepEqual(report.inference, first.inference);
    assert.deepEqual(report.tooling, first.tooling);
    assert.equal(report.trial.runner, first.trial.runner);
    assert.ok(!trialIds.has(report.trial.id), 'Repeated trial');
    trialIds.add(report.trial.id);
    assert.equal(report.unrelatedSessions, first.unrelatedSessions);
    assert.deepEqual(report.phases, ['cold', 'ordinary', 'restarted']);
    assert.deepEqual(report.requests.map(row => row.phase), report.phases);
    assert.deepEqual(report.turns.map(row => row.phase), report.phases);
    assert.deepEqual(report.peerEvents, []);
    assert.deepEqual(report.peerMessageCounts, Array(report.unrelatedSessions).fill(0));
    assert.deepEqual(report.starts, { daemon: 2, engine: 1 });
    assert.equal(report.requests[0].usage.cached, 0);
    assert.ok(report.requests.slice(1).every(row => row.usage.reuse > 0.95 && Object.values(row.checks).every(Boolean)));
    const reference = mode === 'aa' ? first.target : records[side].target;
    for (const key of ['revision', 'tree', 'lockSha256', 'sdk']) assert.equal(report.target[key], reference[key]);
    assert.deepEqual(comparable(report), comparable(first), 'Public results or actual provider requests differ');
  }
  const order = i % 4 === 0 ? pair : [...pair].reverse();
  assert.ok(order[0].trial.startedAt < order[0].trial.endedAt && order[0].trial.endedAt <= order[1].trial.startedAt &&
    order[1].trial.startedAt < order[1].trial.endedAt, 'Trial order must alternate without overlap');
  if (i) assert.ok(Math.max(...records.slice(i - 2, i).map(row => row.trial.endedAt)) <= order[0].trial.startedAt, 'Pairs overlapped');
  pairs.push(pair.map(metrics));
}
if (mode === 'ab') assert.notEqual(records[0].target.revision, records[1].target.revision, 'A/B needs two commits');

// Resample complete pairs using the same fixed seed for every metric.
let seed = 1439;
const samples = Array.from({ length: 4000 }, () => pairs.map(() => {
  seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
  return pairs[Math.floor(seed / 2 ** 32 * pairs.length)];
}));
const complete = pairs.length === policy.pairs;
const results = {};
for (const metric of Object.keys(pairs[0][0])) {
  const limits = policy.metrics[metric] ?? policy.metrics[metric.split('.').at(-1)];
  assert.ok(Number.isFinite(limits?.ceiling) && limits.ceiling > 0 && Number.isFinite(limits.tolerance) && limits.tolerance >= 0, `Missing limits for ${metric}`);
  const values = set => set.map(pair => pair.map(row => row[metric]));
  const observations = values(pairs);
  assert.ok(observations.flat().every(value => Number.isFinite(value) && value >= 0), `Missing or negative sample for ${metric}`);
  const max = Math.max(...observations.flat());
  const distribution = (set, p) => [0, 1].map(side => point(set.map(pair => pair[side]), p));
  results[metric] = { ...limits, max, quantiles: [0.50, 0.95].map(p => {
    const [a, b] = distribution(observations, p);
    const deltas = samples.map(sample => {
      const [left, right] = distribution(values(sample), p);
      return right - left;
    });
    const interval = [point(deltas, 0.025), point(deltas, 0.975)];
    const status = max > limits.ceiling ? 'ceiling-failed' : !complete ? 'unverified' : mode === 'aa'
      ? (interval[0] >= -limits.tolerance && interval[1] <= limits.tolerance ? 'calibrated' : 'unverified')
      : interval[0] > limits.tolerance ? 'regression' : interval[1] <= limits.tolerance ? 'within-tolerance' : 'unverified';
    return { p, a, b, delta: b - a, interval, status };
  }) };
}
console.log(JSON.stringify({ mode, pairs: pairs.length, requiredPairs: policy.pairs, complete,
  policySha256: createHash('sha256').update(policyBytes).digest('hex'), results }, null, 2));
if (Object.values(results).some(row => row.quantiles.some(q => ['ceiling-failed', 'regression'].includes(q.status)))) process.exitCode = 1;
else if (!complete || Object.values(results).some(row => row.quantiles.some(q => q.status === 'unverified'))) process.exitCode = 2;
