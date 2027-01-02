import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { installedPrefillArgs, pinnedInstalledEngineIdentity } from './kv-engine.mjs';

const driverSha = '5dddf33fa10f0e16e32a2e925e50a8a13071fce39ea68290cd30e0f7c73b3162';
const { release, executableSha256, modelRevision, modelSha256, context, flashAttention, batch, microbatch } =
  pinnedInstalledEngineIdentity('linux', 'x64', 32_768);
const prefillArgs = installedPrefillArgs({ batch, microbatch });
const generation = { tool_choice: 'none', grammar: 'root ::= [A-Za-z0-9]' };
const promptRepeats = 416;
const sha = data => createHash('sha256').update(data).digest('hex');

export function cacheUsage(event) {
  const { cache_n: cached, prompt_n: evaluated, prompt_ms: ms } = event.timings ?? {};
  const { prompt_tokens: total, completion_tokens: output, total_tokens: all, prompt_tokens_details: details } = event.usage;
  assert.ok([cached, evaluated, total, output, all].every(Number.isSafeInteger), 'Missing b7550 token counters');
  assert.ok(cached >= 0 && evaluated > 0 && cached + evaluated === total && output === 1 && total + output === all,
    'Inconsistent b7550 token counters');
  assert.ok(Number.isFinite(ms) && ms >= 0, 'Missing b7550 prefill time');
  if (details !== undefined) assert.equal(details.cached_tokens, cached, 'Inconsistent prompt cache detail');
  event.usage.prompt_tokens_details = { ...details, cached_tokens: cached };
}

export function cpuSnapshot(stat, pid, rssKiB, psCpuTime) {
  assert.ok(stat.startsWith(`${pid} (`) && stat.lastIndexOf(') ') > 0, 'Unexpected /proc PID');
  const fields = stat.slice(stat.lastIndexOf(') ') + 2).trim().split(/\s+/);
  const [userTicks, systemTicks, startTicks] = [11, 12, 19].map(i => {
    assert.match(fields[i] ?? '', /^\d+$/, 'Missing /proc stat counter');
    return Number(fields[i]);
  });
  const ticks = userTicks + systemTicks;
  assert.ok([userTicks, systemTicks, startTicks, ticks, rssKiB].every(Number.isSafeInteger) && startTicks > 0 && rssKiB > 0);
  const seconds = Math.floor(ticks / 100);
  return {
    cpuTime: `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}.${String(ticks % 100).padStart(2, '0')}`,
    rssKiB, psCpuTime, proc: { pid, userTicks, systemTicks, startTicks, clockTicks: 100 },
  };
}

export function verifyCpuPair(before, after) {
  for (const kind of ['daemon', 'engine']) {
    const a = before[kind].proc, b = after[kind].proc;
    assert.ok(a.pid === b.pid && a.startTicks === b.startTicks &&
      a.userTicks <= b.userTicks && a.systemTicks <= b.systemTicks, `Invalid ${kind} Linux CPU interval`);
  }
}

