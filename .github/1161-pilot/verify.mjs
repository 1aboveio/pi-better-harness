import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, readdirSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const hash = (bytes, algorithm = 'sha256', encoding = 'hex') => createHash(algorithm).update(bytes).digest(encoding);
const read = file => readFileSync(file);
const json = file => JSON.parse(read(file));
const save = (file, data) => writeFileSync(file, JSON.stringify(data, null, 2) + '\n');
const here = fileURLToPath(new URL('.', import.meta.url));
const pins = () => json(join(here, 'pins.json'));
const piName = '@earendil-works/pi-coding-agent';
const privateLock = 'scripts/private-runtime/package-lock.json';
const expectedVersions = { 'pi-better-server': '0.16.0', 'pi-better-harness': '0.73.0' };

function inventory(root, relative = '') {
  return readdirSync(join(root, relative)).sort().flatMap(name => {
    const path = relative ? `${relative}/${name}` : name;
    const file = join(root, path);
    const stats = lstatSync(file);
    if (stats.isDirectory()) return inventory(root, path);
    assert.ok(stats.isFile(), `Unexpected packaged object ${path}`);
    const bytes = read(file);
    const nativeMagic = ['feedface', 'feedfacf', 'cefaedfe', 'cffaedfe', 'cafebabe', 'bebafeca', 'cafebabf', 'bfbafeca', '7f454c46'];
    assert.ok(!nativeMagic.includes(bytes.subarray(0, 4).toString('hex')) && bytes.subarray(0, 2).toString() !== 'MZ', `Unexpected native binary ${path}`);
    return [[path, Boolean(stats.mode & 0o111), hash(bytes)]];
  });
}

