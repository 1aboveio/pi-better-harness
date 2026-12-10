import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = process.argv[2];
const read = file => JSON.parse(readFileSync(join(dir, 'candidate', file), 'utf8').replace(/^\uFEFF/, ''));
const pins = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'pins.json'), 'utf8'));
assert.ok(!existsSync(join(dir, 'baseline')), 'Expected only candidate evidence');
const run = read('verification.json');
const cleanup = read('profile-cleanup.json');
const driverExit = read('driver-exit.json');
assert.equal(run.verified, true);
assert.equal(run.mode, 'daemon');
assert.equal(run.source, pins.candidate.source);
assert.equal(run.staged.build.contentId, pins.windowsDaemonBuilds.candidate);
assert.equal(run.staged.version, 'win32-x64:24.14.1');
for (const role of ['pi', 'server', 'guardian']) {
  assert.equal(run.idle.processes.filter(process => process.role === role).length, 1);
}
assert.deepEqual(cleanup, { accountRemoved: true, profileRemoved: true, remainingOwnedPids: [] });
assert.deepEqual(driverExit.outerTermination, null);
assert.equal(driverExit.timedOut, false);
assert.equal(driverExit.code, 0);
assert.equal(driverExit.job.activeProcesses, 0);
assert.deepEqual(driverExit.survivors, []);
assert.ok(!existsSync(join(dir, 'candidate/forced-cleanup.json')), 'Candidate required forced cleanup');
writeFileSync(join(dir, 'candidate-only.json'), JSON.stringify({ scope: 'candidate-only Windows x64 warm Daemon clean-stop trial with one idle Pi',
  cpuUnit: '100 ns of process user plus kernel time', memory: 'process sums of working set bytes and private committed bytes reported separately',
  run, cleanup }, null, 2) + '\n');
