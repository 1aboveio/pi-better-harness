import { readdirSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { basename, resolve } from 'node:path';
import { run } from 'node:test';
import { spec } from 'node:test/reporters';
import { pipeline } from 'node:stream/promises';
import { makeOwnedRuntimeFixture, prepareRuntimeTemplate, removeOwnedFixture } from './test-support/remove-owned-fixture.mjs';

const started = performance.now();
const files = readdirSync('scripts').filter(name => name.endsWith('.test.mjs')).map(name => resolve('scripts', name));
const templateDir = makeOwnedRuntimeFixture('pi-root-');
try {
  const template = await prepareRuntimeTemplate(templateDir);
  if (template) process.env.PI_TEST_RUNTIME_TEMPLATE = template;
  const events = run({ files, concurrency: Math.min(6, availableParallelism()),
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
  await pipeline(events, spec, process.stdout, { end: false });
  if (slowestFile) console.log(`Slowest test file: ${basename(slowestFile)} (${(longest / 1000).toFixed(1)}s)`);
} finally {
  removeOwnedFixture(templateDir);
  console.log(`Root test wall time including setup and cleanup: ${((performance.now() - started) / 1000).toFixed(1)}s`);
}
