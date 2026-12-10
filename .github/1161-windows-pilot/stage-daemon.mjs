import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const [agent, archive, installRoot, evidence, expectedId] = process.argv.slice(2);
const server = join(agent, 'npm/node_modules/pi-better-server');
const plugins = join(agent, 'npm/node_modules/pi-better-harness/node_modules');
const client = join(plugins, 'pi-better-background-tasks/runtime-client');
const json = path => JSON.parse(readFileSync(path, 'utf8'));
const save = (name, value) => writeFileSync(join(evidence, name), JSON.stringify(value, null, 2) + '\n');
const platform = 'win32-x64';
const pin = json(join(client, 'artifacts', `${platform}.json`));
assert.deepEqual(pin, json(join(plugins, 'pi-better-subagents/runtime-client/artifacts', `${platform}.json`)));
assert.equal(pin.build.contentId, expectedId);
assert.equal(pin.build.platform, platform);
assert.equal(pin.build.nodeVersion, '24.14.1');
const load = path => import(pathToFileURL(join(client, path)).href);
const { decodeServerArtifact, readPackagedServerArchive } = await load('src/startup/artifact.mjs');
const { stageLocalRuntime, prepareLocalRuntimeRoot } = await load('src/startup/stage-local.mjs');
const { nodeDistribution } = await load('scripts/private-runtime/format.mjs');
const distribution = nodeDistribution(platform, pin.build.nodeVersion);
const hash = path => createHash('sha256').update(readFileSync(path)).digest('hex');
assert.equal(hash(archive), distribution.archiveSha256);
const artifact = { ...pin, bytes: readPackagedServerArchive(server, platform) };
decodeServerArtifact(artifact);

mkdirSync(installRoot);
const options = { artifact, installRoot: realpathSync(installRoot) };
const cache = prepareLocalRuntimeRoot(options);
copyFileSync(archive, join(cache, `${distribution.directory}-${distribution.archiveSha256}.zip`));
const onProgress = stage => {
  console.log(`${expectedId} staging ${stage}`);
  assert.notEqual(stage, 'node-download', 'Expected the single verified official Node archive');
};
const staged = await stageLocalRuntime({ ...options, onProgress, signal: AbortSignal.timeout(330000) });
save('staged.json', staged);
const reused = await stageLocalRuntime({ ...options, onProgress, offline: true, signal: AbortSignal.timeout(60000) });
save('reuse-check.json', reused);
assert.deepEqual(reused, staged);
assert.deepEqual(json(staged.manifestPath), staged);
assert.deepEqual(staged.build, pin.build);
assert.equal(staged.root, join(cache, 'releases', expectedId));
assert.equal(staged.manifestPath, join(staged.root, 'runtime.json'));
assert.equal(hash(staged.node), distribution.executableSha256);
const version = execFileSync(staged.node, ['-p', '`${process.platform}-${process.arch}:${process.versions.node}`'],
  { cwd: dirname(staged.node), timeout: 10000, windowsHide: true, encoding: 'utf8' }).trim();
assert.equal(version, 'win32-x64:24.14.1');
assert.deepEqual(readdirSync(join(cache, 'locks')), []);
assert.deepEqual(readdirSync(cache).filter(name => name.startsWith('.stage-') || name.startsWith('.probe-')), []);
save('stage-verification.json', { manifestPath: staged.manifestPath, build: staged.build, version,
  serverArchiveSha256: pin.sha256, nodeArchiveSha256: distribution.archiveSha256, nodeExecutableSha256: distribution.executableSha256 });
