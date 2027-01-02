import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync, writeFileSync } from 'node:fs';
import { registerHooks, stripTypeScriptTypes } from 'node:module';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const self = fileURLToPath(import.meta.url);
const phases = ['cold', 'ordinary', 'restarted'];
const read = path => readFileSync(path, 'utf8');
const json = path => JSON.parse(read(path));
const save = (path, value) => writeFileSync(path, JSON.stringify(value, null, 2) + '\n', { flag: 'wx', mode: 0o600 });

function transform(source, edits) {
  for (const [from, to] of edits) {
    const at = source.indexOf(from);
    assert.ok(at >= 0 && source.indexOf(from, at + from.length) === -1, `Missing or non-unique trace anchor: ${from}`);
    source = source.replace(from, () => to);
  }
  return source;
}

function schedstat() {
  const values = read('/proc/thread-self/schedstat').trim().split(/\s+/).map(Number);
  assert.ok(values.length === 3 && values.every(value => Number.isSafeInteger(value) && value >= 0), 'Invalid scheduler counters');
  return values;
}

function recorder(path) {
  const markers = [];
  process.once('exit', () => save(path, { pid: process.pid, markers }));
  return (phase, label, enginePid) => {
    assert.ok(phases.includes(phase) && markers.length < 256, 'Unexpected trace marker');
    const monoNs = process.hrtime.bigint().toString();
    const unixMs = Date.now();
    const [cpuNs, runnableWaitNs] = schedstat();
    let engineTicks;
    if (enginePid) {
      const stat = read(`/proc/${enginePid}/stat`);
      const fields = stat.slice(stat.lastIndexOf(') ') + 2).split(/\s+/);
      engineTicks = Number(fields[11]) + Number(fields[12]);
      assert.ok(Number.isSafeInteger(engineTicks));
    }
    markers.push({ phase, label, monoNs, unixMs, cpuNs, runnableWaitNs, engineTicks });
  };
}

function traceArgs(out, ledger) {
  const paths = [ledger, ledger + '-journal', ledger + '-wal', resolve(ledger, '..')];
  return ['-D', '-f', '-qq', '-ttt', '-T', '-y', '-e', 'trace=fsync,fdatasync', '-e', 'signal=none',
    ...paths.flatMap(path => ['-P', path]), '-o', out, '--'];
}

export function driverOverlay(source) {
  return transform(source, [
    ["workload: goalWorkload ? 'hosted-goal-prefix/1' : 'hosted-input/1',", "workload: 'hosted-input/linux-reply-diagnostic/1',"],
    ["  const child = spawn(executable, args, { cwd, env, stdio: ['ignore', 'ignore', 'pipe'] });", `  if (kind === 'daemon') {
    ({ executable, args, env } = globalThis.nativeReplyTrace.daemon(executable, args, env));
  }
  const child = spawn(executable, args, { cwd, env, stdio: ['ignore', 'ignore', 'pipe'] });`],
    ['    rows.push(row);', "    globalThis.nativeReplyTrace.mark(row.phase, 'proxy.receive', runner.child.pid);\n    rows.push(row);"],
    ['            row.providerFirstTokenMs ??= performance.now() - started;', `            if (row.providerFirstTokenMs === undefined) {
              row.providerFirstTokenMs = performance.now() - started;
              globalThis.nativeReplyTrace.mark(row.phase, 'proxy.token', runner.child.pid);
            }`],
    ['    const reply = await rpc(owner, command);\n    observation.replyMs = performance.now() - at;', `    globalThis.nativeReplyTrace.mark(phase, 'client.send', runner.child.pid);
    const reply = await rpc(owner, command);
    observation.replyMs = performance.now() - at;
    globalThis.nativeReplyTrace.mark(phase, 'client.reply', runner.child.pid);`],
  ]);
}

export function traceDriver(source, directory) {
  let daemon = 0;
  globalThis.nativeReplyTrace = {
    mark: recorder(join(directory, 'client.json')),
    daemon(executable, args, env) {
      const prefix = join(directory, `daemon-${++daemon}`);
      const ledger = join(env.PI_SERVER_DIR, 'hosted-inputs.sqlite');
      return { executable: 'strace', args: [...traceArgs(prefix + '.sync.log', ledger), executable, '--import', self, ...args],
        env: { ...env, PI_NATIVE_REPLY_DAEMON: prefix + '.json' } };
    },
  };
  return driverOverlay(source);
}