export function adaptDriver(source) {
  assert.equal(sha(source), driverSha, 'Expected the frozen A ordinary driver');
  const edits = [
    ["'270cba1bd5109f42d03350f60406024560464db173c0e387d91f0426d3bd256d', 'Expected the verified stories260K.gguf'",
      `${JSON.stringify(modelSha256)}, 'Expected the verified installed-kv-v1.gguf'`],
    ["'--ctx-size', String(context), '--override-kv', `llama.context_length=int:${context}`", "'--ctx-size', String(context)"],
    ["'--no-webui',\n    control === 'no-cache' ? '--no-cache-prompt' : '--cache-prompt'",
      `...${JSON.stringify(prefillArgs)}, '--ctx-checkpoints', '0', '--no-webui'`],
    ["const context = 32768, modelId = 'hosted-fixture'", `const generation = ${JSON.stringify(generation)};
const context = ${context}, modelId = 'hosted-fixture'`],
    ['inference: { modelSha256: modelSha, executableSha256: sha(readFileSync(engine)) },',
      'inference: { modelSha256: modelSha, executableSha256: sha(readFileSync(engine)), generation },'],
    ["'no generated text reached the client');",
      "'no generated text reached the client');\n      assert.match(text(assistant.content), /^[A-Za-z0-9]$/, 'Linux fixture must generate one visible ASCII character');"],
    ['  report.inference.args = engineArgs;',
      "  report.inference.args = engineArgs;\n  report.inference.cachePrompt = control !== 'no-cache';"],
    ['messages: input, tools, timings_per_token: true',
      "messages: input, tools, timings_per_token: true, ...generation, cache_prompt: control !== 'no-cache'"],
    ['fixtureText.repeat(goalWorkload ? 410 : 500)', `fixtureText.repeat(${promptRepeats})`],
    ['        for (const line of lines) {', '        for (const [index, line] of lines.entries()) {'],
    ['          if (event.usage) {', `          if (event.usage) {
            assert.ok(!row.usage, 'Duplicate engine usage');
            globalThis.nativeHostedLinux.cacheUsage(event);
            lines[index] = 'data: ' + JSON.stringify(event);`],
    ['        res.write(chunk);', "        if (lines.length) res.write(lines.join('\\n') + '\\n');"],
    ['    return [kind, { cpuTime, rssKiB: Number(rssKiB) }];',
      '    return [kind, globalThis.nativeHostedLinux.cpuSnapshot(\n      readFileSync(`/proc/${entry.child.pid}/stat`, \'utf8\'), entry.child.pid, Number(rssKiB), cpuTime)];'],
    ['      observation.after = resources();',
      '      observation.after = resources();\n      globalThis.nativeHostedLinux.verifyCpuPair(observation.before, observation.after);'],
    ['  source: sourceProvenance(workspace),',
      '  linuxFixture: globalThis.nativeHostedLinux.identity,\n  source: sourceProvenance(workspace),'],
    ['tooling: { driverSha256: sha(readFileSync(new URL(import.meta.url))),',
      'tooling: { driverSha256: sha(readFileSync(new URL(import.meta.url))),\n    linuxFixture: globalThis.nativeHostedLinux.identity,'],
  ];
  for (const [from, to] of edits) {
    const index = source.indexOf(from);
    assert.ok(index >= 0 && source.indexOf(from, index + from.length) === -1, `Missing or duplicate fixture anchor: ${from}`);
    source = source.replace(from, () => to);
  }
  return source;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [driver, engine, model, scale, control] = process.argv.slice(2);
  assert.ok(driver, 'Expected driver path');
  let source = adaptDriver(readFileSync(driver, 'utf8'));
  const identity = { protocol: 'hosted-input/linux-native-kv-v1', release, executableSha256, modelRevision, modelSha256,
    context, flashAttention, batch, microbatch,
    adapterSha256: sha(readFileSync(new URL(import.meta.url))), driverSha256: driverSha,
    transformedSha256: sha(source), clockTicks: 100, promptRepeats };
  if (engine === '--check') {
    execFileSync(process.execPath, ['--check', '--input-type=module'], { input: source });
    console.log(JSON.stringify(identity));
  } else {
    assert.ok(process.platform === 'linux' && process.arch === 'x64' && model && scale === '1' &&
      [undefined, 'no-cache'].includes(control) && process.argv.length === (control ? 7 : 6));
    assert.equal(sha(readFileSync(engine)), executableSha256, 'Expected pinned Linux b7550 executable');
    assert.equal(execFileSync('getconf', ['CLK_TCK'], { encoding: 'utf8' }).trim(), '100', 'Unexpected Linux clock tick rate');
    globalThis.nativeHostedLinux = { identity, cacheUsage, cpuSnapshot, verifyCpuPair };
    if (process.env.PI_NATIVE_HOSTED_TRACE_DIR) {
      const { traceDriver } = await import('./native-hosted-trace.mjs');
      source = traceDriver(source, process.env.PI_NATIVE_HOSTED_TRACE_DIR);
    }
    const url = pathToFileURL(resolve(driver)).href;
    process.argv = [process.execPath, driver, engine, model, scale, ...(control ? [control] : [])];
    registerHooks({
      load(moduleUrl, context, nextLoad) {
        return moduleUrl === url ? { format: 'module', source, shortCircuit: true } : nextLoad(moduleUrl, context);
      },
    });
    await import(url);
  }
}
