import { readdirSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { run } from 'node:test';
import { spec } from 'node:test/reporters';
import { pathToFileURL } from 'node:url';
import { makeOwnedRuntimeFixture, prepareRuntimeTemplate, removeOwnedFixture } from './test-support/remove-owned-fixture.mjs';

// Rounded file costs from runs 49000430739 and 49010833261, including setup.
// The shared template file took 40s in local Node 22 validation.
// Short and new files also participate, with a default cost of 2 seconds.
const fileSeconds = {
  'agents-settings.tui.e2e.test.mjs': 28,
  'agents-skills.tui.e2e.test.mjs': 28,
  'callback-availability-runtime.test.mjs': 30,
  'goal-pause.tui.e2e.test.mjs': 11,
  'harness-default-capability.test.mjs': 12,
  'harness-commands.test.mjs': 11,
  'harness-session.e2e.test.mjs': 23,
  'harness-settings.tui.e2e.test.mjs': 17,
  'navigator-detail.tui.e2e.test.mjs': 79,
  'navigator-sticky.tui.e2e.test.mjs': 47,
  'observed-waits.integration.test.mjs': 85,
  'outcome-todo.tui.e2e.test.mjs': 37,
  'plan-navigation.tui.e2e.test.mjs': 13,
  'reload-ssh-durability.e2e.test.mjs': 58,
  'reload-subagent-lifecycle.e2e.test.mjs': 45,
  'runtime-template.test.mjs': 40,
  'sandbox-diagnostics.tui.e2e.test.mjs': 5,
  'sandbox-permissions.tui.e2e.test.mjs': 11,
  'subagents-settings.tui.e2e.test.mjs': 34,
  'subagent-settings-runtime.test.mjs': 25,
  'sync-shared-sandbox-core.test.mjs': 25,
  'test-ci-workspaces.test.mjs': 6,
  'tool-header-animation.tui.e2e.test.mjs': 7,
  'windows-runtime-generation-install.test.mjs': 12,
};

// These files cold-load the Subagents extension. The three in scripts-1
// started together in run 49010833261 and Navigator Sticky missed its startup deadline.
const competingTuiStarts = new Set([
  'agents-settings.tui.e2e.test.mjs',
  'agents-skills.tui.e2e.test.mjs',
  'navigator-detail.tui.e2e.test.mjs',
  'navigator-sticky.tui.e2e.test.mjs',
]);

export function selectRootTests(root, lane) {
  const files = readdirSync(join(root, 'scripts')).filter(name => name.endsWith('.test.mjs')).sort()
    .map(name => join(root, 'scripts', name));
  files.push(join(root, 'scripts/test-support/runtime-template.test.mjs'));
  if (lane === undefined) return files;
  if (!/^[1-4]$/.test(lane)) throw new Error('Usage: run-root-tests.mjs [--ci-lane 1|2|3|4]');

  const cost = file => fileSeconds[basename(file)] ?? 2;
  // Reserve wall time for the performance and codemode checks.
  const lanes = [14, 0, 7, 0].map(seconds => ({ seconds: seconds * 3, files: [], hasCompetingStart: false }));
  for (const file of files.sort((a, b) => cost(b) - cost(a))) {
    const competingStart = competingTuiStarts.has(basename(file));
    const eligible = competingStart ? lanes.filter(lane => !lane.hasCompetingStart) : lanes;
    const next = eligible.reduce((a, b) => a.seconds <= b.seconds ? a : b);
    next.files.push(file);
    next.seconds += cost(file);
    if (competingStart) next.hasCompetingStart = true;
  }
  return lanes[Number(lane) - 1].files;
}

async function main(args) {
  if (args.length && (args.length !== 2 || args[0] !== '--ci-lane')) {
    throw new Error('Usage: run-root-tests.mjs [--ci-lane 1|2|3|4]');
  }
  const files = selectRootTests(process.cwd(), args[1]);
  const started = performance.now();
  // A suite owns its agents and servers, even when invoked from a managed Pi session.
  for (const key of ['PI_SERVER_COMMAND', 'PI_SERVER_DIR', 'PI_SERVER_ACTIVATION_ID', 'PI_SERVER_RUNTIME_MANIFEST', 'PI_SERVER_GUARDED_CHILD', 'PI_SERVER_GUARDIAN_REBIND', 'PI_TEST_RUNTIME_TEMPLATE']) {
    delete process.env[key];
  }
  if (args.length && process.platform === 'linux') process.env.PI_PLAN_TUI_MOUSE ??= '1';
  const templateDir = makeOwnedRuntimeFixture('pi-root-');
  try {
    const template = await prepareRuntimeTemplate(templateDir);
    if (template) process.env.PI_TEST_RUNTIME_TEMPLATE = template;
    if (args.length) console.log(`Root runtime setup: ${((performance.now() - started) / 1000).toFixed(1)}s`);
    const events = run({ files, concurrency: template ? Math.min(3, availableParallelism()) : 1,
      execArgv: ['--import', 'tsx', '--import', './scripts/isolate-registry.mjs'], argv: [] });
    const fileSet = new Set(files);
    const timings = new Map();
    events.on('data', ({ type, data }) => {
      if (type === 'test:fail') process.exitCode = 1;
      if (type === 'test:complete' && fileSet.has(data.name)) timings.set(data.name, data.details.duration_ms);
    });
    for await (const text of events.compose(spec())) process.stdout.write(text);
    if (args.length) {
      for (const [file, duration] of timings) console.log(`Root test file: ${basename(file)} (${(duration / 1000).toFixed(1)}s)`);
    } else if (timings.size) {
      const [file, duration] = [...timings].reduce((a, b) => a[1] >= b[1] ? a : b);
      console.log(`Slowest test file: ${basename(file)} (${(duration / 1000).toFixed(1)}s)`);
    }
  } finally {
    removeOwnedFixture(templateDir);
    console.log(`Root test wall time including setup and cleanup: ${((performance.now() - started) / 1000).toFixed(1)}s`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await main(process.argv.slice(2));
}
