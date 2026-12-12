import { readdirSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { basename, resolve } from 'node:path';
import { run } from 'node:test';
import { spec } from 'node:test/reporters';
import { makeOwnedRuntimeFixture, prepareRuntimeTemplate, removeOwnedFixture } from './test-support/remove-owned-fixture.mjs';

const started = performance.now();
const files = readdirSync('scripts').filter(name => name.endsWith('.test.mjs')).map(name => resolve('scripts', name));
files.push(resolve('scripts/test-support/runtime-template.test.mjs'));
// A suite owns its agents and servers, even when invoked from a managed Pi session.
for (const key of ['PI_SERVER_COMMAND', 'PI_SERVER_DIR', 'PI_SERVER_ACTIVATION_ID', 'PI_SERVER_RUNTIME_MANIFEST', 'PI_SERVER_GUARDED_CHILD', 'PI_SERVER_GUARDIAN_REBIND', 'PI_TEST_RUNTIME_TEMPLATE']) {
  delete process.env[key];
}
const templateDir = makeOwnedRuntimeFixture('pi-root-');
try {
  const template = await prepareRuntimeTemplate(templateDir);
  if (template) process.env.PI_TEST_RUNTIME_TEMPLATE = template;
  const events = run({ files, concurrency: template ? Math.min(3, availableParallelism()) : 1,
    execArgv: ['--import', 'tsx', '--import', './scripts/isolate-registry.mjs'], argv: [] });
  let longest = 0;
  let slowestFile;
  events.on('data', event => {
    const { type, data } = event;
    if (type === 'test:fail') process.exitCode = 1;
    if (type === 'test:complete' && files.includes(data.name) && data.details.duration_ms > longest) {
      longest = data.details.duration_ms;
      slowestFile = data.name;
    }
  });
  for await (const text of events.compose(spec())) process.stdout.write(text);
  if (slowestFile) console.log(`Slowest test file: ${basename(slowestFile)} (${(longest / 1000).toFixed(1)}s)`);
} finally {
  removeOwnedFixture(templateDir);
  console.log(`Root test wall time including setup and cleanup: ${((performance.now() - started) / 1000).toFixed(1)}s`);
}
