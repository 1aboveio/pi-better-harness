import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = process.argv[2];
const read = (side, file) => JSON.parse(readFileSync(join(dir, side, file), 'utf8').replace(/^\uFEFF/, ''));
const pins = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'pins.json'), 'utf8'));
const runs = ['baseline', 'candidate'].map(side => {
  const run = read(side, 'verification.json');
  const cleanup = read(side, 'profile-cleanup.json');
  assert.equal(run.verified, true);
  assert.equal(run.mode, 'daemon');
  assert.equal(run.staged.build.contentId, pins.windowsDaemonBuilds[side]);
  assert.equal(run.staged.version, 'win32-x64:24.14.1');
  for (const role of ['pi', 'server', 'guardian']) {
    assert.equal(run.idle.processes.filter(process => process.role === role).length, 1);
  }
  assert.deepEqual(cleanup, { accountRemoved: true, profileRemoved: true, remainingOwnedPids: [] });
  return run;
});
assert.deepEqual(runs[0].machine, runs[1].machine);
assert.deepEqual(runs[0].pi, runs[1].pi);
assert.equal(runs[0].source, '6df5436f6fa91a8653bcd358beaa6f51cd48dd08');
assert.equal(runs[1].source, '01f92a0245ef1b0056bd35bc939a46e3f9e61ebf');
writeFileSync(join(dir, 'comparison.json'), JSON.stringify({ scope: 'one idle Pi attached to a staged warm Daemon per side, serial on one GitHub-hosted Windows x64 runner',
  cpuUnit: '100 ns of process user plus kernel time', memory: 'process sums of working set bytes and private committed bytes reported separately',
  budgets: [], runs }, null, 2) + '\n');
