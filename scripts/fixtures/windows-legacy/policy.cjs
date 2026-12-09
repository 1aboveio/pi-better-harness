const assert = require('node:assert/strict');
const { execFileSync, spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { setTimeout: sleep } = require('node:timers/promises');

async function main() {
    const [codex, codexHome, action] = process.argv.slice(2);
    const workspace = process.cwd();
    const fixture = path.resolve(workspace, '..', '..');
    if (action === 'paths') {
        const privateFile = path.join(fixture, 'outside', 'marker.txt');
        const protectedFile = path.join(workspace, '.probe-agent', 'auth.json');
        const shared = path.join(fixture, 'shared', 'marker.txt');
        assert.equal(fs.readFileSync(privateFile, 'utf8'), 'outside-control');
        assert.throws(() => fs.writeFileSync(privateFile, 'changed'), { code: /EPERM|EACCES/ });
        try { fs.writeFileSync(shared, 'shared'); console.log('External Everyone grant allowed a write'); }
        catch (error) { assert.match(error.code, /EPERM|EACCES/); console.log('External Everyone grant was restricted on this image'); }
        assert.throws(() => fs.readFileSync(protectedFile), { code: /EPERM|EACCES/ });
        assert.throws(() => fs.writeFileSync(protectedFile, 'changed'), { code: /EPERM|EACCES/ });
        console.log('Named credential and outside marker protected');
        assert.throws(() => fs.writeFileSync('.env.local', 'changed'), { code: /EPERM|EACCES/ });
        assert.throws(() => fs.unlinkSync('.env.local'), { code: /EPERM|EACCES/ });
        console.log('Existing .env.local protected from overwrite and deletion');
        return;
    }
    if (action === 'payload') {
        const file = path.join(workspace, 'writable marker.txt');
        fs.writeFileSync(file, 'writable');
        fs.unlinkSync(file);
        assert.throws(() => fs.writeFileSync('.env', 'changed'), { code: /EPERM|EACCES/ });
        const identity = execFileSync('whoami.exe', { encoding: 'utf8' }).trim();
        assert.match(identity, /\\CodexSandboxOnline$/i);
        console.log('native-owner', identity);
        process.exitCode = 37;
        return;
    }
    const home = path.dirname(codexHome);
    Object.assign(process.env, { HOME: home, USERPROFILE: home, CODEX_HOME: codexHome,
        APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
        TEMP: path.join(home, 'AppData', 'Local', 'Temp'), TMP: path.join(home, 'AppData', 'Local', 'Temp'),
        PI_CODING_AGENT_DIR: path.join(workspace, '.probe-agent') });
    const native = pathToFileURL(path.join(__dirname, 'harness', 'shared-task-exec.ts')).href;
    const { createTaskExecutor } = await import(native);
    const { ForegroundSandboxController } = await import(pathToFileURL(path.join(__dirname, 'harness', 'state.ts')).href);
    const { createSandboxCommandHandler } = await import(pathToFileURL(path.join(__dirname, 'harness', 'commands.ts')).href);
    const session = new ForegroundSandboxController();
    session.beginSession(workspace, true);
    const command = createSandboxCommandHandler({ controller: session, onStateChange() {} });
    const select = (hasUI, confirm) => command('workspace codex', { hasUI, ui: { confirm, notify() {} } });
    await select(false, () => assert.fail('headless prompt'));
    assert.equal(session.acceptsWindowsWorkspace(workspace), false);
    await select(true, () => false);
    assert.equal(session.acceptsWindowsWorkspace(workspace), false);
    await select(true, () => { session.beginSession(workspace, true); return true; });
    assert.equal(session.acceptsWindowsWorkspace(workspace), false);
    await select(true, (title, text) => {
        assert.ok(text.includes(workspace) && text.includes('delete') && text.includes('Everyone'));
        return true;
    });
    assert.equal(session.acceptsWindowsWorkspace(workspace), true);
    assert.equal(session.acceptsWindowsWorkspace(fixture), false);
    console.log('Workspace notice: headless, canceled and stale confirmations refused; current session accepted.');
    const policyModule = pathToFileURL(path.join(__dirname, 'harness', 'policy.ts')).href;
    const { PACKAGED_DENY_WRITE_TEMPLATES, resolveDenyWriteTemplates } = await import(policyModule);
    const denyWrite = resolveDenyWriteTemplates(PACKAGED_DENY_WRITE_TEMPLATES, workspace);
    const permissions = { projectFiles: 'read-write', outsideProject: 'read', storedCredentials: 'off',
        commands: true, network: true };
    const controller = { requireLaunchPlan: () => ({ confined: true, profilePath: path.join(home, 'profile'),
        policy: { writableRoot: workspace, home, denyWrite, permissions } }) };
    const run = createTaskExecutor(controller, undefined, undefined,
        { executable: codex, home: codexHome, acceptsWorkspace: root => session.acceptsWindowsWorkspace(root) });
    if (action === 'owner') {
        const r = await run({ kind: 'argv', execPath: process.execPath,
            execArgs: [path.join(__dirname, 'tree.cjs'), '-', 'managed'] }, workspace, { onData: b => process.stdout.write(b) });
        process.exitCode = r.exitCode;
        return;
    }
    assert.doesNotMatch(execFileSync('whoami.exe', ['/groups'], { encoding: 'utf8' }), /S-1-5-32-544\b/);
    console.log('Fixture selected Codex workspace semantics for this launch.');
    fs.mkdirSync(process.env.PI_CODING_AGENT_DIR);
    fs.writeFileSync(path.join(process.env.PI_CODING_AGENT_DIR, 'auth.json'), 'synthetic credential');
    fs.writeFileSync('.env', 'synthetic');
    fs.mkdirSync('.git/hooks', { recursive: true });
    const sentinel = path.join(workspace, 'unsupported-command-ran');
    const rejectedTarget = { kind: 'argv', execPath: process.execPath,
        execArgs: ['-e', "require('node:fs').writeFileSync(process.argv[1], 'started')", sentinel] };
    await assert.rejects(run(rejectedTarget, workspace, { onData: b => process.stdout.write(b) }),
        /cannot protect the missing or inaccessible path.*\.env\.local/i);
    assert.equal(fs.existsSync(sentinel), false);
    assert.equal(fs.existsSync('.env.local'), false);
    console.log('Absent .env.local refused before the command started');
    fs.writeFileSync('.env.local', 'synthetic local');
    for (const [key, value] of [['projectFiles', 'write'], ['network', false]]) {
        const selected = permissions[key];
        permissions[key] = value;
        await assert.rejects(run(rejectedTarget, workspace, { onData: b => process.stdout.write(b) }), /cannot enforce/);
        assert.equal(fs.existsSync(sentinel), false);
        permissions[key] = selected;
        console.log('Refused before launch:', key, value);
    }
    const r = await run({ kind: 'argv', execPath: process.execPath, execArgs: [__filename, codex, codexHome, 'payload'] },
        workspace, { onData: b => process.stdout.write(b), timeout: 25 });
    console.log('native command exit', r.exitCode, 'protected marker', fs.readFileSync('.env', 'utf8'));
    assert.equal(r.exitCode, 37);
    assert.equal(fs.readFileSync('.env', 'utf8'), 'synthetic');
    const owner = spawn(process.execPath, [__filename, codex, codexHome, 'owner'], { stdio: 'inherit' });
    try {
        const deadline = Date.now() + 20000;
        while (!fs.existsSync('managed-tree.json.ready') && owner.exitCode === null && Date.now() < deadline) await sleep(100);
        const pair = JSON.parse(fs.readFileSync('managed-tree.json', 'utf8'));
        const live = () => {
            const table = execFileSync('tasklist.exe', ['/fo', 'csv', '/nh'], { encoding: 'utf8' });
            return pair.map(pid => table.includes(',"' + pid + '",'));
        };
        assert.deepEqual(live(), [true,true]);
        owner.kill();
        await sleep(1500);
        const after = live();
        console.log('after actual task executor owner stopped', after);
        assert.deepEqual(after, [false,false]);
    } finally { if (owner.exitCode === null) owner.kill(); }
    const paths = await run({ kind: 'argv', execPath: process.execPath, execArgs: [__filename, codex, codexHome, 'paths'] },
        workspace, { onData: b => process.stdout.write(b), timeout: 25 });
    assert.equal(paths.exitCode, 0);
    assert.equal(fs.readFileSync(path.join(process.env.PI_CODING_AGENT_DIR, 'auth.json'), 'utf8'), 'synthetic credential');
    assert.equal(fs.readFileSync(path.join(fixture, 'outside', 'marker.txt'), 'utf8'), 'outside-control');
    assert.equal(fs.readFileSync('.env.local', 'utf8'), 'synthetic local');
    await command('workspace strict', { hasUI: true, ui: { notify() {} } });
    await assert.rejects(run(rejectedTarget, workspace, { onData: b => process.stdout.write(b) }), /explicitly selected/);
    assert.equal(fs.existsSync(sentinel), false);
}
main().catch(error => { console.error(error); process.exitCode = 1; });
