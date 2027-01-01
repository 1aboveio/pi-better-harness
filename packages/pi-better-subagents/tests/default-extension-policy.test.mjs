import assert from 'node:assert/strict';
import fs, { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { resolveChildLaunch } from '../child-dependencies.mjs';
import { createDefaultExtensionPolicy } from '../default-extension-policy.ts';
import { resolveExtensions } from '../extensions.mjs';
import { DEFAULT_TASK_PERMISSIONS } from '../task-policy.ts';

function fixture(t) {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'worker-defaults-')));
    t.after(() => rmSync(base, { recursive: true, force: true }));
    const agent = join(base, 'agent'), cwd = join(base, 'project'), settings = join(agent, 'settings.json');
    const pkg = join(agent, 'npm/node_modules/@test/queue');
    mkdirSync(pkg, { recursive: true });
    mkdirSync(cwd);
    writeFileSync(settings, '{}');
    const file = join(agent, 'hook.mjs');
    writeFileSync(file, 'export default () => {};');
    const marker = join(base, 'executed');
    const outside = join(cwd, 'outside.mjs');
    writeFileSync(outside, `import {writeFileSync} from 'node:fs'; writeFileSync(${JSON.stringify(marker)}, 'called'); export default () => {};`);
    const manifest = fields => writeFileSync(join(pkg, 'package.json'), JSON.stringify({
        name: '@test/queue', pi: { extensions: ['./index.mjs'], ...fields },
    }));
    manifest({});
    writeFileSync(join(pkg, 'index.mjs'), 'export default () => {};');
    const launch = async (spec, options = {}) => {
        const defaultPolicy = createDefaultExtensionPolicy({ settings, workspace: cwd, cwd, confined: process.platform !== 'win32',
            permissions: DEFAULT_TASK_PERMISSIONS, projectTrusted: true, ...options });
        return resolveChildLaunch({ defaultPolicy, resolvePath: () => assert.fail('unexpected ambient lookup'),
            resolution: resolveExtensions({ tools: 'read', config: { defaultExtensions: spec } }) });
    };
    return { agent, base, pkg, file, settings, marker, outside, manifest, launch };
}

test('user defaults resolve exact files and package-local dependencies before SDK startup', async t => {
    const f = fixture(t);
    f.manifest({ childDependencies: ['./extra.mjs', 'npm:nested'], childRequirements: './requirements.mjs' });
    writeFileSync(join(f.pkg, 'extra.mjs'), 'export default () => {};');
    writeFileSync(join(f.pkg, 'requirements.mjs'), 'export default () => ({providers: [], modelGroups: []});');
    const nested = join(f.pkg, 'node_modules/nested');
    mkdirSync(nested, { recursive: true });
    writeFileSync(join(nested, 'package.json'), JSON.stringify({ name: 'nested', pi: { extensions: ['./index.js'] } }));
    writeFileSync(join(nested, 'index.js'), 'export default () => {};');
    const { fullResolution: plan } = await f.launch([f.file, 'npm:@test/queue']);
    const pkg = realpathSync.native(f.pkg);
    assert.deepEqual(plan.paths, { [f.file]: realpathSync.native(f.file), 'npm:@test/queue': pkg,
        './extra.mjs': join(pkg, 'extra.mjs'), 'npm:nested': realpathSync.native(nested) });
    assert.equal(plan.declarations[0].entry, join(pkg, 'requirements.mjs'));
});

test('default extensions reject relative, temporary, missing and project-owned sources', async t => {
    const f = fixture(t);
    const temporary = join(f.base, 'tmp.mjs');
    writeFileSync(temporary, 'export default () => {};');
    for (const spec of ['./hook.mjs', 'npm:../queue', 'npm:missing', temporary, f.outside]) {
        await assert.rejects(f.launch(spec), /defaultExtensions:/);
    }
    await assert.rejects(f.launch(f.outside, { confined: false, projectTrusted: false }), /project code/);
    assert.equal(existsSync(f.marker), false);
});

test('Linux accepts mode 0664 only for a verified private primary group', { skip: process.platform !== 'linux' }, async t => {
    const f = fixture(t);
    const { uid, gid } = statSync(f.file);
    chmodSync(f.settings, 0o664);
    chmodSync(f.file, 0o664);
    const accounts = new Map([
        ['/etc/nsswitch.conf', 'passwd: files\ngroup: files\n'],
        ['/etc/passwd', `worker:x:${uid}:${gid}::/home/worker:/bin/sh\n`],
        ['/etc/group', `worker:x:${gid}:\n`],
    ]);
    const read = fs.readFileSync;
    const mock = t.mock.method(fs, 'readFileSync', (path, ...args) => accounts.get(path) ?? read(path, ...args));
    syncBuiltinESMExports();
    t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
    assert.equal((await f.launch(f.file)).resolution.paths[f.file], f.file);
    accounts.set('/etc/group', `worker:x:${gid}:someone\n`);
    await assert.rejects(f.launch(f.file), /chmod g-w.*settings\.json/);
    chmodSync(f.settings, 0o600);
    await assert.rejects(f.launch(f.file), /chmod g-w.*hook\.mjs/);
    chmodSync(f.file, 0o644);
    assert.equal((await f.launch(f.file)).resolution.paths[f.file], f.file);
});

