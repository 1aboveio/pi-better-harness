import assert from 'node:assert/strict';
import { execFileSync, fork } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { userInfo } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { adaptDriver, driverSha256 } from './adapter.mjs';
import { idleAccounting, windowsAccounting } from './native.mjs';
import { offlineInstall } from './npm-offline.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const [side, username, profile] = process.argv.slice(2);
assert.match(side, /^(baseline|candidate)$/);
assert.match(username, /^Pi1161[BC][a-f0-9]{8}$/);
assert.equal(`${process.platform}-${process.arch}`, 'win32-x64');
assert.equal(process.version, 'v24.22.3');
assert.equal(userInfo().username.toLowerCase(), username.toLowerCase());
assert.ok(profile && existsSync(profile));
const systemRoot = process.env.SystemRoot;
const system = join(systemRoot, 'System32');
const whoami = execFileSync(join(system, 'whoami.exe'), ['/groups', '/fo', 'csv'], { encoding: 'utf8', timeout: 10000 });
assert.doesNotMatch(whoami, /S-1-5-32-544/, 'Benchmark account belongs to Administrators');
const exchange = join(here, 'evidence');
const root = join(profile, 'p');
const result = join(root, 'run');
const prepared = join(root, 'kit');
const cache = join(root, 'cache');
const temp = join(root, 'tmp');
mkdirSync(root);
for (const path of [prepared, cache, temp]) mkdirSync(path);
cpSync(join(here, 'seed-content-v2'), join(cache, '_cacache/content-v2'), { recursive: true });
const read = path => readFileSync(path);
const json = path => JSON.parse(read(path));
const hash = (bytes, name = 'sha256', output = 'hex') => createHash(name).update(bytes).digest(output);
const save = (path, value) => writeFileSync(join(exchange, path), JSON.stringify(value, null, 2) + '\n');
const pins = json(join(here, 'pins.json'));
const pin = pins[side];
const npmCli = join(here, 'npm-tool/package/bin/npm-cli.js');
const env = { SystemRoot: systemRoot, WINDIR: systemRoot, ComSpec: join(system, 'cmd.exe'),
  PATH: `${dirname(process.execPath)};${system}`, HOME: profile, USERPROFILE: profile,
  APPDATA: join(profile, 'AppData', 'Roaming'), LOCALAPPDATA: join(profile, 'AppData', 'Local'),
  TMPDIR: temp, TMP: temp, TEMP: temp, LC_ALL: 'C', npm_config_cache: cache, npm_config_offline: 'true',
  npm_config_userconfig: join(root, 'npmrc'), npm_config_globalconfig: join(root, 'global-npmrc') };
