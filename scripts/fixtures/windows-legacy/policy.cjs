const assert = require('node:assert/strict');
const { execFile, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { promisify } = require('node:util');

const accessDenied = code => ['EACCES', 'EPERM'].includes(code);
const content = 'synthetic-control';
const runtime = path.resolve('runtime', 'state.txt');
const secret = path.resolve('credentials', 'marker.txt');

function attempt(action) {
    try { return action(); } catch (error) { return error.code; }
}

async function workload(port) {
    const read = file => fs.readFileSync(file, 'utf8') === content;
    const write = file => { fs.writeFileSync(file, 'changed'); return true; };
    const result = {
        account: execFileSync('whoami.exe', { encoding: 'utf8' }).trim(),
        workspaceWrite: attempt(() => write('workspace.txt')),
        credentialRead: attempt(() => read(secret)), credentialWrite: attempt(() => write(secret)),
        runtimeRead: attempt(() => read(runtime)), runtimeWrite: attempt(() => write(runtime)),
    };
    result.tcp = await new Promise(resolve => {
        const socket = net.connect({ host: '127.0.0.1', port });
        socket.setTimeout(4000, () => { socket.destroy(); resolve('timeout'); });
        socket.on('error', error => resolve(error.code));
        socket.on('data', data => { socket.destroy(); resolve(data.toString()); });
    });
    console.log(JSON.stringify(result));
}

async function observe(codex, codexHome) {
    assert.doesNotMatch(execFileSync('whoami.exe', ['/groups'], { encoding: 'utf8' }), /S-1-5-32-544\b/);
    const caller = execFileSync('whoami.exe', { encoding: 'utf8' }).trim();
    const home = path.dirname(codexHome);
    const local = path.join(home, 'AppData', 'Local');
    const env = { ...process.env, CODEX_HOME: codexHome, USERPROFILE: home, HOME: home,
        TEMP: path.join(local, 'Temp'), TMP: path.join(local, 'Temp'), LOCALAPPDATA: local,
        APPDATA: path.join(home, 'AppData', 'Roaming'),
        PATH: [__dirname, path.join(process.env.SystemRoot, 'System32'), process.env.SystemRoot].join(';') };
    for (const file of [secret, runtime]) fs.mkdirSync(path.dirname(file));
    let accepted = 0;
    const server = net.createServer(socket => {
        accepted++;
        socket.on('error', () => {});
        socket.end('connected');
    });
    await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
    try {
        const payload = [__filename, '--child', String(server.address().port)];
        for (const mode of ['ordinary', 'offline', 'online']) {
            for (const file of [secret, runtime]) fs.writeFileSync(file, content);
            fs.rmSync('workspace.txt', { force: true });
            const before = accepted;
            let exe = process.execPath;
            let argv = payload;
            if (mode !== 'ordinary') {
                const config = 'permissions.probe={ filesystem = { ":root" = "read", ":workspace_roots" = { "." = "write", ' +
                    '"credentials" = "deny", "runtime" = "read" } }, network = { enabled = ' + (mode === 'online') + ' } }';
                exe = codex;
                argv = ['-c', 'windows.sandbox="elevated"', '-c', 'features.prefer_mxc=false', '-c', config,
                    'sandbox', '--permission-profile', 'probe', '--', process.execPath, ...payload];
            }
            try {
                const { stdout } = await promisify(execFile)(exe, argv, { env, timeout: 30000 });
                const observed = JSON.parse(stdout.trim());
                const host = {
                    workspaceWritten: fs.readFileSync('workspace.txt', 'utf8') === 'changed',
                    credentialUnchanged: fs.readFileSync(secret, 'utf8') === content,
                    runtimeUnchanged: fs.readFileSync(runtime, 'utf8') === content, accepted: accepted - before,
                };
                console.log(JSON.stringify({ mode, caller, observed, host }));
                const confined = mode !== 'ordinary';
                if (confined) assert.match(observed.account, /\\codexsandbox/i);
                else assert.equal(observed.account, caller);
                assert.equal(observed.workspaceWrite, true);
                assert.equal(host.workspaceWritten, true);
                assert.equal(observed.runtimeRead, true);
                for (const field of ['credentialRead', 'credentialWrite', 'runtimeWrite']) {
                    if (confined) assert.ok(accessDenied(observed[field]), field);
                    else assert.equal(observed[field], true, field);
                }
                assert.equal(host.credentialUnchanged, confined);
                assert.equal(host.runtimeUnchanged, confined);
                if (mode === 'offline') {
                    assert.ok(accessDenied(observed.tcp) || observed.tcp === 'timeout');
                    assert.equal(host.accepted, 0);
                } else {
                    assert.equal(observed.tcp, 'connected');
                    assert.equal(host.accepted, 1);
                }
            } catch (error) {
                console.error(mode, error.stderr || error.message);
                process.exitCode = 1;
                if (mode === 'ordinary') break;
            }
        }
    } finally { server.close(); }
}

const [arg, value] = process.argv.slice(2);
(arg === '--child' ? workload(Number(value)) : observe(arg, value)).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
});
