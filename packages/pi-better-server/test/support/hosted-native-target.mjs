import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { findPackageJSON } from 'node:module';
import { join, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

const roots = ['package.json', 'package-lock.json', 'packages/pi-better-server',
  'packages/pi-better-goal', 'packages/pi-better-background-tasks'];

/** Check the tracked target bytes after npm ci, before opening any workload state. */
export function hostedNativeTarget(repository, directory, revision) {
  const root = realpathSync(directory);
  assert.ok(root !== realpathSync(repository) && !existsSync(join(root, '.git')), 'Expected an independent source archive install');
  const git = (...args) => execFileSync('git', args, { cwd: repository, encoding: 'utf8' });
  assert.match(revision, /^[\da-f]{40}$/, 'Use the complete target commit SHA');
  const tree = git('rev-parse', `${revision}^{tree}`).trim();
  const algorithm = git('rev-parse', '--show-object-format').trim();
  assert.ok(['sha1', 'sha256'].includes(algorithm));
  const records = git('ls-tree', '-rz', revision, '--', ...roots).split('\0').filter(Boolean);
  assert.ok(records.some(record => record.endsWith('\tpackages/pi-better-server/test/support/owned-daemon.ts')), 'Target revision has no hosted daemon fixture');
  for (const record of records) {
    const [metadata, path] = record.split('\t');
    const [mode, type, expected] = metadata.split(' ');
    assert.equal(type, 'blob', path);
    assert.ok(mode.startsWith('100'), `Unexpected tracked file mode at ${path}`);
    const absolute = join(root, path);
    assert.equal(realpathSync(absolute), absolute, `Target path redirects outside its archive: ${path}`);
    const bytes = readFileSync(absolute);
    const actual = createHash(algorithm).update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
    assert.equal(actual, expected, `Target bytes differ from ${revision}: ${path}`);
  }
  const daemon = join(root, 'packages/pi-better-server/test/support/owned-daemon.ts');
  const sdkManifest = realpathSync(findPackageJSON('@earendil-works/pi-coding-agent', pathToFileURL(daemon)));
  assert.ok(sdkManifest.startsWith(root + sep), 'SDK resolved outside the target install');
  const sdk = JSON.parse(readFileSync(sdkManifest, 'utf8')).version;
  const lockBytes = readFileSync(join(root, 'package-lock.json'));
  const lock = JSON.parse(lockBytes);
  const sdkLock = lock.packages[sdkManifest.slice(root.length + 1, -'/package.json'.length)];
  assert.equal(sdk, sdkLock?.version, 'Installed SDK does not match its target lock entry');
  return { root, daemon, revision, tree, sdk,
    lockSha256: createHash('sha256').update(lockBytes).digest('hex') };
}