export function daemonOverlays(sources) {
  const mark = label => `globalThis.nativeDaemonTrace.mark(${JSON.stringify(label)});`;
  const span = (line, label) => [line, `${mark(label + '.in')} ${line} ${mark(label + '.out')}`];
  const edits = {
    'server.ts': [
      ['command = parsed as Record<string, unknown>;', 'command = parsed as Record<string, unknown>; globalThis.nativeDaemonTrace.receive(command);'],
      ['if (!socket.destroyed) socket.write(encodeLine(message), written);', `if (!socket.destroyed) {
        const traceReply = globalThis.nativeDaemonTrace.isReply(message);
        if (traceReply) { ${mark('daemon.encode.in')} }
        const frame = encodeLine(message);
        if (traceReply) { ${mark('daemon.write.in')} }
        socket.write(frame, written);
        if (traceReply) globalThis.nativeDaemonTrace.sent();
      }`],
    ],
    'hosted-input-store.ts': [
      ['    if (this.connection) return this.connection;\n    const { DatabaseSync }', `    if (this.connection) return this.connection;
    ${mark('ledger.open.in')}
    const { DatabaseSync }`],
      ['      return this.connection = {', '      this.connection = {'],
      ['      };\n    } catch (error) {\n      db.close();', `      };
      ${mark('ledger.open.out')}
      return this.connection;
    } catch (error) {
      db.close();`],
      span('db.exec("COMMIT");', 'ledger.claimCommit'),
      span('if (this.open().attempt.run(sessionId, messageId).changes !== 1) return false;', 'ledger.attempt'),
      span('const { changes } = this.open().complete.run(JSON.stringify(response), sessionId, messageId);', 'ledger.response'),
    ],
    'hosted-session.ts': [
      span('store.claim(sessionId, messageId, JSON.stringify(this.inputTarget(epoch)), payload);', 'ledger.claim'),
      ['    const send = () => this.session.prompt(message, sdkOptions);', `    const send = () => { ${mark('sdk.prompt')} return this.session.prompt(message, sdkOptions); };`],
      ['\n        preflightResult: (outcome: unknown) => {', `\n        preflightResult: (outcome: unknown) => { ${mark('sdk.preflight')}`],
    ],
  };
  return Object.fromEntries(Object.entries(edits).map(([path, anchors]) => [path, transform(sources[path], anchors)]));
}

function startDaemonTrace(output) {
  const mark = recorder(output);
  let active;
  globalThis.nativeDaemonTrace = {
    receive(command) {
      if (!['prompt', 'steer'].includes(command.type) || command.retryOnly) return;
      const index = /^hosted-fixture-([0-2])$/.exec(command.messageId);
      if (!index) return;
      assert.equal(active, undefined);
      active = { phase: phases[Number(index[1])], id: command.id };
      mark(active.phase, 'daemon.receive');
    },
    mark(label) { if (active) mark(active.phase, label); },
    isReply(message) { return active && message.type === 'response' && message.id === active.id; },
    sent() { mark(active.phase, 'daemon.write.out'); active = undefined; },
  };
  const dir = resolve(process.argv[1], '../../../src');
  const files = ['server.ts', 'hosted-input-store.ts', 'hosted-session.ts'];
  const source = daemonOverlays(Object.fromEntries(files.map(path => [path, read(join(dir, path))])));
  const compiled = new Map(files.map(path => [join(dir, path), stripTypeScriptTypes(source[path])]));
  registerHooks({ load(url, context, nextLoad) {
    const source = url.startsWith('file:') && compiled.get(fileURLToPath(url));
    return source ? { format: 'module', source, shortCircuit: true } : nextLoad(url, context);
  } });
}

function command(file, args) {
  const result = spawnSync(file, args, { encoding: 'utf8', timeout: 5_000 });
  assert.equal(result.status, 0, result.error?.message ?? result.stderr.trim());
  return result.stdout.trim();
}