assert.equal(execFileSync(process.execPath, [npmCli, '--version'], { env, cwd: root, timeout: 180000, windowsHide: true, encoding: 'utf8' }).trim(), '11.19.1');
mkdirSync(join(prepared, 'npm'));
cpSync(join(here, 'pi'), join(prepared, 'pi'), { recursive: true });
cpSync(join(here, side, 'tarballs'), join(prepared, 'tarballs'), { recursive: true });
for (const name of ['package.json', 'package-lock.json']) copyFileSync(join(here, side, name), join(prepared, 'npm', name));
assert.equal(hash(read(join(prepared, 'pi/package-lock.json'))), pins.piLock);
assert.equal(hash(read(join(prepared, 'npm/package-lock.json'))), pin.clientLock);
const lock = json(join(prepared, 'npm/package-lock.json'));
const packages = {};
for (const [key, name, version] of [['harness', 'pi-better-harness', '0.73.0'], ['server', 'pi-better-server', '0.16.0']]) {
  const tar = read(join(prepared, 'tarballs', `${name}-${version}.tgz`));
  assert.equal(hash(tar), pin[key]);
  const integrity = `sha512-${hash(tar, 'sha512', 'base64')}`;
  assert.equal(lock.packages[`node_modules/${name}`].integrity, integrity);
  packages[name] = { version, integrity };
}
const ci = ['ci', '--ignore-scripts', '--no-audit', '--no-fund'];
for (const [stage, dir, extra] of [['pi-install', 'pi', []], ['client-install', 'npm', ['--legacy-peer-deps']]]) {
  console.log(`${side} ${stage} offline`);
  offlineInstall(npmCli, [...ci, ...extra], { cwd: join(prepared, dir), env, timeout: 180000,
    log: join(exchange, `${stage}.log`), timings: join(root, `${stage}-timing`), stage });
}
const piName = '@earendil-works/pi-coding-agent';
const piRoot = join(prepared, 'pi/node_modules', piName);
const piMetadata = json(join(piRoot, 'package.json'));
assert.equal(piMetadata.version, '1.7.0');
assert.equal(hash(read(join(piRoot, piMetadata.bin.pi))), pins.piCli);
const pi = { version: '1.7.0', integrity: json(join(prepared, 'pi/package-lock.json')).packages[`node_modules/${piName}`].integrity };
assert.equal(json(join(prepared, 'pi/node_modules/.package-lock.json')).packages[`node_modules/${piName}`].integrity, pi.integrity);
function verifyWindowsInstall(npmDir) {
  const installed = json(join(npmDir, 'node_modules/.package-lock.json'));
  for (const [name, pkg] of Object.entries(packages)) {
    assert.equal(installed.packages[`node_modules/${name}`].version, pkg.version);
    assert.equal(installed.packages[`node_modules/${name}`].integrity, pkg.integrity);
  }
  for (const name of ['@esbuild/win32-x64', '@koromix/koffi-win32-x64']) {
    const key = `node_modules/${name}`;
    assert.equal(installed.packages[key]?.integrity, lock.packages[key].integrity, `Missing pinned native dependency ${name}`);
  }
  assert.equal(hash(read(join(npmDir, 'node_modules/pi-better-server/scripts/private-runtime/package-lock.json'))), pins.privateLock);
}
verifyWindowsInstall(join(prepared, 'npm'));
const metadata = { ready: true, source: pin.source, buildCheckout: pin.checkout, packages, pi };
writeFileSync(join(prepared, 'prepared.json'), JSON.stringify(metadata));
save('prepared.json', metadata);
copyFileSync(join(here, 'fixture/packages/pi-better-server/test/fixtures/agent/extensions/fake.ts'), join(prepared, 'pi/fake.ts'));
const binding = createRequire(import.meta.url).resolve(join(prepared, 'npm/node_modules/@koromix/koffi-win32-x64'));
console.log(`${side} installs verified, opening the native sampler`);
const driverRoot = join(root, 'fixture');
cpSync(join(here, 'fixture'), driverRoot, { recursive: true });
const retained = join(driverRoot, 'scripts/performance/measure-installed-runtime.mjs');
const driver = join(dirname(retained), 'measure-windows-pilot.mjs');
const adjusted = adaptDriver(read(retained).toString(), new URL('./native.mjs', import.meta.url).href, new URL('./npm-offline.mjs', import.meta.url).href);
writeFileSync(driver, adjusted);
const api = windowsAccounting(binding);
const jobName = String.raw`Local\pi1161-${randomUUID()}`;
const job = api.create(jobName);
const args = [driver, prepared, result, 'direct', '1', '3000'];
save('command.json', { ordinaryAccountVerified: true, hostNode: process.execPath, driverSha256, adaptedSha256: hash(adjusted), args,
  toolchain: { hostNode: process.version, npm: '11.19.1' }, cpu: 'GetProcessTimes 100ns user+kernel', memory: 'GetProcessMemoryInfo working set and PrivateUsage (private commit)' });
