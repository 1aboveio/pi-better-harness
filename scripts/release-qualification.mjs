import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const mainRef = 'refs/heads/main';
const workflow = '.github/workflows/release-qualification.yml';
const shaPattern = /^[0-9a-f]{40}$/;
const syntheticPolicy = 'release-qualification-dry-run/v1';
const checkoutIdentityCase = 'checkout-identity';
const syntheticManifest = { cases: [checkoutIdentityCase] };
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function requireEvidence(condition, message) {
  if (!condition) throw new Error(message);
}

export function qualificationContext(env) {
  const {
    GITHUB_REPOSITORY: repository, GITHUB_EVENT_NAME: event, GITHUB_REF: ref,
    GITHUB_REF_PROTECTED: protectedRef, GITHUB_SHA: eventSha,
    GITHUB_WORKFLOW_REF: workflowRef, GITHUB_WORKFLOW_SHA: workflowSha,
    GITHUB_RUN_ID: runId, GITHUB_RUN_ATTEMPT: runAttempt, CANDIDATE_SHA: candidateInput,
  } = env;
  requireEvidence(event === 'push' || event === 'workflow_dispatch', 'Unsupported qualification event');
  requireEvidence(ref === mainRef && protectedRef === 'true', 'Qualification requires protected main');
  requireEvidence(/^[\w.-]+\/[\w.-]+$/.test(repository) && workflowRef === `${repository}/${workflow}@${mainRef}` &&
    shaPattern.test(eventSha) && workflowSha === eventSha, 'Unverified qualification workflow revision');
  requireEvidence(/^[1-9]\d*$/.test(runId) && /^[1-9]\d*$/.test(runAttempt), 'Missing workflow run or attempt');

  const candidateSha = event === 'push' ? eventSha : candidateInput;
  requireEvidence(shaPattern.test(candidateSha), 'Qualification requires a full lowercase merge SHA');
  return { repository, event, eventSha, workflowRef, workflowSha, runId, runAttempt, candidateSha };
}

// A required result must have been available at merge time. A check that had
// already started can supersede a previous success even if it finished later.
function requiredEvidence(rule, checks, statuses, pr, isOriginalActionsRun) {
  const { context, integration_id: appId } = rule;
  const merged = Date.parse(pr.merged_at);
  const matching = checks.filter(check => check.name === context &&
    (appId == null || check.app?.id === appId) &&
    (check.started_at == null || Date.parse(check.started_at) <= merged));
  // A newer result from a separate workflow run does not supersede a PR result.
  const latestCheck = matching.sort((left, right) => right.id - left.id)
    .find(check => check.app?.slug !== 'github-actions' || isOriginalActionsRun(check));
  // Commit statuses expose a user, not the integration ID required by a rule.
  const latestStatus = statuses.find(status => status.context === context && Date.parse(status.created_at) <= merged);
  requireEvidence(latestCheck || latestStatus, `Missing required check ${context} on PR #${pr.number} head ${pr.head.sha}`);
  if (latestStatus) {
    requireEvidence(appId == null && latestStatus.state === 'success', `Unverified required status ${context} on PR #${pr.number}`);
  }
  if (latestCheck) {
    requireEvidence(latestCheck.head_sha === pr.head.sha && latestCheck.status === 'completed' &&
      latestCheck.conclusion === 'success' && Date.parse(latestCheck.completed_at) <= merged,
      `Required check ${context} on PR #${pr.number} did not pass before merge`);
  }
  return {
    context, integrationId: appId ?? null,
    checkRunId: latestCheck?.id ?? null, statusId: latestStatus?.id ?? null,
  };
}

