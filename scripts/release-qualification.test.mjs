import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { qualificationContext, verifyQualificationRequest } from './release-qualification.mjs';

const cli = fileURLToPath(new URL('./release-qualification.mjs', import.meta.url));
const repo = 'example/harness';
const merge = 'a'.repeat(40);
const another = 'c'.repeat(40);
const mergedAt = '2027-01-01T16:08:57Z';

function environment(eventSha, runId = '100', candidateInput = '', attempt = '1') {
  return {
    GITHUB_REPOSITORY: repo,
    GITHUB_EVENT_NAME: candidateInput ? 'workflow_dispatch' : 'push',
    GITHUB_REF: 'refs/heads/main', GITHUB_REF_PROTECTED: 'true',
    GITHUB_SHA: eventSha, GITHUB_WORKFLOW_SHA: eventSha,
    GITHUB_WORKFLOW_REF: `${repo}/.github/workflows/release-qualification.yml@refs/heads/main`,
    GITHUB_RUN_ID: runId, GITHUB_RUN_ATTEMPT: attempt, CANDIDATE_SHA: candidateInput,
  };
}

function githubFixture(candidateSha = merge, number = 17) {
  const head = number.toString(16).repeat(20);
  const pr = {
    number, state: 'closed', merged: true, created_at: '2027-01-01T16:00:00Z', merged_at: mergedAt, merge_commit_sha: candidateSha,
    base: { ref: 'main', repo: { full_name: repo } },
    head: { sha: head, ref: 'feature', repo: { id: 38 } },
  };
  const rules = [{
    type: 'required_status_checks', parameters: { required_status_checks: [
      { context: 'ci', integration_id: 15368 }, { context: 'windows-verify', integration_id: 15368 },
    ] },
  }];
  const checks = ['ci', 'windows-verify'].map((name, index) => ({
    name, id: 90 + index, head_sha: head, app: { id: 15368, slug: 'github-actions' },
    status: 'completed', conclusion: 'success', check_suite: { id: 29 },
    started_at: '2027-01-01T16:07:40Z', completed_at: '2027-01-01T16:07:46Z',
  }));
  const comparison = { status: 'ahead', merge_base_commit: { sha: candidateSha } };
  const run = {
    check_suite_id: 29, event: 'pull_request', head_sha: head, head_branch: 'feature',
    created_at: '2027-01-01T16:01:00Z',
    head_repository: { id: 38 }, pull_requests: [], // GitHub omits links on deleted branches and some forks.
  };
  const actionsRuns = [run];
  const statuses = [];
  const associated = [structuredClone(pr)];
  const commits = `commits/${head}`;
  const responses = {
    [`commits/${candidateSha}/pulls?per_page=100`]: associated,
    [`pulls/${number}`]: pr,
    [`compare/${candidateSha}...main?per_page=1`]: comparison,
    'rules/branches/main': rules,
    [`${commits}/check-runs?per_page=100&filter=all`]: [{ check_runs: checks }],
    [`${commits}/statuses?per_page=100`]: statuses,
  };
  function api(endpoint) {
    assert.ok(endpoint.startsWith(`repos/${repo}/`), endpoint);
    const path = endpoint.slice(`repos/${repo}/`.length);
    const suite = /^actions\/runs\?check_suite_id=(\d+)&per_page=100$/.exec(path);
    if (suite) return [{ workflow_runs: actionsRuns.filter(run => run.check_suite_id === Number(suite[1])) }];
    assert.ok(Object.hasOwn(responses, path), `Unexpected GitHub request: ${endpoint}`);
    return responses[path];
  }
  return { api, pr, checks, statuses, rules, comparison, run, actionsRuns, associated };
}

test('rejects missing or invalid dispatch context before querying GitHub', () => {
  const env = environment(another, '100', merge);
  for (const overrides of [{ GITHUB_REF_PROTECTED: 'false' }, { GITHUB_REF: 'refs/tags/green/a' }]) {
    assert.throws(() => qualificationContext({ ...env, ...overrides }), /requires protected main/);
  }
  assert.throws(() => qualificationContext({ ...env, GITHUB_WORKFLOW_SHA: merge }), /workflow revision/);
  for (const candidate of ['', 'main', merge.slice(0, 12)]) {
    assert.throws(() => qualificationContext({ ...env, CANDIDATE_SHA: candidate }), /full lowercase merge SHA/);
  }
});

