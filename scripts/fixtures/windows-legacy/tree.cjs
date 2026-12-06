const fs = require('node:fs');
const { spawn } = require('node:child_process');
const path = require('node:path');
const [, mode] = process.argv.slice(2);

if (process.argv[2] === 'child') {
    const file = path.resolve(mode + '-tree.json');
    fs.writeFileSync(file + '.tmp', JSON.stringify([process.ppid, process.pid]));
    fs.renameSync(file + '.tmp', file);
} else {
    spawn(process.execPath, [__filename, 'child', mode], { stdio: 'ignore' });
}
// Bounds the lifetime even if the observer or the tested backend fails.
setTimeout(() => {}, 35000);
