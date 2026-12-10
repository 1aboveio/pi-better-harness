import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

const [npmCli, cacheRoot] = process.argv.slice(2);
const cacache = createRequire(npmCli)('cacache');
const here = fileURLToPath(new URL('.', import.meta.url));
const pins = JSON.parse(readFileSync(join(here, 'pins.json')));
const entries = new Map();
const compatible = (restriction, value) => !restriction || restriction.includes(value);
for (const [side, hash] of [['pi', pins.piLock], ['baseline', pins.baseline.clientLock], ['candidate', pins.candidate.clientLock]]) {
  const bytes = readFileSync(join(here, side, 'package-lock.json'));
  assert.equal(createHash('sha256').update(bytes).digest('hex'), hash, `${side} lock hash`);
  for (const [path, row] of Object.entries(JSON.parse(bytes).packages)) {
    if (!path || row.inBundle) continue;
    if (side !== 'pi' && /^file:\.\.\/tarballs\/pi-better-(?:server-0\.16\.0|harness-0\.73\.0)\.tgz$/.test(row.resolved)) continue;
    assert.match(row.resolved, /^https:\/\/registry\.npmjs\.org\/(?:@[\w.-]+\/)?[\w.-]+\/-\/[\w.+-]+\.tgz$/);
    assert.match(row.integrity, /^sha512-[A-Za-z0-9+/]{86}==$/);
    if (!compatible(row.os, 'win32') || !compatible(row.cpu, 'x64') || row.libc) {
      assert.equal(row.optional, true, `Incompatible required dependency ${path}`);
      continue;
    }
    assert.ok(!entries.has(row.resolved) || entries.get(row.resolved) === row.integrity, `Conflicting lock integrity for ${row.resolved}`);
    entries.set(row.resolved, row.integrity);
  }
}

mkdirSync(cacheRoot);
const contentCache = join(cacheRoot, '_cacache');
const started = performance.now();
const deadline = AbortSignal.timeout(180000);
const pending = [...entries];
console.log(JSON.stringify({ phase: 'seed-start', packages: pending.length, platform: 'win32-x64' }));
let next = 0;
let completed = 0;
await Promise.all(Array.from({ length: 8 }, async () => {
  while (next < pending.length) {
    const [url, integrity] = pending[next++];
    const began = performance.now();
    for (let attempt = 1; ; attempt++) {
      const signal = AbortSignal.any([deadline, AbortSignal.timeout(30000)]);
      try {
        const response = await fetch(url, { signal, redirect: 'error' });
        if (!response.ok) {
          await response.body?.cancel();
          throw new Error(`HTTP ${response.status}`);
        }
        await pipeline(Readable.fromWeb(response.body), cacache.put.stream(contentCache, url, { integrity }), { signal });
        break;
      } catch (error) {
        console.error(JSON.stringify({ phase: 'seed-fetch-failed', url, attempt, code: error.code ?? error.cause?.code ?? error.name, message: error.message, elapsedMs: Math.round(performance.now() - began) }));
        if (attempt === 2 || deadline.aborted || error.code === 'EINTEGRITY') throw error;
      }
    }
    completed++;
    console.log(JSON.stringify({ phase: 'seed-verified', url, completed, elapsedMs: Math.round(performance.now() - began) }));
  }
}));
console.log(JSON.stringify({ phase: 'seed-complete', packages: completed, elapsedMs: Math.round(performance.now() - started) }));
