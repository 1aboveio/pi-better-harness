import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { selectRootTests } from './run-root-tests.mjs';

test('root CI lanes cover the full root suite once, including shared runtime template tests', () => {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const all = selectRootTests(root);
  const lanes = ['1', '2', '3', '4'].map(lane => selectRootTests(root, lane));
  assert.deepEqual(lanes.flat().sort(), all.sort());
  assert.ok(all.includes(join(root, 'scripts/test-support/runtime-template.test.mjs')));
  assert.notEqual(lanes.findIndex(files => files.some(file => file.endsWith('observed-waits.integration.test.mjs'))),
    lanes.findIndex(files => files.some(file => file.endsWith('navigator-detail.tui.e2e.test.mjs'))));
});

test('a root CI lane reports a native test failure', t => {
  const root = mkdtempSync(join(tmpdir(), 'ci-root-lane-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const target = join(root, 'scripts/test-support/runtime-template.test.mjs');
  mkdirSync(join(root, 'scripts/test-support'), { recursive: true });
  writeFileSync(target, 'throw new Error("intentional root failure");');
  writeFileSync(join(root, 'scripts/isolate-registry.mjs'), '');
  const fakeTsx = join(root, 'node_modules/tsx');
  mkdirSync(fakeTsx, { recursive: true });
  writeFileSync(join(fakeTsx, 'package.json'), JSON.stringify({ exports: './index.mjs' }));
  writeFileSync(join(fakeTsx, 'index.mjs'), '');

  const lane = ['1', '2', '3', '4'].find(candidate => selectRootTests(root, candidate).includes(target));
  const env = { ...process.env, PI_SERVER_NODE_VERSION: 'unbundled-fixture-version' };
  delete env.NODE_TEST_CONTEXT;
  const script = fileURLToPath(new URL('./run-root-tests.mjs', import.meta.url));
  const result = spawnSync(process.execPath, ['--import', import.meta.resolve('tsx'), script, '--ci-lane', lane], {
    cwd: root, encoding: 'utf8', env,
  });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout, /intentional root failure/);
});
