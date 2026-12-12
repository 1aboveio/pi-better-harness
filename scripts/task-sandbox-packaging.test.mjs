// @covers task-sandbox.packaging
// @level integration
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { taskSandboxCopies } from './sync-task-sandbox.mjs';

test('both task executors match their canonical shared implementation', () => {
  for (const copy of taskSandboxCopies()) assert.equal(readFileSync(copy.path, 'utf8'), copy.content, `${copy.path}: run npm run sync:task-sandbox`);
});

test('standalone consumers include the task executor and mandatory child launcher', () => {
  for (const name of ['pi-better-sandbox', 'pi-better-subagents']) {
    const output = JSON.parse(execFileSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], {
      cwd: resolve('packages', name), encoding: 'utf8', shell: process.platform === 'win32',
    }));
    const pack = Array.isArray(output) ? output[0] : Object.values(output)[0];
    assert.ok(pack?.files, `${name}: npm pack returned no file manifest`);
    const files = new Set(pack.files.map((entry) => entry.path));
    for (const path of ['shared-task-sandbox.ts', 'shared-task-files.ts', 'shared-task-apply-patch.ts', 'shared-task-tools.ts', 'shared-task-process-list.ts', 'shared-task-process-identity.ts', 'shared-task-exec.ts', 'shared-task-application.ts', 'shared-sandbox-diagnostics.ts']) assert.ok(files.has(path), `${name} missing ${path}`);
    assert.ok(files.has('shared-sandbox-core.ts'), `${name} missing the generated sandbox core`);
    if (name === 'pi-better-sandbox') {
      assert.ok(files.has('diagnostics-command.ts'));
      assert.ok(files.has('index.ts'), 'the extension entry point must stay published');
      assert.ok(!pack.files.some(({path}) => path.startsWith('bin/')), 'the package ships no launcher');
      assert.ok(!pack.files.some(({path}) => path.startsWith('test/')), 'test fixtures must not reach the tarball');
    }
    if (name === 'pi-better-subagents') {
      assert.ok(files.has('sandbox.ts'), 'the subagent policy adapter must stay published');
      for (const path of ['task-runtime.mjs', 'task-guard.ts', 'task-tool-owner.ts', 'task-policy.ts']) assert.ok(files.has(path), `${name} missing ${path}`);
    }
  }
});
