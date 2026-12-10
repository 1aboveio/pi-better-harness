import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';

export function verifyClient(prepared, agent, artifact) {
  const npm = join(agent, 'npm');
  const tarballs = join(agent, 'tarballs');
  assert.ok(lstatSync(agent).isDirectory(), 'Expected an in-place agent directory');
  assert.ok(lstatSync(npm).isDirectory(), 'Expected an in-place agent npm directory');
  const realNpm = realpathSync(npm);
  assert.equal(realNpm, join(realpathSync(agent), 'npm'));
  assert.ok(lstatSync(tarballs).isSymbolicLink(), 'Missing agent tarball junction');
  assert.equal(realpathSync(tarballs), realpathSync(join(prepared, 'tarballs')));
  for (const name of ['package.json', 'package-lock.json']) {
    assert.ok(readFileSync(join(npm, name)).equals(readFileSync(join(prepared, 'npm', name))), `Agent ${name} differs from the prepared input`);
  }
  const sha = path => createHash('sha256').update(readFileSync(path)).digest('hex');
  assert.equal(sha(join(npm, 'package-lock.json')), artifact.clientLockSha256);
  const lock = JSON.parse(readFileSync(join(npm, 'package-lock.json'))).packages;
  const installed = JSON.parse(readFileSync(join(npm, 'node_modules/.package-lock.json'))).packages;
  for (const [name, pkg] of Object.entries(artifact.packages)) {
    assert.equal(realpathSync(join(npm, 'node_modules', name)), join(realNpm, 'node_modules', name));
    assert.equal(installed[`node_modules/${name}`].version, pkg.version);
    assert.equal(installed[`node_modules/${name}`].integrity, pkg.integrity);
  }
  for (const name of ['@esbuild/win32-x64', '@koromix/koffi-win32-x64']) {
    const key = `node_modules/${name}`;
    assert.equal(installed[key]?.integrity, lock[key].integrity, `Missing pinned native dependency ${name}`);
  }
  assert.equal(sha(join(npm, 'node_modules/pi-better-server/scripts/private-runtime/package-lock.json')), artifact.privateLockSha256);
  const bindingDir = join(npm, 'node_modules', '@koromix', 'koffi-win32-x64');
  const binding = createRequire(import.meta.url).resolve(bindingDir);
  assert.equal(binding, join(realNpm, 'node_modules', '@koromix', 'koffi-win32-x64', 'index.js'));
  assert.ok(lstatSync(join(bindingDir, 'win32_x64', 'koffi.node')).isFile());
  return binding;
}