let child, closed, timer;
let assigned = false;
try {
  child = fork(join(here, 'blocked-driver.mjs'), args, { cwd: driverRoot, execArgv: [], windowsHide: true,
    env: { ...env, PI_BASELINE_SCENARIO: 'idle', PI_BASELINE_SHUTDOWN_BATCH: '2', PI_WINDOWS_PILOT_JOB: jobName,
      PI_WINDOWS_PILOT_NPM: npmCli, PI_WINDOWS_PILOT_BINDING: binding }, stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
  closed = once(child, 'close');
  assert.ok(child.pid, 'Driver did not start');
  api.assign(job, child.pid);
  assigned = true;
  child.send('assigned');
  timer = setTimeout(() => api.terminate(job), 150000);
  const [code, signal] = await closed;
  clearTimeout(timer);
  save('driver-exit.json', { code, signal });
  const survivors = api.ids(job);
  const cleanup = api.totals(job);
  save('cleanup.json', { survivors, job: cleanup });
  assert.deepEqual(survivors, [], 'Fixture left live processes after driver exit');
  assert.equal(cleanup.activeProcesses, 0, 'Fixture job still has active processes');
  assert.deepEqual({ code, signal }, { code: 0, signal: null });
  const report = json(join(result, 'report.json'));
  assert.equal(report.source, pin.source);
  assert.equal(report.machine.platform, 'win32');
  assert.equal(report.machine.arch, 'x64');
  assert.equal(report.machine.node, 'v24.22.3');
  assert.deepEqual(report.pi, pi);
  assert.deepEqual(report.packages, packages);
  assert.equal(report.mode, 'direct');
  assert.equal(report.scenario, 'idle');
  assert.equal(report.count, 1);
  assert.equal(report.windowMs, 3000);
  assert.equal(report.shutdownBatch, 2);
  assert.equal(report.stage, 'finished');
  assert.equal(report.verified, true);
  assert.deepEqual(report.cleanupFailures, []);
  assert.ok(!report.firstFailure && !report.daemonOwners?.length && !existsSync(report.transport), 'Direct produced a transport or failed');
  assert.equal(report.foregrounds.length, 1);
  const [foreground] = report.foregrounds;
  assert.deepEqual(foreground.exit, { code: 0, signal: null });
  assert.ok(foreground.exitMs >= 0 && foreground.exitMs < 5000 && foreground.firstToolMs > 0 && foreground.startupMs > 0);
  assert.ok(foreground.doctor.some(row => /execution\.process\.background-tasks.*backend=direct/.test(row)));
  assert.ok(foreground.doctor.some(row => /execution\.process \(process-mode\).*backend=direct/.test(row)));
  const [start, end] = [report.windows.idle.start, report.windows.idle.end];
  assert.equal(start.driver.pid, child.pid);
  assert.equal(end.driver.pid, child.pid);
  const samples = readdirSync(join(result, 'samples'));
  const primary = read(join(result, 'samples', `${foreground.pid}-0.jsonl`)).toString().trim().split('\n').map(JSON.parse);
  assert.ok(primary.some(row => row.final));
  assert.ok(primary.filter(row => row.at >= start.at && row.at <= end.at && row.node === 'v24.22.3' && Number.isFinite(row.lagP99Ms)).length >= 2);
  for (const name of samples) {
    assert.match(name, /^\d+-\d+\.jsonl$/);
    const pid = Number(name.split('-')[0]);
    const observations = read(join(result, 'samples', name)).toString().trim().split('\n').map(JSON.parse);
    if (observations.some(row => row.at >= start.at && row.at <= end.at)) assert.ok(start.processes.some(row => row.pid === pid), 'In-window sampler PID missing from fixture job');
  }
  verifyWindowsInstall(join(result, 'agent/npm'));
  save('verification.json', { verified: true, source: pin.source, mode: report.mode, machine: report.machine, pi, startupMs: foreground.startupMs,
    firstToolMs: foreground.firstToolMs, exitMs: foreground.exitMs, idle: idleAccounting(start, end, foreground.pid) });
} finally {
  clearTimeout(timer);
  try {
    if (assigned && api.ids(job).length) {
      api.terminate(job);
      for (let attempt = 0; attempt < 20 && api.ids(job).length; attempt++) await delay(100);
      const remaining = api.ids(job);
      save('forced-cleanup.json', { remaining });
      assert.deepEqual(remaining, [], 'Fixture leaks survived job termination');
    } else if (!assigned && child?.pid) child.kill();
    if (closed) await closed;
  } finally {
    api.close(job);
    for (const name of ['report.json', 'install.log', 'pi-0.jsonl', 'pi-0.stderr', 'samples']) {
      const source = resolve(result, name);
      if (existsSync(source)) cpSync(source, join(exchange, name), { recursive: true });
    }
  }
}
