import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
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
        const defaultPolicy = createDefaultExtensionPolicy({ settings, workspace: cwd, cwd, confined: true,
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
    assert.deepEqual(plan.paths, { [f.file]: f.file, 'npm:@test/queue': f.pkg,
        './extra.mjs': join(f.pkg, 'extra.mjs'), 'npm:nested': nested });
    assert.equal(plan.declarations[0].entry, join(f.pkg, 'requirements.mjs'));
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