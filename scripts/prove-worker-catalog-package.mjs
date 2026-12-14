/** Offline acceptance check: install the packed CLI without Pi peers and resolve workers. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = mkdtempSync(join(tmpdir(), 'worker-catalog-package-'));
const bundle = process.argv.includes('--bundle');
const packageName = bundle ? 'pi-better-harness' : 'pi-better-subagents';
const packageRoot = fileURLToPath(new URL(`../packages/${packageName}/`, import.meta.url));
try {
    const dependencies = ['pi-better-server', ...(bundle ? ['pi-better-subagents', 'pi-better-background-tasks', 'pi-better-goal'] : [])];
    const tarballs = [packageRoot, ...dependencies.map(name => fileURLToPath(new URL(`../packages/${name}/`, import.meta.url)))].map(cwd => {
        const [packed] = JSON.parse(execFileSync('npm', ['pack', '--json', '--ignore-scripts', '--pack-destination', root], {
            cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
        }));
        return join(root, packed.filename);
    });
    const installation = join(root, 'installation');
    execFileSync('npm', ['install', '--prefix', installation, '--offline', '--ignore-scripts', '--legacy-peer-deps', '--no-audit', '--no-fund', ...tarballs], {
        encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'],
    });
    const request = {
        version: 1, harness: 'pi', cwd: root, userRoot: join(root, 'empty-user'), projectTrusted: false,
        available: ['openai/gpt-6.1-sol', 'openai/gpt-6-luna', 'openai/gpt-6.3-astra'].map((model) => ({
            model, supportedEfforts: ['medium', 'high'],
        })),
    };
    // Both packages expose the same executable name. Invoke the package under test.
    const installed = join(installation, 'node_modules', packageName);
    const manifest = JSON.parse(readFileSync(join(installed, 'package.json'), 'utf8'));
    const plan = JSON.parse(execFileSync(process.execPath, [join(installed, manifest.bin['pi-agent-catalog'])], {
        cwd: root, input: JSON.stringify(request), encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'],
    }));
    assert.equal(plan.ok, true, JSON.stringify(plan.diagnostics));
    assert.deepEqual(plan.slots.implementer.launch, { role: 'developer' });
    assert.equal(plan.slots.implementer.model, 'openai/gpt-6.1-sol');
    assert.equal(plan.slots.implementer.selection.model.source, 'role-default');
    console.log(`Packed ${packageName} CLI installation passed: role defaults resolved without Pi peers or network access.`);
} finally {
    rmSync(root, { recursive: true, force: true });
}