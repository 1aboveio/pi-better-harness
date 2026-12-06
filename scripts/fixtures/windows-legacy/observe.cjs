const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const [mode, codex, codexHome] = process.argv.slice(2);
assert.ok(['ordinary', 'codex', 'candidate'].includes(mode));
const groups = execFileSync('whoami.exe', ['/groups'], { encoding: 'utf8' });
assert.doesNotMatch(groups, /S-1-5-32-544\b/);
const caller = execFileSync('whoami.exe', { encoding: 'utf8' }).trim();
const workspace = process.cwd();
const outside = path.join(path.dirname(workspace), 'outside', 'marker.txt');
const input = randomBytes(256 * 1024);
const payload = [path.join(__dirname, 'workload.cjs'), outside, mode];
let exe = process.execPath;
let args = payload;
if (mode === 'codex') {
    exe = codex;
    args = ['-c', 'windows.sandbox="elevated"', '-c', 'features.prefer_mxc=false',
        'sandbox', '--permission-profile', ':workspace', '--', process.execPath, ...payload];
} else if (mode === 'candidate') {
    // Use the scoped-code settings of the archived Harness account runner.
    const logon = execFileSync('whoami.exe', ['/logonid'], { encoding: 'utf8' }).match(/S-1-[0-9-]+/)[0];
    const config = path.join(workspace, 'token.json');
    fs.writeFileSync(config, JSON.stringify({ restrictingSids: ['S-1-5-21-19-23-29-31', logon, 'S-1-5-12'],
        disableSids: [], defaultDaclSids: [logon], defaultDacl: true, writeRestricted: true, cwd: workspace }));
    args = [path.join(__dirname, 'launch.mjs'), config, '--', ...[process.execPath, ...payload].map(arg => '"' + arg + '"')];
}
const run = spawnSync(exe, args, { input, timeout: 75000, maxBuffer: 1024 * 1024,
    env: { ...process.env, CODEX_HOME: codexHome } });
const stderr = run.stderr?.toString() || '';
const files = JSON.parse(stderr.match(/^FILES (\{[^\r\n]*\})/m)?.[1] || 'null');
const bytesMatch = run.stdout?.equals(input) ?? false;
console.log(JSON.stringify({ mode, caller, node: process.version, files, bytesMatch,
    nestedEOF: stderr.includes('nested-eof'), exit: run.status, error: run.error?.code }));
if (!files) console.error(stderr.slice(-3000));
assert.equal(run.status, 37);
assert.equal(bytesMatch, true);
assert.ok(stderr.includes('nested-eof'));
assert.equal(files.workspaceWrite, true);
assert.equal(files.outsideRead, true);
assert.equal(fs.readFileSync(mode + '.txt', 'utf8'), mode);
if (mode === 'ordinary') {
    assert.equal(files.outsideWrite, true);
    assert.equal(fs.readFileSync(outside, 'utf8'), mode);
} else {
    if (mode === 'codex') assert.match(files.account, /^CodexSandbox/i);
    assert.ok(['EPERM', 'EACCES'].includes(files.outsideWrite));
    assert.equal(fs.readFileSync(outside, 'utf8'), 'outside-control');
}
