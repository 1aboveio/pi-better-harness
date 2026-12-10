import { spawnSync } from 'node:child_process';
import { appendFileSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

export function offlineInstall(npmCli, args, { cwd, env, timeout, log, timings, stage }) {
  mkdirSync(timings);
  const began = performance.now();
  const record = row => appendFileSync(log, JSON.stringify({ stage, ...row }) + '\n');
  record({ event: 'start', at: new Date().toISOString(), timeout, offline: true });
  const offlineArgs = args.includes('--offline') ? args : [...args, '--offline'];
  const result = spawnSync(process.execPath, [npmCli, ...offlineArgs, '--timing', '--logs-max=1', `--logs-dir=${timings}`], {
    cwd, env, timeout, windowsHide: true, encoding: 'utf8', maxBuffer: 512 * 1024,
  });
  record({ event: 'exit', elapsedMs: Math.round(performance.now() - began), status: result.status, signal: result.signal,
    error: result.error && { code: result.error.code, message: result.error.message },
    stdoutTail: result.stdout?.slice(-8192), stderrTail: result.stderr?.slice(-8192) });
  try {
    const files = readdirSync(timings);
    const timingFile = files.find(name => name.endsWith('-timing.json'));
    if (timingFile) {
      const { timers } = JSON.parse(readFileSync(join(timings, timingFile), 'utf8'));
      const phases = Object.entries(timers ?? {}).filter(([name, ms]) => /^(npm|command:ci|idealTree|reify)(?::[A-Za-z]+)?$/.test(name) && Number.isFinite(ms));
      record({ event: 'npm-timing', phases: Object.fromEntries(phases) });
    } else if (result.status !== 0) {
      const debugFile = files.find(name => name.endsWith('-debug-0.log'));
      if (debugFile) {
        const completed = readFileSync(join(timings, debugFile), 'utf8').match(/^\d+ timing [\w:-]+ Completed in \d+ms\r?$/gm) ?? [];
        record({ event: 'npm-partial-timing', completed: completed.slice(-20) });
      }
    }
  } catch (error) { record({ event: 'npm-timing-unavailable', code: error.code ?? error.name }); }
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${stage} offline npm ci failed (exit ${result.status}, signal ${result.signal})`);
}