export function verifyQualificationRequest(context, api) {
  const { repository, candidateSha } = context;
  const base = `repos/${repository}`;
  const associated = api(`${base}/commits/${candidateSha}/pulls?per_page=100`, true);
  const matchesMerge = pr => pr.base?.ref === 'main' && pr.base.repo?.full_name === repository &&
    pr.merge_commit_sha === candidateSha && Number.isFinite(Date.parse(pr.merged_at));
  const original = associated.filter(matchesMerge);
  requireEvidence(original.length === 1 && Number.isSafeInteger(original[0].number),
    `${candidateSha} does not identify one merged PR into ${repository}:main`);
  const pr = api(`${base}/pulls/${original[0].number}`);
  requireEvidence(pr.number === original[0].number && pr.merged === true && pr.state === 'closed' && matchesMerge(pr) &&
    shaPattern.test(pr.head?.sha) && pr.head.sha === original[0].head?.sha && pr.merged_at === original[0].merged_at &&
    Date.parse(pr.created_at) <= Date.parse(pr.merged_at),
    `PR #${original[0].number} does not verify the original merge at ${candidateSha}`);

  const comparison = api(`${base}/compare/${candidateSha}...main?per_page=1`);
  requireEvidence(['ahead', 'identical'].includes(comparison.status) && comparison.merge_base_commit?.sha === candidateSha,
    `Selected merge ${candidateSha} is outside main history`);

  const rules = api(`${base}/rules/branches/main`, true).filter(rule => rule.type === 'required_status_checks');
  const required = rules.flatMap(rule => rule.parameters.required_status_checks);
  requireEvidence(required.length > 0 && required.every(rule => typeof rule?.context === 'string' && rule.context.length > 0),
    'No verifiable required check policy for main');
  const commit = `${base}/commits/${pr.head.sha}`;
  const checks = api(`${commit}/check-runs?per_page=100&filter=all`, true).flatMap(page => page.check_runs);
  // The statuses endpoint lists newest first, including status history.
  const statuses = api(`${commit}/statuses?per_page=100`, true);
  const originalSuites = new Map();
  const isOriginalActionsRun = check => {
    const suiteId = check.check_suite?.id;
    requireEvidence(Number.isSafeInteger(suiteId), `Missing Actions check suite for ${check.name}`);
    if (originalSuites.has(suiteId)) return originalSuites.get(suiteId);
    const runs = api(`${base}/actions/runs?check_suite_id=${suiteId}&per_page=100`, true).flatMap(page => page.workflow_runs);
    const [run] = runs;
    const unresolved = `Cannot verify Actions check suite ${suiteId} for ${check.name} on PR #${pr.number}`;
    requireEvidence(runs.length === 1 && run?.check_suite_id === suiteId && typeof run.event === 'string', unresolved);
    if (run.event === 'pull_request') {
      requireEvidence(shaPattern.test(run.head_sha) && typeof run.head_branch === 'string' &&
        Number.isSafeInteger(pr.head.repo?.id) && Number.isSafeInteger(run.head_repository?.id) &&
        Number.isFinite(Date.parse(run.created_at)) && Array.isArray(run.pull_requests) &&
        run.pull_requests.every(pull => Number.isSafeInteger(pull?.number)), unresolved);
    }
    // GitHub may omit PR links after the branch is deleted or for a fork.
    // In that case the run still carries the exact source repository, ref and head.
    const belongsToPR = run.event === 'pull_request' && run.head_sha === pr.head.sha &&
      run.head_branch === pr.head.ref && run.head_repository.id === pr.head.repo.id &&
      Date.parse(run.created_at) >= Date.parse(pr.created_at) && Date.parse(run.created_at) <= Date.parse(pr.merged_at) &&
      (run.pull_requests.length === 0 || run.pull_requests.some(pull => pull.number === pr.number));
    originalSuites.set(suiteId, belongsToPR);
    return belongsToPR;
  };

  return {
    ...context,
    origin: { pullRequest: pr.number, headSha: pr.head.sha, mergedAt: pr.merged_at },
    requiredChecks: required.map(rule => requiredEvidence(rule, checks, statuses, pr, isOriginalActionsRun)),
  };
}

function githubApi(endpoint, paginated = false) {
  const args = ['api', '--method', 'GET', '-H', 'X-GitHub-Api-Version: 2022-11-28', endpoint];
  if (paginated) args.push('--paginate', '--slurp');
  const result = JSON.parse(execFileSync('gh', args, {
    encoding: 'utf8', timeout: 60_000, maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
  }));
  // --slurp wraps each page. List endpoints return arrays and search endpoints
  // return one object per page.
  return paginated ? result.flat() : result;
}

function gitRevision(dir, revision) {
  return execFileSync('git', ['-C', dir, 'rev-parse', '--verify', revision], { encoding: 'utf8' }).trim();
}

export function syntheticQualification(context, request, workflowDir, candidateDir) {
  requireEvidence(Object.entries(context).every(([key, value]) => request?.[key] === value),
    'Qualification request does not match this workflow run, attempt and selected SHA');
  requireEvidence(gitRevision(workflowDir, 'HEAD') === context.workflowSha,
    `Workflow checkout does not match ${context.workflowSha}`);
  requireEvidence(gitRevision(candidateDir, 'HEAD') === request.candidateSha,
    `Candidate checkout does not match ${request.candidateSha}`);
  return {
    format: syntheticPolicy,
    evidenceKind: 'synthetic',
    releaseAuthorization: false,
    request,
    requestDigest: digest(request),
    manifestDigest: digest(syntheticManifest),
    candidateTree: gitRevision(candidateDir, 'HEAD^{tree}'),
    cases: [{ id: checkoutIdentityCase, conclusion: 'success' }],
  };
}

/** @param {string[]} args */
function main(args, env) {
  const [mode, workflowDir, candidateDir, reportPath] = args;
  const context = qualificationContext(env);
  if (mode === 'select') {
    requireEvidence(gitRevision('.', 'HEAD') === context.workflowSha, `Workflow checkout does not match ${context.workflowSha}`);
    const request = verifyQualificationRequest(context, githubApi);
    appendFileSync(env.GITHUB_OUTPUT, `candidate_sha=${request.candidateSha}\nrequest=${JSON.stringify(request)}\n`);
    console.log(`Verified ${request.candidateSha} from PR #${request.origin.pullRequest} for synthetic qualification.`);
  } else if (mode === 'synthetic') {
    const report = syntheticQualification(context, JSON.parse(env.QUALIFICATION_REQUEST), workflowDir, candidateDir);
    writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, { flag: 'wx' });
    console.log(`Wrote synthetic evidence for ${report.request.candidateSha} to ${reportPath}`);
  } else {
    throw new Error('Usage: release-qualification.mjs select | synthetic <workflow-dir> <candidate-dir> <report-path>');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    main(process.argv.slice(2), process.env);
  } catch (error) {
    console.error(`Qualification failed: ${error.message}`);
    process.exitCode = 1;
  }
}
