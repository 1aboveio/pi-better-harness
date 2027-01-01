import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, win32, posix } from 'node:path';
import { test } from 'node:test';
import { extensionDependencyPath, insideExtensionRoot, isLocalExtensionPath } from '../extension-paths.mjs';
import { resolveChildClosure } from '../child-dependencies.mjs';
import { resolveExtensions } from '../extensions.mjs';
import { resolveExtensionPath } from '../config.ts';

test('Windows requires a drive-qualified local extension and keeps a dependency on its original drive', () => {
    for (const spec of ['/queue.js', '\\queue.js', 'C:queue.js', '\\\\server\\share\\queue.js',
        '//server/share/queue.js', '\\\\?\\C:\\queue.js', 'C:\\queue.js:stream']) {
        assert.equal(isLocalExtensionPath(spec, win32), false, spec);
        assert.throws(() => extensionDependencyPath(spec, 'C:\\Pi', win32), /drive letter/);
    }
    for (const spec of ['D:\\Apps\\queue.js', 'D:/Apps/queue.js']) {
        assert.equal(isLocalExtensionPath(spec, win32), true);
        assert.equal(extensionDependencyPath(spec, 'C:\\Pi', win32), spec);
        assert.equal(insideExtensionRoot('C:\\Pi', spec, win32), false);
    }
    assert.equal(extensionDependencyPath('./hook.js', 'C:\\Pi', win32), 'C:\\Pi\\hook.js');
    assert.equal(insideExtensionRoot('C:\\Pi', 'c:\\Pi\\hook.js', win32), true);
    assert.equal(insideExtensionRoot('C:\\Pi', 'C:\\Pi-other\\hook.js', win32), false);
    assert.equal(insideExtensionRoot('/Pi', '/pi/hook.js', posix), false);
});

test('ordinary provider contracts resolve under the declaring package with native separators', async t => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'provider-contract-')));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const root = join(dir, 'router');
    mkdirSync(root);
    const contract = join(root, 'requirements.mjs');
    writeFileSync(contract, 'export default () => ({ providers: [], modelGroups: [] });');
    const config = { providerExtensions: { router: root } };
    const model = 'router/auto';
    const run = childRequirements => {
        writeFileSync(join(root, 'package.json'), JSON.stringify({ pi: { childRequirements } }));
        return resolveChildClosure({ model, virtual: true, config, resolution: resolveExtensions({ model, config }), resolvePath: resolveExtensionPath });
    };
    assert.equal(resolveExtensionPath(contract, dir), contract);
    assert.equal((await run('./requirements.mjs')).declarations[0].entry, contract);
    await assert.rejects(run('../outside.mjs'), /childRequirements escapes/);
});