/** @type {[string, (fixture: ReturnType<typeof githubFixture>) => void, RegExp][]} */
const rejections = [
  ['unmerged PR', ({ associated }) => { associated[0].merged_at = null; }, /does not identify one merged PR/],
  ['PR merged on a different SHA', ({ pr }) => { pr.merge_commit_sha = another; }, /does not verify the original merge/],
  ['ambiguous merge', ({ associated }) => associated.push({ ...associated[0], number: 18 }), /does not identify one merged PR/],
  ['candidate on a different history', ({ comparison }) => { comparison.status = 'diverged'; }, /outside main history/],
  ['missing policy', ({ rules }) => { rules.length = 0; }, /No verifiable required check policy/],
  ['missing required Windows result', ({ checks }) => checks.pop(), /Missing required check windows-verify/],
  ['wrong GitHub App', ({ checks }) => { checks[0].app.id = 42; }, /Missing required check ci/],
  ['wrong check SHA', ({ checks }) => { checks[0].head_sha = another; }, /Required check ci .* did not pass/],
  ['check from a dispatch', ({ run }) => { run.event = 'workflow_dispatch'; }, /Missing required check ci/],
  ['check from another PR', ({ run }) => { run.pull_requests = [{ number: 18 }]; }, /Missing required check ci/],
  ['unlinked run that predates the PR', ({ run }) => { run.created_at = '2027-01-01T15:59:00Z'; }, /Missing required check ci/],
  ['commit status without the pinned check app identity', ({ statuses }) => {
    statuses.push({ id: 41, context: 'ci', state: 'success', created_at: '2027-01-01T16:07:00Z' });
  }, /Unverified required status ci/],
  ['skipped required check', ({ checks }) => { checks[0].conclusion = 'skipped'; }, /Required check ci .* did not pass/],
  ['older success superseded by a check still running at merge', ({ checks }) => {
    checks.push({ ...checks[0], id: 92, completed_at: '2027-01-01T16:09:01Z' });
  }, /Required check ci .* did not pass before merge/],
  ['failure at merge followed by a passing rerun', ({ checks }) => {
    checks.push({ ...checks[0], id: 92, started_at: '2027-01-01T16:09:00Z', completed_at: '2027-01-01T16:09:01Z' });
    checks[0].conclusion = 'failure';
  }, /Required check ci .* did not pass before merge/],
];

for (const [label, change, error] of rejections) {
  test(`rejects ${label}`, () => {
    const fixture = githubFixture();
    change(fixture);
    assert.throws(() => verifyQualificationRequest(qualificationContext(environment(merge)), fixture.api), error);
  });
}

test('selects the result that passed before merge even if the PR check is rerun later', () => {
  const fixture = githubFixture();
  fixture.checks.push({ ...fixture.checks[0], id: 92, started_at: '2027-01-01T16:09:00Z', conclusion: 'failure' });
  const request = verifyQualificationRequest(qualificationContext(environment(merge)), fixture.api);
  assert.equal(request.origin.pullRequest, 17);
  assert.deepEqual(request.requiredChecks.map(check => check.checkRunId), [90, 91]);
});

for (const [trigger, env] of [
  ['push', environment(merge)],
  ['workflow_dispatch', environment(another, '101', merge)],
]) {
  test(`${trigger} selects the original PR's effective result despite a newer CI dispatch`, () => {
    const fixture = githubFixture();
    const [original] = fixture.checks;
    fixture.checks.push({ ...original, id: 99, check_suite: { id: 30 } });
    fixture.actionsRuns.push({ ...fixture.run, check_suite_id: 30, event: 'workflow_dispatch' });
    const select = () => verifyQualificationRequest(qualificationContext(env), fixture.api);

    const request = select();
    assert.equal(request.candidateSha, merge);
    assert.equal(request.origin.pullRequest, 17);
    assert.deepEqual(request.requiredChecks.map(check => check.checkRunId), [90, 91]);

    // A real PR failure supersedes the earlier success even with a passing dispatch.
    fixture.checks.push({ ...original, id: 95, conclusion: 'failure' });
    assert.throws(select, /Required check ci .* did not pass before merge/);

    // With neither PR result present, the dispatch cannot supply the missing check.
    fixture.checks.pop();
    fixture.checks.shift();
    assert.throws(select, /Missing required check ci/);
  });
}

test('rejects a newer required check with unresolved suite provenance', () => {
  const fixture = githubFixture();
  fixture.checks.push({ ...fixture.checks[0], id: 99, check_suite: { id: 30 } });
  assert.throws(() => verifyQualificationRequest(qualificationContext(environment(merge)), fixture.api),
    /Cannot verify Actions check suite 30/);
});