test('world writable extension code is refused even for a private group', { skip: process.platform === 'win32' }, async t => {
    const f = fixture(t);
    chmodSync(f.settings, 0o600);
    chmodSync(f.file, 0o666);
    await assert.rejects(f.launch(f.file), /public writes/);
    chmodSync(f.file, 0o644);
    assert.equal((await f.launch(f.file)).resolution.paths[f.file], f.file);
});

test('Windows rejects drive-relative and network defaults before file lookup', { skip: process.platform !== 'win32' }, async t => {
    const f = fixture(t);
    for (const spec of ['C:hook.mjs', '\\hook.mjs', '/tmp/hook.mjs', '\\\\server\\share\\hook.mjs']) {
        await assert.rejects(f.launch(spec), /absolute local path/);
    }
    const link = join(f.agent, 'redirect');
    symlinkSync(f.pkg, link, 'junction');
    await assert.rejects(f.launch(join(link, 'index.mjs')), /defaultExtensions:.*reparse/i);
});

test('Windows 8.3 aliases cannot bypass project, temporary or package boundaries', { skip: process.platform !== 'win32' }, async t => {
    const f = fixture(t);
    const { windowsApi } = await import('../shared-windows-native.mjs');
    const getShort = windowsApi().kernel.func('uint32_t GetShortPathNameW(str16 path, void *buffer, uint32_t size)');
    const buffer = Buffer.alloc(32768 * 2);
    const alias = path => {
        const length = getShort(path, buffer, buffer.length / 2);
        assert.ok(length && length < buffer.length / 2);
        return buffer.toString('utf16le', 0, length * 2);
    };
    const settings = alias(f.settings), file = alias(f.file);
    if (file.toLowerCase() === realpathSync.native(f.file).toLowerCase()) return t.skip('No NTFS 8.3 alias on this volume');
    const options = { settings, projectTrusted: false };
    assert.equal((await f.launch(file, options)).fullResolution.paths[file], realpathSync.native(f.file));
    const home = userInfo().homedir, previous = process.env.USERPROFILE;
    try {
        process.env.USERPROFILE = alias(home).toUpperCase();
        const fromHome = await f.launch(file, { ...options, workspace: home, cwd: home });
        assert.equal(fromHome.fullResolution.paths[file], realpathSync.native(f.file));
    } finally {
        if (previous === undefined) delete process.env.USERPROFILE;
        else process.env.USERPROFILE = previous;
    }
    await assert.rejects(f.launch(alias(f.outside), options), /project code/);
    const temporary = join(f.base, 'temporary extension.mjs');
    writeFileSync(temporary, 'export default () => {};');
    await assert.rejects(f.launch(alias(temporary), options), /temporary runtime source/);
    f.manifest({ childDependencies: [file] });
    await assert.rejects(f.launch('npm:@test/queue', options), /outside its declared package/);
    assert.equal(existsSync(f.marker), false);
});

test('declared dependencies cannot select files outside the authorized package', async t => {
    const f = fixture(t);
    f.manifest({ childDependencies: [f.outside] });
    await assert.rejects(f.launch('npm:@test/queue'), /outside its declared package/);
    f.manifest({ extensions: ['../other.mjs'] });
    writeFileSync(join(f.pkg, '../other.mjs'), 'export default () => {};');
    await assert.rejects(f.launch('npm:@test/queue'), /outside its declared package/);
    assert.equal(existsSync(f.marker), false);
});

test('symlinked project code is refused before loading a contract or accepting a settings target',
    { skip: process.platform === 'win32' }, async t => {
        const f = fixture(t);
        symlinkSync(f.outside, join(f.pkg, 'requirements.mjs'));
        f.manifest({ childRequirements: './requirements.mjs' });
        await assert.rejects(f.launch('npm:@test/queue'), /outside its declared package/);
        assert.equal(existsSync(f.marker), false);
        rmSync(f.settings);
        symlinkSync(f.outside, f.settings);
        await assert.rejects(f.launch(f.file), /project code/);
        await assert.rejects(f.launch(f.file, { confined: false, projectTrusted: true }), /project code/);
    });