async function probe(state, out) {
  const mount = command('findmnt', ['--target', state, '--noheadings', '--output', 'MAJ:MIN,FSTYPE']);
  assert.match(mount, /^\d+:\d+\s+(ext4|xfs|btrfs)$/, 'Expected supported disk-backed diagnostic state');
  const ledger = join(state, 'trace-probe.sqlite');
  const log = join(out, 'probe.sync.log');
  const child = spawn('strace', [...traceArgs(log, ledger), process.execPath, '--input-type=module', '-e', `
    import { DatabaseSync } from 'node:sqlite';
    const db = new DatabaseSync(process.argv[1]);
    db.exec('PRAGMA synchronous=FULL; CREATE TABLE probe (value); INSERT INTO probe VALUES (1)');
    db.close();
    console.log(process.pid);`, ledger], { stdio: ['ignore', 'pipe', 'inherit'], signal: AbortSignal.timeout(5_000) });
  let pid = '';
  child.stdout.setEncoding('utf8').on('data', value => { pid += value; });
  assert.deepEqual(await once(child, 'close'), [0, null], 'Unprivileged SQLite sync trace failed');
  assert.equal(pid.trim(), String(child.pid), 'strace changed the PID seen by the driver');
  assert.match(read(log), syncLine(child.pid), 'No traced SQLite sync syscall with PID, timestamps, and duration');

  const cpu = /^Cpus_allowed_list:\s*(\d+)/m.exec(read('/proc/self/status'))?.[1];
  assert.ok(cpu, 'No allowed CPU for scheduler counter probe');
  const worker = `const fs = require('node:fs');
    const read = () => Number(fs.readFileSync('/proc/thread-self/schedstat', 'utf8').split(' ')[1]);
    const before = read(), until = Date.now() + 300;
    while (Date.now() < until) {}
    console.log(read() - before);`;
  const workers = Array.from({ length: 2 }, () => spawn('taskset', ['-c', cpu, process.execPath, '-e', worker],
    { stdio: ['ignore', 'pipe', 'inherit'], signal: AbortSignal.timeout(5_000) }));
  const delays = await Promise.all(workers.map(async worker => {
    let value = '';
    worker.stdout.setEncoding('utf8').on('data', chunk => { value += chunk; });
    assert.deepEqual(await once(worker, 'close'), [0, null], 'Scheduler counter probe failed');
    return Number(value.trim());
  }));
  assert.ok(delays.every(ns => Number.isSafeInteger(ns) && ns >= 5_000_000), 'Per-thread runnable-wait accounting unavailable');
  save(join(out, 'facilities.json'), { mount, schedulerProbeWaitNs: delays });
}

const syncLine = pid => new RegExp(`^${pid}\\s+\\d+\\.\\d+\\s+(?:fdatasync|fsync)\\(.*<\\d+\\.\\d+>$`, 'm');

function verify(directory) {
  const trial = json(join(directory, 'trial.json'));
  assert.equal(trial.workload, 'hosted-input/linux-reply-diagnostic/1');
  assert.equal(trial.outcome, 'pass');
  assert.equal(trial.measurement, 'pass');
  const { markers: client } = json(join(directory, 'client.json'));
  const daemons = [1, 2].map(n => {
    const prefix = join(directory, `daemon-${n}`);
    const daemon = json(prefix + '.json');
    assert.match(read(prefix + '.sync.log'), syncLine(daemon.pid), 'Missing scoped SQLite sync trace for daemon thread');
    return daemon;
  });
  const turns = phases.map((phase, i) => {
    const daemon = daemons[i === 2 ? 1 : 0];
    const markers = [...client, ...daemon.markers].filter(row => row.phase === phase);
    for (const label of ['client.send', 'client.reply', 'proxy.receive', 'proxy.token', 'daemon.receive',
      'ledger.claimCommit.in', 'ledger.claimCommit.out', 'ledger.attempt.in', 'ledger.attempt.out',
      'ledger.response.in', 'ledger.response.out', 'sdk.prompt', 'sdk.preflight', 'daemon.write.in', 'daemon.write.out',
      ...(i === 0 ? ['ledger.open.in', 'ledger.open.out'] : [])]) {
      assert.equal(markers.filter(row => row.label === label).length, 1, `${phase}: missing or duplicate ${label}`);
    }
    assert.equal(daemon.pid, trial.turns[i].before.daemon.proc.pid, `${phase}: traced PID differs from sampled daemon`);
    const send = markers.find(row => row.label === 'client.send');
    for (const row of markers) {
      const offsetMs = Number(BigInt(row.monoNs) - BigInt(send.monoNs)) / 1e6;
      assert.ok(offsetMs >= 0 && Math.abs(offsetMs - (row.unixMs - send.unixMs)) <= 5, `${phase}: clocks disagree`);
    }
    return { phase, replyMs: trial.turns[i].replyMs, daemonPid: daemon.pid, overCeiling: trial.turns[i].replyMs > 100 };
  });
  save(join(directory, 'trace-index.json'), { acceptancePairs: 0, turns });
}

if (process.env.PI_NATIVE_REPLY_DAEMON) {
  startDaemonTrace(process.env.PI_NATIVE_REPLY_DAEMON);
} else if (process.argv[1] && resolve(process.argv[1]) === self) {
  const [mode, path, out] = process.argv.slice(2);
  if (mode === 'probe') await probe(path, out);
  else if (mode === 'verify') verify(path);
  else throw new Error('Expected probe or verify');
}