const [mode, first, second, third] = process.argv.slice(2);
if (mode === 'inventory') {
  console.log(hash(JSON.stringify(inventory(first))));
} else if (mode === 'prepare') {
  const [side, prepared, unpacked] = [first, second, third];
  const expected = pins();
  const pin = expected[side];
  const lockPath = join(prepared, 'npm/package-lock.json');
  assert.equal(hash(read(lockPath)), pin.clientLock);
  const clientLock = json(lockPath);
  assert.equal(hash(read(join(prepared, 'pi/package-lock.json'))), expected.piLock);
  const packages = {};
  const packageAudit = {};
  for (const [name, version] of Object.entries(expectedVersions)) {
    const tarPath = join(prepared, `tarballs/${name}-${version}.tgz`);
    const tar = read(tarPath);
    const archiveSha256 = hash(tar);
    const integrity = `sha512-${hash(tar, 'sha512', 'base64')}`;
    assert.equal(archiveSha256, pin.archives[name], `${side} ${name} archive SHA-256 mismatch`);
    const row = clientLock.packages[`node_modules/${name}`];
    assert.equal(row.version, version);
    assert.equal(row.resolved, `file:../tarballs/${name}-${version}.tgz`);
    assert.equal(integrity, row.integrity, `${side} ${name} archive differs from the retained lock`);
    const destination = join(unpacked, name);
    mkdirSync(destination, { recursive: true });
    execFileSync('tar', ['-xzf', tarPath, '-C', destination]);
    const root = join(destination, 'package');
    assert.equal(hash(JSON.stringify(inventory(root))), pin.payloads[name], `${side} ${name} payload differs from the retained pack`);
    const manifest = json(join(root, 'package.json'));
    assert.equal(manifest.name, name);
    assert.equal(manifest.version, version);
    packageAudit[name] = { payloadSha256: pin.payloads[name], archiveSha256, integrity };
    packages[name] = { version, integrity };
  }
  const server = join(unpacked, 'pi-better-server/package');
  assert.equal(hash(read(join(server, privateLock))), expected.privateLock);
  const embeddedServerIdentity = hash(read(join(server, 'src/version.ts')));
  assert.equal(embeddedServerIdentity, expected.embeddedServerIdentity);
  const linuxArchive = hash(Buffer.concat(['linux-x64.build.gz', 'source.gz'].map(file => read(join(server, 'runtime-artifacts', file)))));
  assert.equal(linuxArchive, pin.linuxArchive);
  const linuxPin = json(join(unpacked, 'pi-better-harness/package/node_modules/pi-better-background-tasks/runtime-client/artifacts/linux-x64.json'));
  assert.equal(linuxPin.sha256, linuxArchive);
  assert.equal(linuxPin.build.platform, 'linux-x64');
  assert.equal(linuxPin.build.piSdkVersion, '1.7.0');
  assert.equal(linuxPin.build.nodeVersion, '24.14.1');
  save(join(prepared, 'prepared.json'), { ready: true, source: pin.source, buildCheckout: pin.checkout, packages,
    pi: { version: '1.7.0', integrity: json(join(prepared, 'pi/package-lock.json')).packages[`node_modules/${piName}`].integrity },
    embeddedServerIdentity, provenance: { packageAudit, linuxPin, originalClientLockSha256: pin.clientLock,
      installedClientLockSha256: hash(read(lockPath)), privateLockSha256: expected.privateLock } });
} else if (mode === 'installed') {
  const prepared = first;
  const metadata = json(join(prepared, 'prepared.json'));
  const pi = join(prepared, 'pi/node_modules', piName);
  assert.equal(hash(read(join(pi, json(join(pi, 'package.json')).bin.pi))), pins().piCli);
  const piLock = json(join(prepared, 'pi/node_modules/.package-lock.json'));
  assert.equal(piLock.packages[`node_modules/${piName}`].integrity, metadata.pi.integrity);
  const npm = second ?? join(prepared, 'npm');
  const actual = json(join(npm, 'node_modules/.package-lock.json'));
  for (const [name, pkg] of Object.entries(metadata.packages)) {
    const installed = actual.packages[`node_modules/${name}`];
    assert.equal(installed.version, pkg.version);
    assert.equal(installed.integrity, pkg.integrity);
  }
  const pin = json(join(prepared, 'npm/package-lock.json')).packages['node_modules/@esbuild/linux-x64'];
  assert.equal(actual.packages['node_modules/@esbuild/linux-x64']?.integrity, pin.integrity, 'Missing pinned native esbuild dependency');
  assert.equal(hash(read(join(npm, 'node_modules/pi-better-server', privateLock))), pins().privateLock);
} else if (mode === 'report') {
  const [prepared, resultDir] = [first, second];
  const count = Number(third);
  const job = process.argv[6];
  const protocol = {
    'direct-idle': { mode: 'direct', scenario: 'idle', count: 1 },
    'warm-daemon-idle': { mode: 'daemon', scenario: 'idle', count: 1 },
    'ordered-historical': { mode: 'embedded', scenario: 'historical', count: 17 },
  }[job];
  assert.ok(protocol && count === protocol.count, 'Expected a supported pair');
  const historical = protocol.scenario === 'historical';
  const expected = json(join(prepared, 'prepared.json'));
  const report = json(join(resultDir, 'report.json'));
  for (const key of ['source', 'packages', 'pi']) assert.deepEqual(report[key], expected[key]);
  if (!historical) assert.equal(report.embeddedServerIdentity, expected.embeddedServerIdentity);
  assert.equal(report.machine.platform, 'linux');
  assert.equal(report.machine.arch, 'x64');
  assert.equal(report.machine.node, 'v24.22.3');
  assert.equal(report.mode, protocol.mode);
  assert.equal(report.scenario, protocol.scenario);
  assert.equal(report.count, count);
  assert.equal(report.windowMs, 3000);
  assert.equal(report.shutdownBatch, 2);
  assert.equal(report.stage, 'finished');
  assert.equal(report.verified, true);
  assert.ok(!report.firstFailure && !report.followupFailure);
  assert.deepEqual(report.cleanupFailures, []);
  assert.ok(!existsSync(report.transport));
  assert.equal(report.foregrounds.length, count);
  const foregroundPids = new Set(report.foregrounds.map(pi => pi.pid));
  assert.equal(foregroundPids.size, count);
  const { start, end } = report.windows.idle;
  assert.ok(end.at - start.at >= 3000);
  function verifyPoint(point) {
    const present = new Set(point.processes.map(row => row.pid));
    assert.equal(present.size, point.processes.length);
    for (const pid of foregroundPids) assert.ok(present.has(pid), `Missing foreground ${pid} at ${point.at}`);
    for (const row of point.processes) {
      assert.ok(row.rssKiB > 0 && /^\d+:\d+:\d+$/.test(row.cpuTime) && Number.isFinite(row.pssKiB) && Number.isFinite(row.privateKiB), 'Missing Linux process accounting');
    }
    return point.processes.map(row => row.pid).sort();
  }
  const pidSets = [start, end].map(verifyPoint);
  assert.deepEqual(...pidSets, 'Process population changed across the idle window');
  let daemon, history;
  if (protocol.mode === 'daemon') {
    const manifest = json(report.provision.daemonManifest);
    assert.equal(report.provision.nodeArchive, null);
    assert.equal(report.provision.daemonForegroundOrder, 'all Pi processes attach');
    assert.deepEqual(manifest.build, expected.provenance.linuxPin.build);
    assert.equal(report.provision.daemonManifest, manifest.manifestPath);
    assert.equal(report.daemonLaunch.command, manifest.node);
    assert.deepEqual(report.daemonLaunch.args, [manifest.entrypoint, '--agent', 'pi']);
    assert.deepEqual(report.daemonLaunch.build, manifest.build);
    assert.deepEqual(report.daemonLaunch.exit, { code: 0, signal: null });
    assert.equal(report.daemonOwners.length, 2);
    assert.equal(new Set(report.daemonOwners.map(owner => owner.pid)).size, 2);
    daemon = report.daemonOwners.map((owner, index) => {
      assert.ok(owner.token && /^\d+$/.test(owner.start) && !foregroundPids.has(owner.pid));
      const before = start.processes.find(row => row.pid === owner.pid);
      const after = end.processes.find(row => row.pid === owner.pid);
      assert.ok(before && after, `Missing daemon/guardian samples for ${owner.pid}`);
      const seconds = row => row.cpuTime.split(':').reduce((total, field) => total * 60 + Number(field), 0);
      const cpuSeconds = seconds(after) - seconds(before);
      assert.ok(cpuSeconds >= 0);
      return { role: index === 0 ? 'daemon' : 'guardian', owner, cpuSeconds, before, after };
    });
  } else {
    assert.ok(!report.daemonOwners?.length && !report.provision.daemonManifest);
  }
  if (historical) {
    const { batch, gate, batches } = report.startupControl;
    assert.equal(batch, 2);
    assert.equal(gate, 'get_state');
    assert.equal(batches.length, 9);
    for (const [index, row] of batches.entries()) {
      assert.equal(row.firstIndex, index * 2);
      assert.equal(row.count, Math.min(2, count - row.firstIndex));
      assert.ok(row.readyAt >= row.startedAt && row.startedAt >= (batches[index - 1]?.readyAt ?? 0));
    }
    assert.equal(report.history.terminal, 2558);
    assert.equal(report.history.runningTarget, 11);
    assert.deepEqual(report.history.atActiveWindow, { running: 11, terminal: 2558 });
    const active = report.windows.active;
    assert.ok(active.end.at - active.start.at >= 3000);
    verifyPoint(active.start);
    verifyPoint(active.end);
    assert.equal(report.tasks.length, 11);
    assert.equal(new Set(report.tasks.map(task => task.id)).size, 11);
    for (const task of report.tasks) {
      const terminal = JSON.parse(task.terminal);
      assert.equal(terminal.id, task.id);
      assert.equal(terminal.status, 'succeeded');
      assert.equal(terminal.terminalRevision, 1);
      assert.equal(read(task.marker).toString(), 'started\nfinished\n');
    }
    history = { batch, gate, batches, ...report.history.atActiveWindow, completions: report.tasks.length };
  }
  const sampleDir = join(resultDir, 'samples');
  const inWindow = row => row.at >= start.at && row.at <= end.at;
  const processes = report.foregrounds.map(pi => {
    assert.deepEqual(pi.exit, { code: 0, signal: null });
    assert.ok(pi.exitMs >= 0 && pi.exitMs < 5000 && pi.startupMs > 0 && pi.firstToolMs > 0);
    const rows = read(join(sampleDir, `${pi.pid}-0.jsonl`)).toString().trim().split('\n').map(JSON.parse);
    assert.ok(rows.every(row => row.pid === pi.pid && row.threadId === 0));
    assert.ok(rows.at(-1)?.final);
    const inside = rows.filter(inWindow);
    assert.ok(inside.length >= 2 && inside.some(row => Number.isFinite(row.lagP99Ms)), `Missing in-window event-loop samples for ${pi.pid}`);
    for (const [index, sample] of inside.entries()) {
      assert.ok(Number.isFinite(sample.rss) && sample.sqlite);
      const previous = inside[index - 1];
      for (const key of ['user', 'system']) {
        const counter = sample.cpu?.[key];
        assert.ok(Number.isSafeInteger(counter) && counter >= (previous?.cpu[key] ?? 0), `Invalid ${key} CPU sample for ${pi.pid}`);
      }
      if (previous) assert.ok(sample.at > previous.at, `Sample timestamps did not advance for ${pi.pid}`);
    }
    const first = inside[0], last = inside.at(-1);
    const elapsedMs = last.at - first.at;
    const deltaMicros = { user: last.cpu.user - first.cpu.user, system: last.cpu.system - first.cpu.system };
    return { pid: pi.pid, inWindowMainSamples: inside.length, startAtMs: first.at, endAtMs: last.at, elapsedMs, deltaMicros,
      cpuMsPerSecond: (deltaMicros.user + deltaMicros.system) / elapsedMs };
  });
  const excludedSampledPids = new Set();
  for (const name of readdirSync(sampleDir)) {
    const pid = Number(name.split('-')[0]);
    if (foregroundPids.has(pid)) continue;
    const rows = read(join(sampleDir, name)).toString().trim().split('\n').map(JSON.parse);
    if (rows.some(inWindow)) excludedSampledPids.add(pid);
  }
  const piProcessCpuInWindow = {
    method: 'Sum per-foreground CPU rates over each Pi process\'s own first-to-last in-window main-thread probe interval. Each counter covers all threads in that Pi process.',
    excludedBoundaryPids: pidSets[0].filter(pid => !foregroundPids.has(pid)),
    excludedSampledPids: [...excludedSampledPids].sort((a, b) => a - b),
    sumCpuMsPerSecond: processes.reduce((sum, row) => sum + row.cpuMsPerSecond, 0),
    sumDeltaMicros: Object.fromEntries(['user', 'system'].map(key => [key, processes.reduce((sum, row) => sum + row.deltaMicros[key], 0)])),
    processes,
  };
  console.log(JSON.stringify({ verified: true, source: report.source, case: job, count, idleMs: end.at - start.at, pids: pidSets[0], piProcessCpuInWindow, daemon, history }));
} else if (mode === 'cleanup') {
  const [resultDir, sessionFile] = [first, second];
  const session = Number(read(sessionFile));
  assert.ok(Number.isSafeInteger(session) && session > 1);
  const ownUid = process.getuid();
  const tracked = new Set();
  for (const name of existsSync(join(resultDir, 'samples')) ? readdirSync(join(resultDir, 'samples')) : []) tracked.add(Number(name.split('-')[0]));
  if (existsSync(join(resultDir, 'report.json'))) {
    const report = json(join(resultDir, 'report.json'));
    for (const row of [...report.foregrounds, ...(report.daemonOwners ?? []), ...Object.values(report.windows).flatMap(w => [...(w.start?.processes ?? []), ...(w.end?.processes ?? [])])]) tracked.add(row.pid);
    assert.ok(!existsSync(report.transport), 'Fixture transport remains');
  }
  const leaks = [];
  const probe = readFn => {
    try { return readFn(); }
    catch (error) { if (!['ENOENT', 'ESRCH', 'EACCES', 'EPERM'].includes(error.code)) throw error; }
  };
  for (const dir of readdirSync('/proc').filter(name => /^\d+$/.test(name))) {
    const pid = Number(dir);
    if (pid === process.pid) continue;
    const path = `/proc/${dir}`;
    if (probe(() => lstatSync(path).uid) !== ownUid) continue;
    const fields = probe(() => read(join(path, 'stat')).toString().split(') ').at(-1).split(' '));
    if (!fields) continue;
    const cwd = probe(() => readlinkSync(join(path, 'cwd')));
    const home = probe(() => read(join(path, 'environ')).toString().split('\0').some(value => value === `HOME=${resultDir}/home` || value === `PI_CODING_AGENT_DIR=${resultDir}/agent`));
    if (Number(fields[3]) === session || tracked.has(pid) || cwd?.startsWith(`${resultDir}/`) || home) leaks.push({ pid, session: Number(fields[3]), state: fields[0] });
  }
  console.log(JSON.stringify({ session, tracked: [...tracked], leaks }));
  assert.deepEqual(leaks, [], 'Fixture process remains');
} else {
  throw new Error(`Unknown verification mode ${basename(mode ?? '')}`);
}
