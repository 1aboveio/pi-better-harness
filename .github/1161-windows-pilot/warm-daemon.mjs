import assert from 'node:assert/strict';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export const daemonIdleMs = 12000;

export async function warmDaemon(agent, transport, build, launch, until, deadline) {
  const client = join(agent, 'npm/node_modules/pi-better-harness/node_modules/pi-better-background-tasks/runtime-client');
  const { inspectDaemonOwner, ownerIdentityVerified } = await import(pathToFileURL(join(client, 'src/daemon-owner.mjs')).href);
  const { socketPathFor } = await import(pathToFileURL(join(client, 'src/runtime/socket.mjs')).href);
  const { runtimeStatus } = await import(pathToFileURL(join(client, 'src/runtime/client.mjs')).href);
  const pipe = socketPathFor(transport);
  assert.match(pipe, /^\\\\\.\\pipe\\pi-better-/);
  const owners = () => [inspectDaemonOwner(transport), inspectDaemonOwner(transport, 'guardian-owner')];
  const status = async (timeoutMs = 2000) => {
    assert.ok(!launch.error && !launch.exit, JSON.stringify(launch));
    const records = owners();
    assert.ok(records.every(row => row.status !== 'ambiguous'), JSON.stringify(records));
    if (!records.every(row => row.status === 'live')) return false;
    const [serverOwner, guardian] = records.map(row => row.owner);
    assert.ok(records.every(row => ownerIdentityVerified(row.owner)));
    assert.equal(guardian.pid, launch.pid);
    let live;
    try { live = await runtimeStatus(pipe, realpathSync(agent), { build }, timeoutMs); }
    catch (error) {
      if (['ENOENT', 'ECONNREFUSED'].includes(error.code)) return false;
      throw error;
    }
    assert.deepEqual(live.build, build);
    assert.equal(live.serverDir, realpathSync(transport));
    assert.equal(live.instanceId, serverOwner.token);
    assert.equal(live.lifecycle.daemonIdleMs, daemonIdleMs);
    assert.deepEqual(owners(), records, 'Owner changed during authenticated status');
    return { at: Date.now(), pipe, build: live.build, instanceId: live.instanceId, server: serverOwner, guardian };
  };
  const ready = await until('verified staged daemon transport', () => {
    const remaining = deadline - performance.now();
    assert.ok(remaining > 0, 'Verified staged daemon transport exceeded 10000 ms');
    return status(Math.min(2000, remaining));
  }, 10000);
  assert.ok(performance.now() < deadline, 'Verified staged daemon transport exceeded 10000 ms');
  return {
    ready,
    async verify() {
      const current = await status();
      assert.ok(current, 'Previously authenticated warm daemon is unavailable');
      assert.deepEqual(current.server, ready.server);
      assert.deepEqual(current.guardian, ready.guardian);
      return current;
    },
    async cleanStop() {
      // Windows signals terminate Node. Let the packaged idle lifecycle write its clean-stop evidence.
      await until('clean daemon and guardian exit', () => {
        if (!launch.exit) return false;
        assert.deepEqual(launch.exit, { code: 0, signal: null });
        return owners().every(row => row.status === 'missing');
      }, 45000);
      const json = name => JSON.parse(readFileSync(join(transport, name), 'utf8'));
      const checkpoint = json('clean-stop.json');
      const intent = json('idle-stop-intent.json');
      assert.deepEqual(intent, { token: ready.server.token, pid: ready.server.pid });
      assert.equal(checkpoint.pid, ready.server.pid);
      assert.equal(checkpoint.token, ready.server.token);
      assert.equal(checkpoint.reason, 'clean-stop');
      assert.ok(!existsSync(join(transport, 'guardian-restarts.json')), 'Guardian recorded unexpected recovery');
      assert.ok(!ownerIdentityVerified(ready.server) && !ownerIdentityVerified(ready.guardian));
      await assert.rejects(runtimeStatus(pipe, realpathSync(agent), { build }), { code: 'ENOENT' });
      return { intent, checkpoint, pipeAbsent: true };
    },
  };
}

export function labelWarmProcesses(idle, foregroundPid, ready) {
  const roles = new Map([[foregroundPid, 'pi'], [ready.server.pid, 'server'], [ready.guardian.pid, 'guardian']]);
  assert.equal(roles.size, 3);
  for (const owner of [ready.server, ready.guardian]) {
    assert.equal(idle.processes.find(row => row.pid === owner.pid)?.creationFileTime100ns, owner.start,
      `Native sample does not match authenticated ${roles.get(owner.pid)} identity`);
  }
  return { ...idle, processes: idle.processes.map(row => ({ ...row, role: roles.get(row.pid) ?? 'other-job-descendant' })) };
}
