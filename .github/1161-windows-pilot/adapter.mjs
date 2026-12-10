import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

export const driverSha256 = '224701e7e9b307a20c236397529dd5f8c6795f253df28afa0820966ed586be86';

export function adaptDriver(retained, samplerUrl, verifyClientUrl) {
  assert.equal(createHash('sha256').update(retained).digest('hex'), driverSha256);
  const installStart = retained.indexOf('function installPackages(input, expectedArtifact, logName) {');
  const installEnd = retained.indexOf('\nasync function measure() {', installStart);
  assert.ok(installStart >= 0 && installEnd > installStart);
  const changes = [
    ['import assert from "node:assert/strict";', `import assert from "node:assert/strict";
import { windowsAccounting } from ${JSON.stringify(samplerUrl)};
import { verifyClient } from ${JSON.stringify(verifyClientUrl)};
let accounting, sampleJob;`],
    ['const fake = fileURLToPath(new URL("../../packages/pi-better-server/test/fixtures/agent/extensions/fake.ts", import.meta.url));',
      'const fake = join(prepared, "pi", "fake.ts");'],
    ['const env = { PATH:', `const env = { SystemRoot: process.env.SystemRoot, WINDIR: process.env.SystemRoot, ComSpec: process.env.ComSpec,
  USERPROFILE: home, LOCALAPPDATA: join(home, "AppData", "Local"), APPDATA: join(home, "AppData", "Roaming"), PATH:`],
    ['for (const path of [root, home, temp, samples, ...(reopenFrom ? [] : [agent, project])]) mkdirSync(path, { mode: 0o700 });',
      `assert.ok(mode === "direct" && scenario === "idle" && count === 1 && !reopenFrom && !nextGeneration && !directObservation);
assert.deepEqual(readdirSync(root), ["agent"], "Expected fresh trial state with only a preinstalled agent");
assert.deepEqual(readdirSync(agent).sort(), ["npm", "tarballs"], "Unexpected initial agent state");
for (const path of [home, temp, samples, project]) mkdirSync(path, { mode: 0o700 });`],
    ['if (process.platform === "win32") return null;', 'assert.notEqual(process.platform, "win32", "Windows must use native snapshots");'],
    ['function capture() {\n  const at = Date.now();',
      'function capture() {\n  if (process.platform === "win32") return accounting.capture(sampleJob, process.pid, hosts.map(host => host.child.pid));\n  const at = Date.now();'],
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