test('automatic A finishes, C replaces pending B, and dispatch from C reports only B', t => {
  const temp = mkdtempSync(join(tmpdir(), 'release-qualification-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-C', temp, ...args], { encoding: 'utf8' }).trim();
  git('init', '--quiet');
  function commit(label) {
    writeFileSync(join(temp, 'tree.txt'), label);
    git('add', 'tree.txt');
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', '-c', 'commit.gpgsign=false',
      '-c', 'core.hooksPath=/dev/null', 'commit', '--quiet', '-m', label);
    const sha = git('rev-parse', 'HEAD');
    git('worktree', 'add', '--quiet', '--detach', join(temp, label), sha);
    return { label, dir: join(temp, label), sha, tree: git('rev-parse', 'HEAD^{tree}') };
  }
  const [a, b, c] = ['A', 'B', 'C'].map(commit);
  // Model GitHub's external running + one pending slot. All selections and
  // reports go through the production verifier and real Git checkouts.
  const queue = { pending: null };
  const receivePush = item => { queue.pending = item; };
  function select(env, item, pr) {
    return verifyQualificationRequest(qualificationContext(env), githubFixture(item.sha, pr).api);
  }
  function report(label, env, request, workflowCheckout, candidateCheckout) {
    const path = join(temp, `${label}.json`);
    const result = spawnSync(process.execPath, [cli, 'synthetic', workflowCheckout.dir, candidateCheckout.dir, path], {
      env: { ...process.env, ...env, QUALIFICATION_REQUEST: JSON.stringify(request) }, encoding: 'utf8', timeout: 10_000,
    });
    assert.ifError(result.error);
    return { result, path };
  }
  function readSuccess({ result, path }, selected, startedFrom, runId, pullRequest) {
    assert.equal(result.status, 0, result.stderr);
    const evidence = JSON.parse(readFileSync(path, 'utf8'));
    assert.equal(evidence.evidenceKind, 'synthetic');
    assert.equal(evidence.releaseAuthorization, false);
    assert.equal(evidence.request.candidateSha, selected.sha);
    assert.equal(evidence.request.workflowSha, startedFrom.sha);
    assert.equal(evidence.request.runId, runId);
    assert.equal(evidence.request.origin.pullRequest, pullRequest);
    assert.equal(evidence.candidateTree, selected.tree);
    return evidence;
  }

  const envA = environment(a.sha, '100');
  const requestA = select(envA, a, 17);
  receivePush(b);
  receivePush(c);
  const resultA = report('automatic-A', envA, requestA, a, a);
  const evidenceA = readSuccess(resultA, a, a, '100', 17);
  assert.equal(queue.pending.sha, c.sha);
  const envC = environment(queue.pending.sha, '102');
  const requestC = select(envC, c, 19);

  const envManual = environment(c.sha, '103', b.sha);
  const manual = select(envManual, b, 18);
  const evidenceB = readSuccess(report('manual-B', envManual, manual, c, b), b, c, '103', 18);
  assert.equal(evidenceB.request.runAttempt, '1');
  assert.notEqual(evidenceB.requestDigest, evidenceA.requestDigest);
  assert.equal(evidenceB.manifestDigest, evidenceA.manifestDigest);

  const failedC = report('automatic-C', envC, requestC, c, b);
  assert.equal(failedC.result.status, 1);
  assert.match(failedC.result.stderr, /Candidate checkout does not match/);
  assert.equal(existsSync(failedC.path), false);
  assert.deepEqual(JSON.parse(readFileSync(resultA.path, 'utf8')), evidenceA);

  const wrongRun = report('manual-as-C', envC, manual, c, c);
  assert.equal(wrongRun.result.status, 1);
  assert.match(wrongRun.result.stderr, /request does not match this workflow run, attempt and selected SHA/);
  assert.equal(existsSync(wrongRun.path), false);

  const envRetry = environment(c.sha, '103', b.sha, '2');
  const stale = report('stale-attempt', envRetry, manual, c, b);
  assert.equal(stale.result.status, 1);
  assert.match(stale.result.stderr, /request does not match this workflow run, attempt and selected SHA/);
  assert.equal(existsSync(stale.path), false);
  const retried = readSuccess(report('manual-B-retry', envRetry, select(envRetry, b, 18), c, b), b, c, '103', 18);
  assert.equal(retried.request.runAttempt, '2');
  assert.notEqual(retried.requestDigest, evidenceB.requestDigest);
});
