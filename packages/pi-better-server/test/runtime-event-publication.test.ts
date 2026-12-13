import test from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { WorkClient } from '../src/runtime/work-client.mjs';
const { measureEventPublication } = await import(new URL('../scripts/event-publication/measure.mjs', import.meta.url).href);

for (const history of process.platform === 'darwin' ? [0, 4416] : [0]) test(
  `external committed changes reach exact real socket subscribers within the healthy publication budget (${history} archives)`,
  { timeout: 30000 }, async t => {
  const root = realpathSync(mkdtempSync('/tmp/p751-events-')), agent = join(root, 'agent'), transport = join(root, 's');
  const taskId = 'sa_event_publication', run = join(root, 'pi-better-subagents/runs', taskId), metaPath = join(run, 'meta.json');
  mkdirSync(agent); mkdirSync(run, { recursive: true });
  const durable = join(agent, 'subagents'), archives = join(durable, 'attempts');
  if (history) mkdirSync(archives, { recursive: true });
  for (let i = 0; i < history; i++) {
    const id = `sa_history_${i}`;
    writeFileSync(join(archives, `${id}.json`), JSON.stringify({ version: 1, meta: {
      id, cwd: root, status: 'completed', startedAt: i, endedAt: i + 1, sessionId: id, callback: false,
      recipe: { version: 1, sessionId: id, cwd: root, sessionDir: join(durable, 'sessions') } } }));
  }
  writeFileSync(metaPath, JSON.stringify({ id: taskId, cwd: root, status: 'completed', startedAt: Date.now(), endedAt: Date.now(),
    sessionId: 'worker', callbackOrigin: { cwd: root, sessionId: 'parent' }, name: 'original' }));
  const daemon = fork(new URL('./support/work-daemon.ts', import.meta.url), [], { execArgv: ['--import', 'tsx'],
    env: { ...process.env, TMPDIR: root, PI_CODING_AGENT_DIR: agent, PI_SUBAGENT_DURABLE_DIR: durable, PI_SERVER_DIR: transport }, stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  try {
    const [ready] = await once(daemon, 'message');
    if (history) {
      const control = new WorkClient(ready.ready, agent);
      try {
        const scope = { cwd: root, active: false, limit: 1 };
        let snapshot = await control.get(scope);
        while (snapshot.status === 'rebuilding') {
          await new Promise(resolve => setTimeout(resolve, 50));
          snapshot = await control.get(scope);
        }
        assert.equal(snapshot.status, 'ready');
        assert.equal(snapshot.totalMatching, history + 1);
      } finally { control.close(); }
    }
    const commits = history ? 5 : 3;
    for (const subscribers of history ? [10] : [1, 5, 10]) {
      const report = await measureEventPublication({ socketPath: ready.ready, agentDir: agent, scope: { cwd: root, sessionId: 'parent', limit: 10 },
        metaPath, taskId, subscribers, commits });
      const maxima = report.observations.map(({ recipients }: { recipients: { latencyMs: number }[] }) =>
        Math.max(...recipients.map(r => r.latencyMs)).toFixed(3));
      t.diagnostic(`${report.ms.samples} observations, per-commit maxima (ms) ${maxima.join(', ')}`);
      assert.equal(report.ms.samples, subscribers * commits);
      assert.ok(report.ms.p50 >= 0);
      assert.ok(report.ms.max <= 1000, JSON.stringify(report));
      console.log(JSON.stringify({ eventPublication: report }));
    }
  } finally {
    if (daemon.exitCode === null && daemon.signalCode === null) {
      const exited = once(daemon, 'exit'); daemon.send('stop');
      const timer = setTimeout(() => daemon.kill('SIGKILL'), 5000);
      await exited; clearTimeout(timer);
    }
    rmSync(root, { recursive: true, force: true });
  }
});
