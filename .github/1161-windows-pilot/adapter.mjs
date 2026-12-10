import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

export const driverSha256 = '224701e7e9b307a20c236397529dd5f8c6795f253df28afa0820966ed586be86';

export function adaptDriver(retained, samplerUrl) {
  assert.equal(createHash('sha256').update(retained).digest('hex'), driverSha256);
  const changes = [
    ['import assert from "node:assert/strict";', `import assert from "node:assert/strict";
import { windowsAccounting } from ${JSON.stringify(samplerUrl)};
const accounting = windowsAccounting(process.env.PI_WINDOWS_PILOT_BINDING);
const sampleJob = accounting.open(process.env.PI_WINDOWS_PILOT_JOB);`],
    ['const fake = fileURLToPath(new URL("../../packages/pi-better-server/test/fixtures/agent/extensions/fake.ts", import.meta.url));',
      'const fake = join(prepared, "pi", "fake.ts");'],
    ['const env = { PATH:', `const env = { SystemRoot: process.env.SystemRoot, WINDIR: process.env.SystemRoot, ComSpec: process.env.ComSpec,
  USERPROFILE: home, LOCALAPPDATA: join(home, "AppData", "Local"), APPDATA: join(home, "AppData", "Roaming"), PATH:`],
    ['if (process.platform === "win32") return null;', 'assert.notEqual(process.platform, "win32", "Windows must use native snapshots");'],
    ['function capture() {\n  const at = Date.now();',
      'function capture() {\n  if (process.platform === "win32") return accounting.capture(sampleJob, process.pid, hosts.map(host => host.child.pid));\n  const at = Date.now();'],
    ['execFileSync("npm", args, { cwd: npm, env:', 'execFileSync(process.execPath, [process.env.PI_WINDOWS_PILOT_NPM, ...args], { cwd: npm, env:'],
    ['return { command: "npm", args, cwd: npm, log };', 'return { command: process.execPath, args: [process.env.PI_WINDOWS_PILOT_NPM, ...args], cwd: npm, log };'],
  ];
  let source = retained;
  for (const [before, after] of changes) {
    assert.equal(source.split(before).length, 2, `Drift in retained driver at ${before}`);
    source = source.replace(before, () => after);
  }
  return source;
}
