import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

export const driverSha256 = '224701e7e9b307a20c236397529dd5f8c6795f253df28afa0820966ed586be86';

export function adaptDriver(retained, samplerUrl, verifyClientUrl, daemonUrl) {
  assert.equal(createHash('sha256').update(retained).digest('hex'), driverSha256);
  const installStart = retained.indexOf('function installPackages(input, expectedArtifact, logName) {');
  const installEnd = retained.indexOf('\nasync function measure() {', installStart);
  const cleanupStart = retained.indexOf('      const daemonLog = join(transport, "daemon.log");');
  const cleanupEnd = retained.indexOf('      rmSync(transport, { recursive: true });', cleanupStart);
  assert.ok(installStart >= 0 && installEnd > installStart && cleanupStart >= 0 && cleanupEnd > cleanupStart);
  const changes = [
    ['import assert from "node:assert/strict";', `import assert from "node:assert/strict";
import { windowsAccounting } from ${JSON.stringify(samplerUrl)};
import { verifyClient } from ${JSON.stringify(verifyClientUrl)};
import { stopIdleMs, warmDaemon } from ${JSON.stringify(daemonUrl)};
let accounting, sampleJob, warm;`],
    ['const fake = fileURLToPath(new URL("../../packages/pi-better-server/test/fixtures/agent/extensions/fake.ts", import.meta.url));',
      'const fake = join(prepared, "pi", "fake.ts");'],
    ['const env = { PATH:', `const env = { SystemRoot: process.env.SystemRoot, WINDIR: process.env.SystemRoot, ComSpec: process.env.ComSpec,
  USERPROFILE: home, LOCALAPPDATA: join(home, "AppData", "Local"), APPDATA: join(home, "AppData", "Roaming"),
  PI_SERVER_RUNTIME_ROOT: process.env.PI_SERVER_RUNTIME_ROOT, PI_SERVER_NODE_VERSION: "24.14.1", PATH:`],
    ['for (const path of [root, home, temp, samples, ...(reopenFrom ? [] : [agent, project])]) mkdirSync(path, { mode: 0o700 });',
      `assert.ok(mode === "daemon" && daemonManifest && scenario === "idle" && count === 1 && windowMs === 3000 && !reopenFrom && !nextGeneration && !directObservation);
assert.deepEqual(readdirSync(root), ["agent"], "Expected fresh trial state with only a preinstalled agent");
assert.deepEqual(readdirSync(agent).sort(), ["npm", "tarballs"], "Unexpected initial agent state");
for (const path of [home, temp, samples, project]) mkdirSync(path, { mode: 0o700 });`],
    ['if (process.platform === "win32") return null;', 'assert.notEqual(process.platform, "win32", "Windows must use native snapshots");'],
    ['function capture() {\n  const at = Date.now();',
      'function capture() {\n  if (process.platform === "win32") return accounting.capture(sampleJob, process.pid, hosts.map(host => host.child.pid));\n  const at = Date.now();'],
    ['const child = spawn(node, args, { cwd: transport, env, stdio: ["ignore", fd, fd] });',
      `const child = spawn(node, args, { cwd: transport, windowsHide: true,
      env: { ...env, PI_SERVER_RUNTIME_IDLE_MS: String(stopIdleMs), PI_SERVER_DAEMON_IDLE_MS: String(stopIdleMs) },
      stdio: ["ignore", fd, fd] });
    report.daemonLaunch.pid = child.pid;`],
    ['    child.on("exit", (code, signal) => { report.daemonLaunch.exit = { code, signal }; });',
      `    child.on("exit", (code, signal) => {
      report.daemonLaunch.exit = { code, signal };
      report.daemonLaunch.exitedAt = Date.now();
    });`],
    ['        proof.exitMs = performance.now() - began;',
      '        proof.exitMs = performance.now() - began;\n        proof.exitedAt = Date.now();'],
    ['  const child = spawn(process.execPath, args, { cwd: project, env: foregroundEnv, stdio: ["pipe", "pipe", "pipe"] });',
      `  report.piLaunchAt = Date.now();
  const child = spawn(process.execPath, args, { cwd: project, env: foregroundEnv, stdio: ["pipe", "pipe", "pipe"] });`],
    [`    launchStagedDaemon(npm);
    save();
    await until("verified staged daemon transport", () => {
      assert.ok(!report.daemonLaunch.error && !report.daemonLaunch.exit, JSON.stringify(report.daemonLaunch));
      return verifiedDaemon();
    }, 10000);`,
      `    const deadline = performance.now() + 10000;
    launchStagedDaemon(npm);
    save();
    warm = await warmDaemon(agent, transport, report.daemonLaunch.build, report.daemonLaunch, until, deadline);
    report.warmReady = warm.ready;
    report.startupLease = warm.startupLease;
    save();
    await warm.holdStartupLease();
    save();`],
    [`    const daemon = inspectDaemonOwner(transport);
    assert.equal(daemon.status, "live", JSON.stringify(daemon));
    assert.ok(ownerIdentityVerified(daemon.owner));
    assert.ok(!hosts.some(host => host.child.pid === daemon.owner.pid));
    report.daemonOwners = [daemon, inspectDaemonOwner(transport, "guardian-owner")].flatMap(entry => entry.owner ? [entry.owner] : []);`,
      `    report.warmAttached = await warm.releaseStartupLease();
    report.daemonOwners = [report.warmAttached.server, report.warmAttached.guardian];`],
    ['  if (directObservation) {\n    stage = "direct-observation";',
      '  report.warmAfterTool = await warm.verify();\n  assert.equal(report.warmAfterTool.startupLeaseConnections, 0);\n  if (directObservation) {\n    stage = "direct-observation";'],
    ['  stage = "cleanup";\n  save();', `  stage = "cleanup";
  try { warm?.closeStartupLease(); }
  catch (error) { report.cleanupFailures.push(String(error.stack ?? error)); }
  save();`],
    [retained.slice(cleanupStart, cleanupEnd), `      assert.ok(warm, "Warm daemon readiness failed; the Job Object owns fallback cleanup");
      report.warmStopObservation = { idleEndedAt: report.windows.idle?.end?.at ?? null,
        foregroundExitedAt: hosts[0]?.proof.exitedAt ?? null };
      report.warmStop = await warm.cleanStop(report.warmStopObservation, save);
`],
    [retained.slice(installStart, installEnd), `function installPackages(input, expectedArtifact, logName) {
  assert.equal(input, prepared);
  assert.equal(expectedArtifact, artifact);
  assert.equal(logName, "install.log");
  const log = join(root, logName);
  copyFileSync(expectedArtifact.clientInstallLog, log);
  const binding = verifyClient(prepared, agent, expectedArtifact);
  assert.equal(binding, process.env.PI_WINDOWS_PILOT_BINDING, "Driver binding must come from the verified agent install");
  accounting = windowsAccounting(binding);
  sampleJob = accounting.open(process.env.PI_WINDOWS_PILOT_JOB);
  return { command: "verify-preinstalled-client", cwd: join(agent, "npm"), log };
}
`],
  ];
  let source = retained;
  for (const [before, after] of changes) {
    assert.equal(source.split(before).length, 2, `Drift in retained driver at ${before}`);
    source = source.replace(before, () => after);
  }
  return source;
}
