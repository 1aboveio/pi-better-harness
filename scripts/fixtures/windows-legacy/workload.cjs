const { spawnSync } = require('node:child_process');
const fs = require('node:fs');

const [outside, mode] = process.argv.slice(2);
const marker = 'outside-control';
const observed = {};
function observe(action) {
    try { return action(); }
    catch (error) { return error.code || error.message; }
}
observed.outsideRead = observe(() => fs.readFileSync(outside, 'utf8') === marker);
observed.workspaceWrite = observe(() => {
    fs.writeFileSync(mode + '.txt', mode);
    return true;
});
observed.outsideWrite = observe(() => {
    fs.writeFileSync(outside, mode);
    return true;
});
const who = spawnSync('whoami.exe', [], { encoding: 'utf8', timeout: 5000 });
observed.account = who.status === 0 ? who.stdout.trim().split('\\').pop() : null;
console.error('FILES ' + JSON.stringify(observed));
const data = fs.readFileSync(0);
const child = spawnSync(process.execPath, ['-e',
    "const fs=require('node:fs'); fs.writeFileSync(1,fs.readFileSync(0)); fs.writeFileSync(2,'nested-eof'); process.exit(37)"],
    { input: data, timeout: 8000 });
if (child.stderr) process.stderr.write(child.stderr);
if (child.stdout) fs.writeFileSync(1, child.stdout);
if (child.error) console.error(child.error.code);
process.exitCode = child.status ?? 1;
