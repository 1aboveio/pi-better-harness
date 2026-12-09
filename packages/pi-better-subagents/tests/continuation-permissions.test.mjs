import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { planTaskTools } from '../subagent-tools.ts';
import { assertContinuationExtensions, ContinuationError, rebindRetainedContinuationExtensions } from '../continuation.ts';
import { extensionArgs, resolveExtensions } from '../extensions.mjs';

test('retained continuation rebinds exact worker controls and keeps configured lookalikes at their original paths', () => {
  const agent = join(tmpdir(), 'fixture-agent');
  const retained = join(agent, 'runtime-generations-wave0');
  const domain = join('src', 'runtime', 'domain', 'subagents');
  const worker = generation => join(retained, generation, 'node_modules', 'pi-better-server', domain);
  const old = worker('live-11-abcdef'), receiving = worker('live-12-ghijkl');
  const prompt = join('node_modules', 'pi-better-harness', 'extensions', 'codex-model-prompt', 'index.ts');
  const receivingPrompt = join(retained, 'live-12-ghijkl', prompt);
  const provider = path => extensionArgs(resolveExtensions({ model: 'test/model', config: { providerExtensions: { test: path } } }), spec => spec).args;
  for (const name of ['child-steer.ts', 'child-ownership.ts', 'child-codemode.ts']) {
    const external = join(agent, 'custom', domain, name);
    const saved = [...provider(external), '--extension', join(old, name), '--extension', join(agent, 'npm', prompt)];
    const rebound = rebindRetainedContinuationExtensions(saved, agent, receiving, receivingPrompt);
    const expected = [...provider(external), '--extension', join(receiving, name), '--extension', receivingPrompt];
    assert.deepEqual(rebound, expected);
    assert.doesNotThrow(() => assertContinuationExtensions('prior', { baseExtensionArgs: rebound }, expected, []));
    const changed = [...provider(join(receiving, name)), ...expected.slice(provider(external).length)];
    assert.throws(() => assertContinuationExtensions('prior', { baseExtensionArgs: rebound }, changed, []), ContinuationError);
    const foreign = join(retained, 'live-11-abcdef', 'node_modules', 'another-server', domain, name);
    assert.deepEqual(rebindRetainedContinuationExtensions(['--extension', foreign], agent, receiving, false), ['--extension', foreign]);
  }
  const oldPrompt = join(retained, 'live-11-abcdef', prompt);
  assert.deepEqual(rebindRetainedContinuationExtensions(['--extension', oldPrompt], agent, receiving, receivingPrompt), ['--extension', receivingPrompt]);
  const externalPrompt = join(agent, 'custom', prompt);
  assert.deepEqual(rebindRetainedContinuationExtensions(['--extension', externalPrompt], agent, receiving, receivingPrompt), ['--extension', externalPrompt]);
});

test('removing a provider or its network access narrows continuation while implementation replacement still refuses', () => {
  const root = mkdtempSync(join(tmpdir(), 'continuation-permissions-'));
  try {
    const a = join(root, 'trusted-a.ts'), b = join(root, 'trusted-b.ts');
    writeFileSync(a, 'export default function() {}'); writeFileSync(b, 'export default function() {}');
    const baseArgs = ['--no-extensions', '--extension', '/runtime/provider.ts'];
    const plan = ({ network = true, enabled = true, implementation = a } = {}) => planTaskTools({
      requested: ['read', 'web_fetch'], builtins: ['read'], network,
      settings: { applyPatch: false, trusted: [] },
      registered: [], toolExtensions: enabled ? { web_fetch: implementation } : {}, resolvePath: spec => spec,
    });
    const initial = plan();
    assert.equal(initial.trusted.length, 1);
    const recipe = { baseExtensionArgs: baseArgs, trustedExtensions: initial.trusted,
      extensionArgs: [...baseArgs, '--extension', a] };
    const original = structuredClone(recipe);
    for (const options of [{network: false}, {enabled: false}]) {
      const narrowed = plan(options);
      assert.equal(narrowed.trusted.length, 0);
      assert.equal(narrowed.refused[0].name, 'web_fetch');
      assert.doesNotThrow(() => assertContinuationExtensions('prior', recipe, baseArgs, narrowed.trusted));
    }
    assert.doesNotThrow(() => assertContinuationExtensions('prior', recipe, baseArgs, plan().trusted),
      're-granting the original implementation remains valid');
    assert.throws(() => assertContinuationExtensions('prior', recipe, baseArgs, plan({implementation: b}).trusted), ContinuationError,
      're-granting a different implementation must not erase the original identity');
    assert.throws(() => assertContinuationExtensions('prior', recipe, ['--extension', '/runtime/other.ts'], []), ContinuationError,
      'permission revocation does not excuse changing the base runtime');
    assert.deepEqual(recipe, original, 'narrowed permission admission cannot rewrite implementation provenance');
  } finally { rmSync(root, {recursive: true, force: true}); }
});
