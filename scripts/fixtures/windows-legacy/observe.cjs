const assert = require('node:assert/strict');
const { execFileSync, spawn, spawnSync } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const [mode, codex, codexHome] = process.argv.slice(2);
assert.ok(['ordinary', 'codex', 'candidate'].includes(mode));
const groups = execFileSync('whoami.exe', ['/groups'], { encoding: 'utf8' });
assert.doesNotMatch(groups, /S-1-5-32-544\b/);
const caller = execFileSync('whoami.exe', { encoding: 'utf8' }).trim();
const env = { ...process.env };
if (mode === 'codex') {
    const home = path.dirname(codexHome);
    Object.assign(env, { CODEX_HOME: codexHome, USERPROFILE: home, HOME: home,
        TEMP: path.join(home, 'AppData', 'Local', 'Temp'), TMP: path.join(home, 'AppData', 'Local', 'Temp'),
        APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
        PATH: [path.dirname(process.execPath), path.join(env.SystemRoot, 'System32'), env.SystemRoot].join(';') });
}
const workspace = process.cwd();
const outside = path.join(__dirname, '..', 'outside', 'marker.txt');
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
    env });
const stderr = run.stderr?.toString() || '';
const files = JSON.parse(stderr.match(/^FILES (\{[^\r\n]*\})/m)?.[1] || 'null');
const bytesMatch = run.stdout?.equals(input) ?? false;
console.log(JSON.stringify({ mode, caller, node: process.version, files, bytesMatch,
    nestedEOF: stderr.includes('nested-eof'), exit: run.status, error: run.error?.code }));
if (!files || !bytesMatch) console.error(stderr.slice(-3000));
async function checkOwnerDeath() {
    const ready = path.join(workspace, mode + '-tree.json');
    const treeArgs = args.map(arg => arg.replace('workload.cjs', 'tree.cjs'));
    const owner = spawn(exe, treeArgs, { env, stdio: ['ignore', 'ignore', 'pipe'] });
    owner.stderr.resume();
    const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
    try {
        const deadline = Date.now() + 25000;
        while (!fs.existsSync(ready + '.ready') && owner.exitCode === null && Date.now() < deadline) await sleep(100);
        if (!fs.existsSync(ready + '.ready')) throw new Error('No live process tree observed');
        const pids = JSON.parse(fs.readFileSync(ready, 'utf8'));
        const live = () => {
            const list = execFileSync('tasklist.exe', ['/fo', 'csv', '/nh'], { encoding: 'utf8' });
            return pids.map(pid => list.includes(',"' + pid + '",'));
        };
        const before = live();
        assert.deepEqual(before, [true, true]);
        assert.ok(owner.kill());
        await sleep(1500);
        const after = live();
        console.log(JSON.stringify({ mode, ownerDeath: { before, after } }));
        assert.deepEqual(after, [false, false]);
    } finally { if (owner.exitCode === null) owner.kill(); }
}
async function verify() {
    if (files && mode !== 'ordinary') await checkOwnerDeath();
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
}
verify().catch(error => { console.error(error.message); process.exitCode = 1; });
