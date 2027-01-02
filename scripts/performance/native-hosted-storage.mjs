import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const deviceNumber = /^\d+:\d+$/;
const readAttribute = path => readFileSync(path, 'utf8').trim();

export function verifyStorage(report, filesystems, fileDevice, sysfs = '/sys') {
  assert.ok(Array.isArray(filesystems) && filesystems.length === 1, 'Expected one mount for trial state');
  const { id, target, source, fstype, 'maj:min': device, uuid } = filesystems[0];
  report.mount = { id, target, fstype, device, uuid,
    source: typeof source === 'string' && /^\/dev\/[\w./+-]+$/.test(source) ? source : undefined };
  report.fileDevice = fileDevice;
  report.backing = [];
  assert.ok(['ext4', 'xfs'].includes(fstype), 'Expected ext4 or XFS for trial state');
  assert.ok(typeof device === 'string' && deviceNumber.test(device) && device === fileDevice,
    'Mount device disagrees with stat for trial state');

  const devices = join(sysfs, 'devices') + sep;
  const active = new Set();
  function visit(link, consumer) {
    const node = { link, consumer };
    report.backing.push(node);
    const path = node.sysfs = realpathSync(link);
    assert.ok(path.startsWith(devices) && !active.has(path), `Invalid block ancestry at ${path}`);
    node.device = readAttribute(join(path, 'dev'));
    assert.match(node.device, deviceNumber);
    if (consumer === undefined) assert.equal(node.device, device, 'Mount and kernel block device disagree');
    const type = /^DEVTYPE=(.+)$/m.exec(readAttribute(join(path, 'uevent')))?.[1];
    assert.ok(type === 'partition' || type === 'disk', `Unknown block device type at ${path}`);
    node.kind = type;
    active.add(path);
    if (type === 'partition') {
      visit(dirname(path), node.device);
    } else if (existsSync(join(path, 'dm')) || existsSync(join(path, 'md'))) {
      node.kind = existsSync(join(path, 'dm')) ? 'device-mapper' : 'raid';
      const slaves = readdirSync(join(path, 'slaves'), { withFileTypes: true });
      assert.ok(slaves.length > 0 && slaves.every(slave => slave.isSymbolicLink()), `No verified block members at ${path}`);
      for (const slave of slaves) visit(join(path, 'slaves', slave.name), node.device);
    } else {
      assert.ok(!path.startsWith(join(devices, 'virtual') + sep), `Unverified disk backing at ${path}`);
      assert.equal(readdirSync(join(path, 'slaves')).length, 0, `Unsupported block stack at ${path}`);
    }
    active.delete(path);
  }
  visit(join(sysfs, 'dev/block', device));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const path = process.argv[2];
  const report = { path };
  const options = { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] };
  try {
    const { filesystems } = JSON.parse(execFileSync('findmnt', [
      '--json', '--target', path, '--output', 'ID,TARGET,SOURCE,FSTYPE,MAJ:MIN,UUID',
    ], options));
    // Keep the mount evidence even when the state device cannot be read.
    let fileDevice;
    try { fileDevice = execFileSync('stat', ['-c', '%Hd:%Ld', '--', path], options).trim(); }
    catch { /* verifyStorage reports the missing device with the mount record */ }
    verifyStorage(report, filesystems, fileDevice);
  } catch (error) {
    report.error = error.message;
    console.error(error.message);
    process.exitCode = 1;
  }
  console.log(JSON.stringify(report, null, 2));
}
