import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir, userInfo } from "node:os";
import { pathToFileURL } from "node:url";
import { join } from "node:path";
import timers from "node:timers/promises";
import { setTimeout as delay } from "node:timers/promises";
import { gunzipSync, gzipSync } from "node:zlib";
import { test, type TestContext } from "node:test";
import { createServerArtifact, decodeServerArtifact, ownPackageDir, readStagedRuntime } from "../src/startup/artifact.ts";
import { digest, managedNodeDownload, nodeDistribution, NODE_DISTRIBUTIONS, stable, BUNDLED_NODE_VERSIONS } from "../scripts/private-runtime/format.ts";
import { resolveNodeIntegrity, selectLocalNodeVersion, stageLocalRuntime } from "../src/startup/stage-local.ts";
import { MAX_DOWNLOAD_BYTES, stageRuntime } from "../src/startup/install.ts";
import type { RunRemote, RuntimePlatform } from "../src/startup/managed-types.ts";
import { privateRuntimeNode } from "./private-runtime-node.ts";

function execute(command: string, args: string[], env: NodeJS.ProcessEnv, input?: Buffer, onStderr?: (text: string) => void) {
  return new Promise<{ exitCode: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(command, args, { env, stdio: "pipe" });
    let stdout = "", stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; }); child.stderr.on("data", (chunk) => { stderr += chunk; onStderr?.(String(chunk)); });
    child.on("error", reject); child.stdin.on("error", () => undefined);
    child.on("close", (exitCode) => resolve({ exitCode, stdout, stderr })); child.stdin.end(input);
  });
}
function unseal(root: string) {
  if (!existsSync(root)) return;
  chmodSync(root, 0o700);
  for (const entry of readdirSync(root, { withFileTypes: true })) if (entry.isDirectory()) unseal(join(root, entry.name));
}
function fixture(t: any) {
  const home = realpathSync(mkdtempSync(join(process.platform === "win32" ? userInfo().homedir : tmpdir(), "pi-install-test-")));
  t.after(() => {
    unseal(home);
    // The installer has closed, but Windows can briefly hold its executed image.
    return rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const pkg = join(home, "source");
  mkdirSync(join(pkg, "src/startup"), { recursive: true });
  copyFileSync(join(ownPackageDir, "src/startup/npm-network.mjs"), join(pkg, "src/startup/npm-network.mjs"));
  cpSync(join(ownPackageDir, "scripts/private-runtime"), join(pkg, "scripts/private-runtime"), { recursive: true });
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "installer-fixture", version: "1.0.0", type: "module" }));
  writeFileSync(join(pkg, "src/cli.ts"), "throw new Error('staging must not start the CLI');");
  writeFileSync(join(pkg, "src/server.ts"), `import {readdirSync} from 'node:fs'; import {join, sep} from 'node:path'; if (process.env.EXTERNAL_SECRET || !process.env.PI_CODING_AGENT_DIR.endsWith(join(sep, 'home', 'agent')) || readdirSync(process.env.PI_CODING_AGENT_DIR).length) throw new Error('isolation failed'); export const imported = true;`);
  const artifact = createServerArtifact({ platform: `${process.platform}-${process.arch}` as RuntimePlatform, packageDir: pkg });
  const { nodePath, npmPath } = nodeDistribution(artifact.build.platform);
  const root = join(home, "managed"); mkdirSync(root);
  const trace = join(home, "npm-installs");
  function work(name: string, options?: { wrapNode?: boolean; nodeVersion?: string }) {
    const privateNode = privateRuntimeNode();
    const path = join(root, name); mkdirSync(join(path, "node/bin"), { recursive: true });
    const nodeVersion = options?.nodeVersion;
    let versionArgs = "";
    if (nodeVersion) {
      const preload = join(path, "node", "fixture-version.mjs");
      writeFileSync(preload, `Object.defineProperty(process.versions, 'node', { value: ${JSON.stringify(nodeVersion)} });`);
      versionArgs = ` --import '${preload.replaceAll("'", `'"'"'`)}'`;
    }
    if (nodeVersion || options?.wrapNode) writeFileSync(join(path, "node/bin/node"), `#!/bin/sh\nexec '${privateNode.node.replaceAll("'", `'"'"'`)}'${versionArgs} "$@"\n`, { mode: 0o755 });
    else copyFileSync(privateNode.node, join(path, nodePath));
    const npm = join(path, npmPath, ".."); mkdirSync(npm, { recursive: true });
    // npm is the external boundary here. The real pinned npm/SDK closure is exercised by the opt-in integration below.
    writeFileSync(join(npm, "npm-cli.js"), `
      const fs = require('node:fs');
      const p = require('node:path');
      const env = process.env;
      if (!process.argv.includes('--ignore-scripts')) throw Error('scripts allowed');
      if (env.npm_config_proxy || env.EXTERNAL_SECRET || fs.readFileSync(env.npm_config_userconfig, 'utf8') ||
          fs.readFileSync(env.npm_config_globalconfig, 'utf8')) throw Error('npm isolation failed');
      fs.appendFileSync(${JSON.stringify(trace)}, 'install\\n');
      fs.writeFileSync(${JSON.stringify(trace + ".registry")}, env.npm_config_registry ?? '');
      const d = p.join(process.cwd(), 'node_modules/@earendil-works/pi-coding-agent');
      fs.mkdirSync(d, {recursive:true});
      fs.writeFileSync(p.join(d,'package.json'),JSON.stringify({name:'@earendil-works/pi-coding-agent',version:${JSON.stringify(artifact.build.piSdkVersion)},type:'module',main:'index.js'}));
      fs.writeFileSync(p.join(d,'index.js'),${JSON.stringify(`export const VERSION=${JSON.stringify(artifact.build.piSdkVersion)};`)});
    `);
    writeFileSync(join(path, "artifact.gz"), artifact.bytes);
    for (const name of ["installer.ts", "format.ts"]) copyFileSync(join(pkg, "scripts/private-runtime", name), join(path, name));
    return path;
  }
  const install = (path: string, onStderr?: (text: string) => void, mode = "online") => execute(join(path, nodePath), [join(path, "installer.ts"), path, root, artifact.sha256, mode, artifact.build.contentId], { HOME: home, PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, EXTERNAL_SECRET: "must-be-cleared" }, undefined, onStderr);
  return { home, root, artifact, trace, work, install, nodePath, npmPath };
}

async function cachedFixture(t: any) {
  const setup = fixture(t);
  const installed = await setup.install(setup.work("seed"));
  assert.equal(installed.exitCode, 0, installed.stderr);
  const runtime = JSON.parse(installed.stdout);
  const bin = join(setup.home, "tools"); mkdirSync(bin);
  for (const tool of ["cat", "cp", "cut", "dirname", "env", "mkdir", "rm", "touch", "uname", "wc", "sha256sum", "shasum", "perl"]) {
    const path = execFileSync("/bin/sh", ["-c", 'command -v "$1" || :', "sh", tool], { encoding: "utf8" }).trim();
    if (path) symlinkSync(path, join(bin, tool));
    else assert.ok(["sha256sum", "shasum", "perl"].includes(tool), `missing fixture tool: ${tool}`);
  }
  assert.ok(existsSync(join(bin, "sha256sum")) || existsSync(join(bin, "shasum")), "the fixture needs a real SHA-256 utility");
  const networkTrace = join(setup.home, "network-attempts");
  writeFileSync(join(bin, "curl"), `#!/bin/sh\nprintf 'curl\\n' >> '${networkTrace}'\nexit 99\n`, { mode: 0o755 });
  let fetches = 0;
  t.mock.method(globalThis, "fetch", async () => { fetches++; throw new Error("network forbidden during cached staging"); });
  const env = { HOME: setup.home, PATH: bin, EXTERNAL_SECRET: "must-be-cleared", NODE_OPTIONS: "--this-must-not-reach-private-node" };
  const tools = await execute("/bin/sh", ["-c", "command -v node || command -v npm"], env);
  assert.notEqual(tools.exitCode, 0, "the remote PATH must have neither Node nor npm");
  assert.equal(tools.stdout, "");
  const run = (onStderr?: (text: string) => void): RunRemote => (command, input) => execute("/bin/sh", ["-c", command], env, input, onStderr);
  function assertClean() {
    assert.equal(fetches, 0, "cached staging must not use client fetch");
    assert.equal(existsSync(networkTrace), false, "cached staging must not use remote curl");
    assert.equal(readFileSync(setup.trace, "utf8"), "install\n", "reuse must not run npm");
    assert.deepEqual(readdirSync(setup.root).filter(name => name.startsWith(".stage-")), []);
  }
  return { ...setup, runtime, run, assertClean };
}

function resealEntry(runtime: { root: string }, path: string) {
  const integrityPath = join(runtime.root, "integrity.json");
  chmodSync(integrityPath, 0o600);
  const integrity = JSON.parse(readFileSync(integrityPath, "utf8"));
  integrity[path] = `${path === "node/bin/node" ? 0o111 : 0}:${digest(readFileSync(join(runtime.root, path)))}`;
  writeFileSync(integrityPath, JSON.stringify(integrity));
}

test("cached stageRuntime validates and reuses a release without network or PATH Node/npm", async t => {
  const setup = await cachedFixture(t);
  const phases: string[] = [];
  const transport = setup.run();
  const noArchiveUpload: RunRemote = (command, input, timeoutMs) => {
    assert.equal(command.startsWith("cat > ") && command.endsWith("/artifact.gz'"), false, "repeat staging must reuse the authenticated source archive");
    return transport(command, input, timeoutMs);
  };
  assert.deepEqual(await stageRuntime({ run: noArchiveUpload, artifact: setup.artifact, installRoot: setup.root, onProgress: phase => phases.push(phase) }), setup.runtime);
  assert.deepEqual(readStagedRuntime(setup.runtime.manifestPath), setup.runtime);
  assert.equal(phases.includes("node-download"), false);
  assert.deepEqual(readdirSync(join(setup.root, "locks")), []);
  setup.assertClean();
});

test("cached staging rejects an oversized archive before copying it into scratch", async t => {
  const setup = await cachedFixture(t);
  const archive = join(setup.runtime.root, "artifact.gz");
  chmodSync(archive, 0o600);
  truncateSync(archive, 32 * 1024 * 1024 + 1);
  await assert.rejects(stageRuntime({ run: setup.run(), artifact: setup.artifact, installRoot: setup.root }), /artifact size limit/);
  setup.assertClean();
});

test("cached staging reuses semantically identical archives from different compression implementations", async t => {
  const setup = await cachedFixture(t);
  const archive = join(setup.runtime.root, "artifact.gz");
  const alternate = gzipSync(gunzipSync(setup.artifact.bytes), { level: 1 });
  assert.notEqual(digest(alternate), setup.artifact.sha256);
  chmodSync(archive, 0o600);
  writeFileSync(archive, alternate);
  resealEntry(setup.runtime, "artifact.gz");
  const transport = setup.run();
  const run: RunRemote = (command, input, timeoutMs) => {
    assert.equal(command.startsWith("cat > ") && command.endsWith("/artifact.gz'"), false, "different gzip bytes must not cause another archive upload");
    return transport(command, input, timeoutMs);
  };
  assert.deepEqual(await stageRuntime({ run, artifact: setup.artifact, installRoot: setup.root }), setup.runtime);
  assert.deepEqual(readFileSync(archive), alternate);
  setup.assertClean();
});

test("cached staging authenticates the source archive independently of its closure inventory", async t => {
  const setup = await cachedFixture(t);
  const archive = join(setup.runtime.root, "artifact.gz");
  chmodSync(archive, 0o600);
  const alternateSource = join(setup.home, "source");
  writeFileSync(join(alternateSource, "src/cli.ts"), "throw new Error('different source build');");
  const alternate = createServerArtifact({ platform: setup.artifact.build.platform, packageDir: alternateSource });
  assert.notEqual(alternate.build.contentId, setup.artifact.build.contentId);
  writeFileSync(archive, alternate.bytes);
  resealEntry(setup.runtime, "artifact.gz");
  await assert.rejects(stageRuntime({ run: setup.run(), artifact: setup.artifact, installRoot: setup.root }), /cached artifact build identity mismatch/);
  assert.deepEqual(readFileSync(archive), alternate.bytes);
  setup.assertClean();
});

for (const kind of ["symlink", "directory"] as const) {
  test(`cached staging rejects a source archive ${kind} without replacing it`, async t => {
    const setup = await cachedFixture(t);
    unseal(setup.runtime.root);
    const archive = join(setup.runtime.root, "artifact.gz");
    rmSync(archive);
    if (kind === "symlink") symlinkSync(join(setup.home, "missing-archive"), archive);
    else mkdirSync(archive);
    await assert.rejects(stageRuntime({ run: setup.run(), artifact: setup.artifact, installRoot: setup.root }), /artifact symlink|expected regular artifact/);
    setup.assertClean();
  });
}

test("cached staging supports an immutable older release without a retained source archive", async t => {
  const setup = await cachedFixture(t);
  unseal(setup.runtime.root);
  rmSync(join(setup.runtime.root, "artifact.gz"));
  const inventoryPath = join(setup.runtime.root, "integrity.json");
  chmodSync(inventoryPath, 0o600);
  const inventory = JSON.parse(readFileSync(inventoryPath, "utf8"));
  delete inventory["artifact.gz"];
  writeFileSync(inventoryPath, JSON.stringify(inventory));
  const executeRemote = setup.run();
  let uploaded = false;
  const run: RunRemote = (command, input, timeoutMs) => {
    if (command.startsWith("cat > ") && command.endsWith("/artifact.gz'")) {
      assert.deepEqual(input, setup.artifact.bytes);
      uploaded = true;
    }
    return executeRemote(command, input, timeoutMs);
  };
  assert.deepEqual(await stageRuntime({ run, artifact: setup.artifact, installRoot: setup.root }), setup.runtime);
  assert.equal(uploaded, true);
  assert.equal(existsSync(join(setup.runtime.root, "artifact.gz")), false, "old published releases must stay untouched");
  setup.assertClean();
});

test("cached staging rejects a release that disappears after archive authentication without cold-installing", async t => {
  const setup = await cachedFixture(t);
  const executeRemote = setup.run();
  const moved = join(setup.home, "removed-after-archive");
  const run: RunRemote = async (command, input, timeoutMs) => {
    const result = await executeRemote(command, input, timeoutMs);
    if (command.includes("reuse:%s") && result.stdout.trim().startsWith("reuse:")) {
      chmodSync(setup.runtime.root, 0o700);
      renameSync(setup.runtime.root, moved);
    }
    return result;
  };
  await assert.rejects(stageRuntime({ run, artifact: setup.artifact, installRoot: setup.root }), /cached release disappeared/);
  assert.equal(existsSync(setup.runtime.root), false);
  assert.equal(existsSync(join(moved, "runtime.json")), true);
  setup.assertClean();
});

test("cached staging rejects a deleted archive still required by the closure inventory", async t => {
  const setup = await cachedFixture(t);
  unseal(setup.runtime.root);
  rmSync(join(setup.runtime.root, "artifact.gz"));
  await assert.rejects(stageRuntime({ run: setup.run(), artifact: setup.artifact, installRoot: setup.root }), /runtime closure integrity mismatch/);
  assert.equal(existsSync(join(setup.runtime.root, "artifact.gz")), false);
  setup.assertClean();
});

test("cached stageRuntime refuses a release removed after authenticated copy without cold-installing", async t => {
  const setup = await cachedFixture(t);
  const transport = { run: setup.run() };
  const executeRemote = transport.run;
  const phases: string[] = [];
  const moved = join(setup.home, "removed-release");
  let work: string | undefined;
  let installerRan = false;
  t.mock.method(transport, "run", async (command: string, input?: Buffer, timeoutMs?: number) => {
    const result = await executeRemote(command, input, timeoutMs);
    if (result.exitCode === 0 && result.stdout.trim() === "reuse" && command.includes("Node executable integrity mismatch")) {
      const scratch = readdirSync(setup.root).filter(name => name.startsWith(".stage-"));
      assert.equal(scratch.length, 1);
      work = join(setup.root, scratch[0]!);
      assert.equal(digest(readFileSync(join(work, "node/bin/node"))), digest(readFileSync(setup.runtime.node)));
      chmodSync(setup.runtime.root, 0o700);
      renameSync(setup.runtime.root, moved);
      chmodSync(moved, 0o500);
    }
    if (command.startsWith("env -i ")) {
      installerRan = true;
      assert.ok(command.includes(" reuse-only "));
      assert.notEqual(result.exitCode, 0);
      assert.match(result.stderr, /reuse-only: release absent/);
      assert.ok(work, "the authenticated copy must precede the installer");
      assert.equal(existsSync(join(work, "release")), false);
      assert.equal(existsSync(join(work, "dependencies")), false);
    }
    return result;
  });
  await assert.rejects(stageRuntime({ run: transport.run, artifact: setup.artifact, installRoot: setup.root, onProgress: phase => phases.push(phase) }), /reuse-only: release absent/);
  assert.equal(installerRan, true, "the real installer must reject the disappeared release");
  assert.equal(existsSync(setup.runtime.root), false, "reuse must not republish the release");
  assert.equal(existsSync(join(moved, "runtime.json")), true);
  assert.equal(phases.includes("node-download"), false);
  assert.equal(phases.includes("dependencies-upload"), false);
  assert.deepEqual(readdirSync(join(setup.root, "locks")), []);
  setup.assertClean();
});

for (const fault of ["authentication-timeout", "installer-timeout", "reuse-exit75"] as const) {
  test(`cached stageRuntime rejects ${fault} without fallback and cleans its scratch directory`, async t => {
    const setup = await cachedFixture(t);
    const transport = { run: setup.run() };
    const executeRemote = transport.run;
    const integrity = readFileSync(join(setup.runtime.root, "integrity.json"));
    const phases: string[] = [];
    const installerModes: string[] = [];
    const diagnostic = `injected cached transport ${fault}`;
    let injected = false;
    t.mock.method(transport, "run", async (command: string, input?: Buffer, timeoutMs?: number) => {
      const result = await executeRemote(command, input, timeoutMs);
      const installer = command.startsWith("env -i ");
      if (installer) installerModes.push(command.includes(" reuse-only ") ? "reuse-only" : "unexpected");
      if (fault === "authentication-timeout" ? result.stdout.trim() === "reuse" : installer) {
        assert.equal(result.exitCode, 0, result.stderr);
        assert.equal(injected, false, "the failed cached command must not be retried");
        injected = true;
        return { ...result, stderr: diagnostic, ...(fault === "reuse-exit75" ? { exitCode: 75 } : { timedOut: true }) };
      }
      return result;
    });
    await assert.rejects(stageRuntime({ run: transport.run, artifact: setup.artifact, installRoot: setup.root, onProgress: phase => phases.push(phase) }), error => error instanceof Error && error.message.includes(diagnostic));
    assert.equal(injected, true, "the real shell must reach the failing transport boundary");
    assert.deepEqual(installerModes, fault === "authentication-timeout" ? [] : ["reuse-only"]);
    assert.deepEqual(readStagedRuntime(setup.runtime.manifestPath), setup.runtime);
    assert.deepEqual(readFileSync(join(setup.runtime.root, "integrity.json")), integrity);
    assert.equal(phases.includes("node-download"), false);
    assert.equal(phases.includes("dependencies-upload"), false);
    assert.deepEqual(readdirSync(join(setup.root, "locks")), []);
    setup.assertClean();
  });
}

test("cached stageRuntime authenticates Node before executing even a self-consistent tampered closure", async t => {
  const setup = await cachedFixture(t);
  const marker = join(setup.home, "untrusted-node-executed");
  chmodSync(setup.runtime.node, 0o700);
  writeFileSync(setup.runtime.node, `#!/bin/sh\ntouch '${marker}'\nexit 1\n`);
  resealEntry(setup.runtime, "node/bin/node");
  await assert.rejects(stageRuntime({ run: setup.run(), artifact: setup.artifact, installRoot: setup.root }), /Node executable integrity mismatch/);
  assert.equal(existsSync(marker), false, "untrusted Node must never run, including for a version probe");
  setup.assertClean();
});

for (const kind of ["closure", "source", "manifest"] as const) {
  test(`cached stageRuntime rejects ${kind} corruption without downloading or replacing the release`, async t => {
    const setup = await cachedFixture(t);
    const path = kind === "closure" ? "node_modules/@earendil-works/pi-coding-agent/index.js" : kind === "source" ? "src/server.ts" : "runtime.json";
    const file = join(setup.runtime.root, path);
    chmodSync(file, 0o600);
    const corrupt = kind === "manifest" ? JSON.stringify({ ...setup.runtime, unexpected: true }) : "corrupt cached content";
    writeFileSync(file, corrupt);
    if (kind !== "closure") resealEntry(setup.runtime, path);
    await assert.rejects(stageRuntime({ run: setup.run(), artifact: setup.artifact, installRoot: setup.root }), kind === "closure" ? /corrupt cache.*integrity/ : kind === "source" ? /corrupt cache.*source mismatch/ : /corrupt cache.*manifest mismatch/);
    assert.equal(readFileSync(file, "utf8"), corrupt);
    assert.deepEqual(readdirSync(join(setup.root, "locks")), []);
    setup.assertClean();
  });
}

for (const component of ["releases", "dangling-releases", "release", "dangling-release", "node", "bin", "executable", "dangling-executable"] as const) {
  test(`cached stageRuntime rejects a symlink at ${component} without running or downloading Node`, async t => {
    const setup = await cachedFixture(t);
    unseal(setup.runtime.root);
    const kind = component.replace("dangling-", "");
    const path = kind === "releases" ? join(setup.root, "releases") : kind === "release" ? setup.runtime.root : kind === "node" ? join(setup.runtime.root, "node") : kind === "bin" ? join(setup.runtime.root, "node/bin") : setup.runtime.node;
    const foreign = join(setup.home, "foreign");
    renameSync(path, foreign);
    symlinkSync(component.startsWith("dangling-") ? `${foreign}-missing` : foreign, path);
    await assert.rejects(stageRuntime({ run: setup.run(), artifact: setup.artifact, installRoot: setup.root }), /symlink/);
    assert.equal(existsSync(foreign), true);
    setup.assertClean();
  });
}

for (const state of ["missing", "directory", "not-executable"] as const) {
  test(`cached stageRuntime refuses a ${state} Node without downloading or replacing the release`, async t => {
    const setup = await cachedFixture(t);
    unseal(setup.runtime.root);
    if (state === "not-executable") chmodSync(setup.runtime.node, 0o400);
    else {
      rmSync(setup.runtime.node);
      if (state === "directory") mkdirSync(setup.runtime.node);
    }
    await assert.rejects(stageRuntime({ run: setup.run(), artifact: setup.artifact, installRoot: setup.root }), /corrupt cache.*expected regular Node executable/);
    assert.deepEqual(readStagedRuntime(setup.runtime.manifestPath), setup.runtime);
    setup.assertClean();
  });
}

test("interrupted verification of a published runtime leaves the build available offline", async t => {
  const setup = await cachedFixture(t);
  const work = setup.work("interrupted-reader");
  const hook = join(work, "interrupt-verification.mjs");
  writeFileSync(hook, `import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const read = fs.readFileSync;
fs.readFileSync = function(path, ...args) {
  if (path === ${JSON.stringify(join(setup.runtime.root, "integrity.json"))}) process.exit(37);
  return read.call(this, path, ...args);
};
syncBuiltinESMExports();`);
  const result = await execute(join(work, "node/bin/node"), ["--import", hook, join(work, "installer.ts"),
    work, setup.root, setup.artifact.sha256, "reuse-only", setup.artifact.build.contentId], { HOME: setup.home, PATH: process.env.PATH });
  assert.equal(result.exitCode, 37, result.stderr);
  assert.deepEqual(readdirSync(join(setup.root, "locks")), []);
  const retry = await setup.install(setup.work("next-reader"), undefined, "reuse-only");
  assert.equal(retry.exitCode, 0, retry.stderr);
  assert.deepEqual(JSON.parse(retry.stdout), setup.runtime);
});

test("cached stageRuntime waits on the existing build lock and cancellation keeps its owner intact", { timeout: 15_000 }, async t => {
  const setup = await cachedFixture(t);
  const lock = join(setup.root, "locks", setup.artifact.build.contentId); mkdirSync(lock);
  const owner = JSON.stringify({ pid: process.pid, work: "another connector" });
  writeFileSync(join(lock, "owner.json"), owner);
  utimesSync(lock, new Date(0), new Date(0));
  const controller = new AbortController();
  const run = setup.run(text => { if (text.includes("Waiting for runtime build owner")) controller.abort(); });
  await assert.rejects(stageRuntime({ run, artifact: setup.artifact, installRoot: setup.root, signal: controller.signal }), { name: "AbortError" });
  assert.equal(readFileSync(join(lock, "owner.json"), "utf8"), owner);
  assert.deepEqual(readStagedRuntime(setup.runtime.manifestPath), setup.runtime);
  setup.assertClean();
});

for (const state of ["absent", "dangling-symlink"] as const) {
  test(`installer reuse-only refuses a release that is ${state} without constructing a candidate`, async t => {
    const setup = fixture(t);
    const releases = join(setup.root, "releases"); mkdirSync(releases);
    if (state === "dangling-symlink") symlinkSync(join(setup.home, "missing"), join(releases, setup.artifact.build.contentId));
    const work = setup.work("reuse");
    const result = await setup.install(work, undefined, "reuse-only");
    assert.notEqual(result.exitCode, 0);
    assert.match(result.stderr, state === "absent" ? /reuse.*absent/ : /corrupt cache.*release symlink/);
    assert.equal(existsSync(join(work, "release")), false);
    assert.equal(existsSync(join(work, "dependencies")), false);
    assert.equal(existsSync(setup.trace), false);
    assert.deepEqual(readdirSync(join(setup.root, "locks")), []);
  });
}

test("local staging verifies the cached release without a shell or download", async t => {
  const setup = await cachedFixture(t);
  const options = { artifact: setup.artifact, installRoot: setup.root, offline: true };
  assert.deepEqual(await stageLocalRuntime(options), setup.runtime);
  const lock = join(setup.root, "locks", setup.artifact.build.contentId);
  mkdirSync(lock);
  const controller = new AbortController();
  const pending = stageLocalRuntime({ ...options, signal: controller.signal, onProgress(stage) {
    if (stage === "verifying") setTimeout(() => controller.abort(), 250);
  } });
  await assert.rejects(pending, { name: "AbortError" });
  assert.ok(existsSync(lock));
  assert.deepEqual(readdirSync(setup.root).filter(name => name.startsWith(".stage-")), []);
  rmSync(lock, { recursive: true });
  const empty = join(setup.home, "separate cache");
  await assert.rejects(stageLocalRuntime({ ...options, installRoot: empty }), /Offline cache miss/);
  symlinkSync(setup.root, join(setup.home, "linked"));
  await assert.rejects(stageLocalRuntime({ ...options, installRoot: join(setup.home, "linked", "new") }), /unsafe directory/);
  assert.equal(existsSync(join(setup.root, "new")), false);
  chmodSync(setup.runtime.node, 0o600);
  writeFileSync(setup.runtime.node, "corrupt executable");
  await assert.rejects(stageLocalRuntime(options), /Node executable integrity mismatch/);
});

function localNodeArchiveFixture(t: TestContext, npmScript?: string) {
  const setup = fixture(t);
  // The cold installer reads npm settings. Never involve the developer's own
  // credentials or proxy in a fixture that substitutes the npm executable.
  const original = process.env;
  t.after(() => { process.env = original; });
  process.env = { ...original, HOME: setup.home, USERPROFILE: setup.home };
  for (const key of Object.keys(process.env)) {
    if (/^(npm_config_|(?:https?_proxy|no_proxy|proxy)$)/i.test(key)) delete process.env[key];
  }
  process.env.npm_config_globalconfig = join(setup.home, "global.npmrc");
  process.env.npm_config_userconfig = join(setup.home, ".npmrc");
  const { platform } = setup.artifact.build;
  const distribution = nodeDistribution(platform);
  // POSIX can use a small wrapper. Windows needs the pinned node.exe in a zip.
  const windows = process.platform === "win32";
  const source = setup.work("archive-source", { wrapNode: !windows });
  if (npmScript) writeFileSync(join(source, distribution.npmPath), npmScript);
  const executableSha256 = digest(readFileSync(join(source, distribution.nodePath)));
  renameSync(join(source, "node"), join(source, distribution.directory));
  const extension = windows ? ".zip" : ".tar.gz";
  const archive = join(source, `fixture${extension}`);
  if (windows) execFileSync(join(process.env.SystemRoot!, "System32", "tar.exe"), ["-a", "-cf", archive, "-C", source, distribution.directory]);
  else execFileSync("tar", ["-czf", archive, "-C", source, distribution.directory]);
  const bytes = readFileSync(archive);
  const archiveSha256 = digest(bytes);
  const pins = NODE_DISTRIBUTIONS[platform];
  const originalPins = { ...pins };
  Object.assign(pins, { archiveSha256, executableSha256 });
  t.after(() => Object.assign(pins, originalPins));
  const cache = join(setup.root, `${distribution.directory}-${archiveSha256}${extension}`);
  return { ...setup, pins, distribution, bytes, cache, options: { artifact: setup.artifact, installRoot: setup.root } };
}

test("local installer releases the lock if its caller disconnects before supplying the npm plan", async t => {
  const setup = fixture(t);
  const work = setup.work("disconnected");
  const child = spawn(join(work, setup.nodePath), [join(work, "installer.ts"), work, setup.root,
    setup.artifact.sha256, "local", setup.artifact.build.contentId, "--caller-cleans"], {
    cwd: work, env: { HOME: setup.home, PATH: process.env.PATH, SystemRoot: process.env.SystemRoot }, timeout: 10_000,
  });
  let stderr = "";
  child.stderr.on("data", chunk => {
    stderr += chunk;
    if (stderr.includes("prepare-local-npm")) child.stdin.end();
  });
  assert.deepEqual(await once(child, "close"), [1, null], stderr);
  assert.match(stderr, /prepare-local-npm/);
  assert.equal(existsSync(setup.trace), false);
  assert.deepEqual(readdirSync(join(setup.root, "locks")), []);
  assert.deepEqual(readdirSync(join(setup.root, "releases")), []);
});

for (const stop of ["caller exit", "terminal hangup", "cooperative cancellation"] as const) {
test(`a failed local installer removes its private stage after ${stop}`, { skip: process.platform === "win32", timeout: 20_000 }, async t => {
  const setup = localNodeArchiveFixture(t, `
    const fs = require('node:fs');
    const path = require('node:path');
    const fixture = path.resolve(process.cwd(), '../../..');
    const pidFile = path.join(fixture, 'npm-entered');
    fs.writeFileSync(pidFile + '.tmp', String(process.pid));
    fs.renameSync(pidFile + '.tmp', pidFile);
    const finish = setInterval(() => {
      if (!fs.existsSync(path.join(fixture, 'finish-npm'))) return;
      clearInterval(finish);
      process.stderr.write('fixture dependency fetch failed\\n');
      process.exitCode = 1;
    }, 10);
    setTimeout(() => process.exit(2), 10_000).unref();`);
  writeFileSync(setup.cache, setup.bytes);
  const other = join(setup.root, ".stage-unknown");
  mkdirSync(other);
  writeFileSync(join(other, "keep"), "unrelated staging work");
  const child = spawn(process.execPath, ["--input-type=module", "-e", `
    import { readFileSync } from 'node:fs';
    import { NODE_DISTRIBUTIONS } from ${JSON.stringify(new URL("../scripts/private-runtime/format.ts", import.meta.url).href)};
    import { stageLocalRuntime } from ${JSON.stringify(new URL("../src/startup/stage-local.ts", import.meta.url).href)};
    const [build, sha256, pins, installRoot, artifactPath] = JSON.parse(process.argv[1]);
    Object.assign(NODE_DISTRIBUTIONS[build.platform], pins);
    const controller = new AbortController();
    process.stdin.on('data', () => controller.abort()).on('end', () => process.exit(0));
    await stageLocalRuntime({ artifact: { build, sha256, bytes: readFileSync(artifactPath) }, installRoot, signal: controller.signal });
  `, JSON.stringify([setup.artifact.build, setup.artifact.sha256, setup.pins, setup.root, join(setup.root, "archive-source", "artifact.gz")])],
  { stdio: ["pipe", "ignore", "pipe"], detached: stop === "terminal hangup" });
  const callerExit = once(child, "close");
  let stderr = "";
  child.stderr.on("data", chunk => { stderr += String(chunk); });
  const finishNpm = () => writeFileSync(join(setup.home, "finish-npm"), "");
  async function waitFor(condition: () => boolean, description: string) {
    const deadline = Date.now() + 5_000;
    while (!condition() && Date.now() < deadline) await delay(20);
    assert.ok(condition(), `${description}\n${stderr}`);
  }
  const entered = join(setup.home, "npm-entered");
  const lock = join(setup.root, "locks", setup.artifact.build.contentId);
  try {
    await waitFor(() => existsSync(entered), "private npm must enter before the caller exits");
    const { pid, work } = JSON.parse(readFileSync(join(lock, "owner.json"), "utf8"));
    const npmPid = Number(readFileSync(entered, "utf8"));
    const installerMarker = join(work, "installer.pid");
    assert.equal(Number(readFileSync(installerMarker, "utf8")), pid);
    const cancel = join(work, "cancel");
    if (stop === "caller exit") {
      child.stdin.end();
      assert.deepEqual(await callerExit, [0, null], stderr);
      assert.equal(existsSync(cancel), false);
    } else if (stop === "terminal hangup") {
      process.kill(-child.pid!, "SIGHUP");
      assert.deepEqual(await callerExit, [null, "SIGHUP"], stderr);
    } else {
      child.stdin.write("abort\n");
      await waitFor(() => existsSync(cancel), "the live caller must mark its stage cancelled");
    }
    assert.ok(process.kill(pid, 0) && process.kill(npmPid, 0), "private processes must still be alive before npm is released");
    finishNpm();
    await waitFor(() => !existsSync(lock) && !existsSync(installerMarker), "installer must finish bounded ownership cleanup");
    assert.deepEqual(readdirSync(join(setup.root, "releases")), []);
    assert.equal(readFileSync(join(other, "keep"), "utf8"), "unrelated staging work");
    await waitFor(() => !existsSync(work), "installer must remove the private stage after failure");
    await waitFor(() => {
      const state = spawnSync("/bin/ps", ["-o", "stat=", "-p", `${pid},${npmPid}`], { encoding: "utf8" });
      if (state.error) throw state.error;
      // An orphan can briefly remain as a zombie while its adopter reaps it.
      return !state.stdout.trim().split(/\s+/).some(status => status && !status.startsWith("Z"));
    }, "installer and npm must both stop");
    if (stop === "cooperative cancellation") {
      assert.deepEqual(await callerExit, [1, null], stderr);
      assert.match(stderr, /AbortError/);
    }
  } finally {
    child.stdin.end();
    await callerExit;
    finishNpm();
    if (existsSync(entered)) await waitFor(() => !existsSync(lock), "fixture installer must release its lock");
  }
});
}

for (const stop of ["caller exit", "terminal hangup"] as const) {
test(`cached verification removes its private stage after ${stop}`, { skip: process.platform === "win32", timeout: 20_000 }, async t => {
  const setup = await cachedFixture(t);
  // An existing build owner holds the verifier while its caller stops.
  const lock = join(setup.root, "locks", setup.artifact.build.contentId);
  mkdirSync(lock);
  const artifactPath = join(setup.home, "artifact.gz");
  writeFileSync(artifactPath, setup.artifact.bytes);
  const child = spawn(process.execPath, ["--input-type=module", "-e", `
    import { readFileSync } from 'node:fs';
    import { stageLocalRuntime } from ${JSON.stringify(new URL("../src/startup/stage-local.ts", import.meta.url).href)};
    const [build, sha256, installRoot, artifactPath] = JSON.parse(process.argv[1]);
    process.stdin.on('data', () => {}).on('end', () => process.exit(0));
    await stageLocalRuntime({ artifact: { build, sha256, bytes: readFileSync(artifactPath) }, installRoot, offline: true });
  `, JSON.stringify([setup.artifact.build, setup.artifact.sha256, setup.root, artifactPath])],
  { stdio: ["pipe", "ignore", "pipe"], detached: true });
  const callerExit = once(child, "close");
  let stderr = "";
  child.stderr.on("data", chunk => { stderr += String(chunk); });
  const stages = () => readdirSync(setup.root).filter(name => name.startsWith(".stage-"));
  async function waitFor(condition: () => boolean, description: string) {
    const deadline = Date.now() + 5_000;
    while (!condition() && Date.now() < deadline) await delay(20);
    assert.ok(condition(), `${description}\n${stderr}`);
  }
  try {
    await waitFor(() => stages().some(name => existsSync(join(setup.root, name, "installer.pid"))), "the verifier must claim its stage");
    if (stop === "caller exit") child.stdin.end();
    else process.kill(-child.pid!, "SIGHUP");
    assert.deepEqual(await callerExit, stop === "caller exit" ? [0, null] : [null, "SIGHUP"], stderr);
    rmSync(lock, { recursive: true });
    await waitFor(() => stages().length === 0, "the verifier must remove its stage without its caller");
    assert.deepEqual(readStagedRuntime(setup.runtime.manifestPath), setup.runtime);
  } finally {
    child.stdin.end();
    await callerExit;
    rmSync(lock, { recursive: true, force: true });
  }
});
}

test("local Node verification and extraction find tar and gzip on a nonstandard PATH", async t => {
  const setup = localNodeArchiveFixture(t);
  writeFileSync(setup.cache, setup.bytes);
  const { platform } = setup.artifact.build;
  const version = "24.22.3";
  const paths = managedNodeDownload(platform, version);
  const executable = join(setup.home, paths.executable);
  mkdirSync(join(setup.home, paths.directory, "bin"), { recursive: true });
  writeFileSync(executable, "fixture executable");
  const archive = execFileSync("tar", ["-czf", "-", "-C", setup.home, paths.directory]);
  const archiveSha256 = digest(archive);
  t.mock.method(globalThis, "fetch", async (url: string | URL) => new Response(String(url) === paths.url
    ? archive : `${archiveSha256}  ${paths.directory}.tar.gz\n`));

  const bin = join(setup.home, "system tools");
  const npmBin = join(setup.home, "node_modules/.bin");
  mkdirSync(bin);
  mkdirSync(npmBin, { recursive: true });
  for (const tool of ["tar", "gzip"]) {
    const path = execFileSync("/bin/sh", ["-c", `command -v ${tool}`], { encoding: "utf8" }).trim();
    symlinkSync(path, join(bin, "system-" + tool));
    writeFileSync(join(npmBin, tool), "#!/bin/sh\nexit 99\n", { mode: 0o755 });
  }
  symlinkSync("system-gzip", join(bin, "gzip"));
  writeFileSync(join(bin, "tar"), `#!/bin/sh
    [ -z "$TAR_OPTIONS" ] && command -v gzip >/dev/null || exit 98
    printf '%s\\n' "$1" >> "$0.log"
    exec system-tar "$@"
  `, { mode: 0o755 });
  const env = process.env;
  t.after(() => { process.env = env; });
  process.env = { ...env, PATH: `${npmBin}:${bin}`, TAR_OPTIONS: "--invalid-option" };
  assert.deepEqual(await resolveNodeIntegrity(platform, version, setup.options), {
    archiveSha256, executableSha256: digest("fixture executable"),
  });
  await stageLocalRuntime(setup.options);
  assert.equal(readFileSync(join(bin, "tar.log"), "utf8"), "-xOf\n-xf\n");
});

for (const [source, expected] of [
  ["default", "https://registry.npmjs.org/"],
  ["global", "https://global.example.org/npm/"],
  ["relative global config", "https://global.example.org/npm/"],
  ["expanded global config", "https://global.example.org/npm/"],
  ["workspace", "https://global.example.org/npm/"],
  ["npmrc workspaces", "https://global.example.org/npm/"],
  ["npmrc named workspace", "https://global.example.org/npm/"],
  ["user", "https://user.example.org/npm/"],
  ["environment", "https://override.example.org/npm/"],
  ["uppercase environment", "https://upper.example.org/npm/"],
] as const) {
  test(`local staging uses the ${source} npm registry and keeps npm isolated`, async t => {
    const setup = localNodeArchiveFixture(t);
    writeFileSync(setup.cache, setup.bytes);
    const env = process.env;
    t.after(() => { process.env = env; });
    const globalConfig = join(setup.home, "global.npmrc");
    process.env = { HOME: setup.home, PATH: env.PATH, npm_config_globalconfig: globalConfig,
      ...(process.platform === "win32" ? { SystemRoot: env.SystemRoot, USERPROFILE: setup.home, TEMP: setup.home, TMP: setup.home } : {}),
      EXTERNAL_SECRET: "fixture" };
    if (source !== "default") writeFileSync(globalConfig, "registry=https://global.example.org/npm/\n");
    if (source === "relative global config") process.env.npm_config_globalconfig = "global.npmrc";
    if (source === "expanded global config") {
      process.env.CFG_DIR = setup.home;
      process.env.npm_config_globalconfig = "${CFG_DIR}/global.npmrc";
    }
    if (source === "workspace") process.env.npm_config_workspace = "pi-better-server";
    if (source === "npmrc workspaces") writeFileSync(globalConfig, "workspaces=true\n", { flag: "a" });
    if (source === "npmrc named workspace") writeFileSync(join(setup.home, ".npmrc"), "workspace=pi-better-server\n");
    if (["user", "environment", "uppercase environment"].includes(source)) writeFileSync(join(setup.home, ".npmrc"), "registry=https://user.example.org/npm/\n");
    if (source === "environment") process.env.npm_config_registry = expected;
    if (source === "uppercase environment") process.env.NPM_CONFIG_REGISTRY = expected;
    await stageLocalRuntime({ ...setup.options, npmConfigCwd: setup.home });
    assert.equal(readFileSync(setup.trace + ".registry", "utf8"), expected);
  });
}

test("local staging rejects registry credentials without printing them or falling back to public npm", async t => {
  const setup = localNodeArchiveFixture(t);
  writeFileSync(setup.cache, setup.bytes);
  const env = process.env;
  t.after(() => { process.env = env; });
  process.env = { ...env, npm_config_registry: "https://fixture:private-value@mirror.invalid/" };
  await assert.rejects(stageLocalRuntime(setup.options), (error: Error) => {
    assert.match(error.message, /npm registry/);
    assert.doesNotMatch(error.message, /private-value/);
    return true;
  });
  assert.equal(existsSync(setup.trace), false);
  assert.deepEqual(readdirSync(setup.root).filter(name => name.startsWith(".stage-")), []);
});

test("local staging uses a verified pinned Node archive before network", async t => {
  const setup = localNodeArchiveFixture(t);
  writeFileSync(setup.cache, setup.bytes);
  const fetch = t.mock.method(globalThis, "fetch", async () => { throw new Error("unexpected Node download"); });
  const phases: string[] = [];
  const runtime = await stageLocalRuntime({ ...setup.options, onProgress: phase => phases.push(phase) });
  assert.deepEqual(readStagedRuntime(runtime.manifestPath), runtime);
  const env = process.env;
  t.after(() => { process.env = env; });
  process.env = { ...env, npm_config_registry: "invalid registry must not affect reuse" };
  assert.deepEqual(await stageLocalRuntime({ ...setup.options, offline: true }), runtime);
  assert.equal(fetch.mock.callCount(), 0);
  assert.equal(phases.includes("node-download"), false);
  assert.equal(readFileSync(setup.trace, "utf8"), "install\n");
  assert.deepEqual(readFileSync(setup.cache), setup.bytes);
});

test("local staging reuses a verified download for a different build", async t => {
  const setup = localNodeArchiveFixture(t);
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response(setup.bytes));
  const first = await stageLocalRuntime(setup.options);
  assert.deepEqual(readFileSync(setup.cache), setup.bytes);
  const payload = decodeServerArtifact(setup.artifact);
  const source = payload.files.find(file => file.path === "src/server.ts")!;
  source.data = Buffer.concat([Buffer.from(source.data, "base64"), Buffer.from("\n// Second build\n")]).toString("base64");
  const { contentId: _previous, ...identity } = { ...payload.build, sourceDigest: digest(stable(payload.files)) };
  payload.build = { ...identity, contentId: digest(stable(identity)) };
  const bytes = gzipSync(JSON.stringify(payload));
  const second = await stageLocalRuntime({ ...setup.options, artifact: { build: payload.build, bytes, sha256: digest(bytes) } });
  assert.notEqual(second.root, first.root);
  assert.equal(fetch.mock.callCount(), 1);
});

test("local Node selection keeps an active version or chooses a cached variant", t => {
  const setup = fixture(t);
  const options = { installRoot: setup.root };
  const platform = "darwin-arm64";
  const previous = process.env.PI_SERVER_NODE_VERSION;
  t.after(() => {
    if (previous === undefined) delete process.env.PI_SERVER_NODE_VERSION;
    else process.env.PI_SERVER_NODE_VERSION = previous;
  });
  delete process.env.PI_SERVER_NODE_VERSION;
  assert.equal(selectLocalNodeVersion(platform, BUNDLED_NODE_VERSIONS, options), "24.14.1");
  const node22 = nodeDistribution(platform, "22.22.2");
  writeFileSync(join(setup.root, `${node22.directory}-${node22.archiveSha256}.tar.gz`), "selection hint");
  assert.equal(selectLocalNodeVersion(platform, BUNDLED_NODE_VERSIONS, options), "22.22.2");
  assert.equal(selectLocalNodeVersion(platform, BUNDLED_NODE_VERSIONS, options, "24.14.1"), "24.14.1");
  process.env.PI_SERVER_NODE_VERSION = "22.22.2";
  assert.equal(selectLocalNodeVersion(platform, BUNDLED_NODE_VERSIONS, options, "24.14.1"), "22.22.2");
  process.env.PI_SERVER_NODE_VERSION = "22.19.0";
  assert.equal(selectLocalNodeVersion(platform, ["24.14.1"], options), "22.19.0");
  process.env.PI_SERVER_NODE_VERSION = "22.18.0";
  assert.throws(() => selectLocalNodeVersion(platform, ["24.14.1"], options), /Unsupported PI_SERVER_NODE_VERSION/);
});

for (const state of ["corrupt", "oversized", "symlink"] as const) {
  test(`local staging downloads the pin when its cached Node archive is ${state}`, async t => {
    const setup = localNodeArchiveFixture(t);
    const untrusted = Buffer.from("invalid archive");
    if (state === "symlink") {
      const target = join(setup.home, "linked-archive");
      writeFileSync(target, setup.bytes);
      symlinkSync(target, setup.cache);
    } else {
      writeFileSync(setup.cache, untrusted);
      if (state === "oversized") truncateSync(setup.cache, MAX_DOWNLOAD_BYTES + 1);
    }
    const fetch = t.mock.method(globalThis, "fetch", async (url: string | URL | Request, options?: RequestInit) => {
      assert.equal(url, setup.distribution.url);
      assert.equal(options?.redirect, "error");
      assert.ok(options?.signal instanceof AbortSignal);
      const work = readdirSync(setup.root).find(name => name.startsWith(".stage-"));
      assert.ok(work);
      assert.equal(existsSync(join(setup.root, work, "node.archive")), false);
      return new Response(setup.bytes);
    });
    const phases: string[] = [];
    const runtime = await stageLocalRuntime({ ...setup.options, onProgress: phase => phases.push(phase) });
    assert.deepEqual(readStagedRuntime(runtime.manifestPath), runtime);
    assert.equal(fetch.mock.callCount(), 1);
    assert.equal(phases.filter(phase => phase === "node-download").length, 1);
    if (state === "corrupt") assert.deepEqual(readFileSync(setup.cache), untrusted);
  });
}

test("local staging still refuses an unverified Node download after a corrupt cache hit", async t => {
  const setup = localNodeArchiveFixture(t);
  writeFileSync(setup.cache, "bad cache");
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response("bad download"));
  await assert.rejects(stageLocalRuntime(setup.options), /Runtime download: integrity mismatch/);
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(existsSync(setup.trace), false);
  assert.equal(readFileSync(setup.cache, "utf8"), "bad cache");
  assert.deepEqual(readdirSync(setup.root).filter(name => name.startsWith(".stage-")), []);
});

test("local staging still verifies the Node executable from a pinned cached archive", async t => {
  const setup = localNodeArchiveFixture(t);
  writeFileSync(setup.cache, setup.bytes);
  setup.pins.executableSha256 = setup.distribution.executableSha256;
  const fetch = t.mock.method(globalThis, "fetch", async () => { throw new Error("unexpected Node download"); });
  await assert.rejects(stageLocalRuntime(setup.options), /Node executable integrity mismatch/);
  assert.equal(fetch.mock.callCount(), 0);
  assert.equal(existsSync(setup.trace), false);
  assert.deepEqual(readdirSync(setup.root).filter(name => name.startsWith(".stage-")), []);
});

test("first install and same-build connectors publish once, isolate imports, and reject corrupted cache", async (t) => {
  const setup = fixture(t);
  mkdirSync(join(setup.home, ".pi/agent/packages"), { recursive: true });
  const untouched = new Map<string, Buffer>();
  for (const [path, data] of [[".pi/remote-server.json", "invalid registration stays untouched"], [".pi/agent/auth.json", "synthetic auth bytes"], [".pi/agent/settings.json", "synthetic settings bytes"], [".pi/agent/packages/package.txt", "installed package bytes"]]) {
    const full = join(setup.home, path!); const bytes = Buffer.from(data!); writeFileSync(full, bytes); untouched.set(full, bytes);
  }
  const outcomes = await Promise.all([setup.install(setup.work("one")), setup.install(setup.work("two"))]);
  for (const result of outcomes) assert.equal(result.exitCode, 0, result.stderr);
  const runtime = JSON.parse(outcomes[0]!.stdout);
  assert.deepEqual(JSON.parse(outcomes[1]!.stdout), runtime);
  assert.deepEqual(readStagedRuntime(runtime.manifestPath), runtime);
  assert.equal(readFileSync(setup.trace, "utf8"), "install\n");
  assert.equal(existsSync(join(setup.home, ".pi/agent/server")), false);
  for (const [path, bytes] of untouched) assert.deepEqual(readFileSync(path), bytes);
  assert.deepEqual(readdirSync(join(setup.root, "locks")), []);
  const sdk = join(runtime.root, "node_modules/@earendil-works/pi-coding-agent/index.js");
  chmodSync(sdk, 0o600); writeFileSync(sdk, "corrupt cached SDK");
  const corrupted = await setup.install(setup.work("three"));
  assert.notEqual(corrupted.exitCode, 0);
  assert.match(corrupted.stderr, /corrupt cache.*integrity/);
  assert.equal(readFileSync(sdk, "utf8"), "corrupt cached SDK", "staging does not repair or overwrite a published build");
});

for (const scenario of ["transient lock", "long-lived lock", "executed image lock", "persistent denial", "cancellation", "occupied target"] as const) {
  test(`release publication handles ${scenario === "executed image lock" ? "an" : "a"} ${scenario} after sealing`, async t => {
    const setup = fixture(t);
    const work = setup.work("publication");
    const release = join(setup.root, "releases", setup.artifact.build.contentId);
    const candidate = join(work, "release");
    const trace = join(work, "rename-attempts");
    const hook = join(work, "rename-lock.mjs");
    writeFileSync(hook, `import fs from 'node:fs';
import childProcess from 'node:child_process';
import timers from 'node:timers/promises';
import { syncBuiltinESMExports } from 'node:module';
const rename = fs.renameSync;
const spawn = childProcess.spawnSync;
const scenario = ${JSON.stringify(scenario)};
let candidateImageUsed = false;
let publicationWait = 0;
let attempts = 0;
// Simulate a handle on the executed image that outlives the old retry window.
childProcess.spawnSync = function(command, ...args) {
  if (command === ${JSON.stringify(join(candidate, setup.nodePath))}) candidateImageUsed = true;
  return spawn.call(this, command, ...args);
};
const delay = timers.setTimeout;
timers.setTimeout = function(ms, ...args) {
  if (!attempts || scenario !== 'long-lived lock') return delay.call(this, ms, ...args);
  publicationWait += ms;
  return Promise.resolve();
};
let sealed;
fs.renameSync = function(from, to) {
  if (from !== ${JSON.stringify(candidate)} || to !== ${JSON.stringify(release)}) return rename.call(this, from, to);
  const stat = fs.lstatSync(from);
  const identity = [stat.dev, stat.ino, fs.readFileSync(${JSON.stringify(join(candidate, "integrity.json"))}, 'utf8')].join(':');
  if (sealed !== undefined && identity !== sealed) throw new Error('candidate changed during publication');
  sealed = identity;
  if (!fs.existsSync(${JSON.stringify(join(setup.root, "locks", setup.artifact.build.contentId, "owner.json"))})) throw new Error('publication without the build lock');
  fs.appendFileSync(${JSON.stringify(trace)}, 'rename\\n');
  attempts++;
  switch (scenario) {
    case 'transient lock': if (attempts > 2) return rename.call(this, from, to); break;
    case 'long-lived lock': if (publicationWait >= 2_000) return rename.call(this, from, to); break;
    case 'executed image lock': if (!candidateImageUsed) return rename.call(this, from, to); break;
    case 'cancellation': fs.writeFileSync(${JSON.stringify(join(work, "cancel"))}, ''); break;
    case 'occupied target': fs.mkdirSync(to); break;
  }
  throw Object.assign(new Error('fixture publication lock'), { code: 'EPERM' });
};
syncBuiltinESMExports();`);
    const result = await execute(join(work, setup.nodePath), ["--import", pathToFileURL(hook).href, join(work, "installer.ts"),
      work, setup.root, setup.artifact.sha256, "online", setup.artifact.build.contentId, "--caller-cleans"],
    { HOME: setup.home, PATH: process.env.PATH, SystemRoot: process.env.SystemRoot });
    const attempts = readFileSync(trace, "utf8").trim().split("\n").length;
    if (scenario === "transient lock" || scenario === "long-lived lock" || scenario === "executed image lock") {
      assert.equal(result.exitCode, 0, result.stderr);
      if (scenario === "transient lock") assert.equal(attempts, 3);
      if (scenario === "long-lived lock") assert.ok(attempts > 6 && attempts <= 8, `publication attempts: ${attempts}`);
      if (scenario === "executed image lock") {
        assert.equal(attempts, 1);
        assert.equal(digest(readFileSync(join(release, setup.nodePath))), digest(readFileSync(join(work, setup.nodePath))));
      }
      assert.equal(JSON.parse(result.stdout).root, release);
      const verified = await setup.install(setup.work("verify"), undefined, "reuse-only");
      assert.equal(verified.exitCode, 0, verified.stderr);
      assert.deepEqual(JSON.parse(verified.stdout), JSON.parse(result.stdout));
    } else {
      assert.equal(result.exitCode, 1);
      assert.equal(result.stdout, "");
      if (scenario === "persistent denial") {
        assert.match(result.stderr, /Runtime staging permission:.*fixture publication lock/);
        assert.ok(attempts > 1 && attempts <= 8, `publication attempts: ${attempts}`);
      } else {
        assert.match(result.stderr, scenario === "cancellation" ? /installation cancelled/ : /publication target already exists/);
        assert.equal(attempts, 1);
      }
      if (scenario === "occupied target") assert.deepEqual(readdirSync(release), []);
      else assert.equal(existsSync(release), false);
    }
    assert.equal(existsSync(candidate), false);
    assert.deepEqual(readdirSync(join(setup.root, "locks")), []);
    assert.equal(readFileSync(setup.trace, "utf8"), "install\n");
  });
}

test("installer rejects a runtime whose Node version differs from its artifact", async t => {
  const setup = fixture(t);
  const result = await setup.install(setup.work("wrong-node", { nodeVersion: "22.0.0" }));
  assert.notEqual(result.exitCode, 0);
  assert.match(result.stderr, /Node version mismatch/);
  assert.equal(existsSync(join(setup.root, "releases", setup.artifact.build.contentId)), false);
});

for (const scenario of ["a long caller scratch lock", "persistent caller scratch denial", "a replaced caller scratch directory",
  "a caller scratch error after the primary failure", "cancellation during caller scratch cleanup"] as const) {
  test(`release publication handles ${scenario}`, async t => {
    const setup = fixture(t);
    const installed = await setup.install(setup.work("seed"));
    assert.equal(installed.exitCode, 0, installed.stderr);
    const runtime = JSON.parse(installed.stdout);
    const unrelated = join(setup.root, ".stage-unrelated");
    const displaced = join(setup.root, "displaced");
    mkdirSync(unrelated);
    writeFileSync(join(unrelated, "keep"), "unrelated");

    const primary = new Error("fixture staging failed before launching the installer");
    const cancellation = new Error("fixture staging cancelled");
    const denied = Object.assign(new Error("fixture EPERM removing private stage"), { code: "EPERM" });
    const controller = new AbortController();
    const warning = t.mock.method(process, "emitWarning", () => {});
    const remove = fs.rmSync;
    let work: string | undefined;
    let attempts = 0;
    let waited = 0;
    let staged = 0;
    const removeMock = t.mock.method(fs, "rmSync", (...[path, options]: Parameters<typeof remove>) => {
      if (path !== work) return remove(path, options);
      attempts++;
      if (scenario === "a long caller scratch lock" && waited >= 2_000 ||
          scenario === "cancellation during caller scratch cleanup" && attempts > 1) return remove(path, options);
      throw denied;
    });
    const waitMock = t.mock.method(timers, "setTimeout", async (ms: number) => {
      waited += ms;
      if (scenario === "a replaced caller scratch directory" && attempts === 1) {
        renameSync(work!, displaced);
        mkdirSync(work!);
        writeFileSync(join(work!, "keep"), "replacement");
      }
      if (scenario === "cancellation during caller scratch cleanup") controller.abort(cancellation);
    });
    syncBuiltinESMExports();
    t.after(() => {
      removeMock.mock.restore();
      waitMock.mock.restore();
      syncBuiltinESMExports();
    });
    const result = stageLocalRuntime({ artifact: setup.artifact, installRoot: setup.root, offline: true,
      signal: controller.signal, onProgress: phase => {
        if (phase === "verifying") {
          const stage = readdirSync(setup.root).find(name => name.startsWith(".stage-") && name !== ".stage-unrelated");
          assert.ok(stage);
          work = join(setup.root, stage);
          if (scenario === "a caller scratch error after the primary failure") throw primary;
        }
        if (phase === "staged") staged++;
      } });
    if (scenario === "persistent caller scratch denial") {
      await assert.rejects(result, /fixture EPERM removing private stage/);
      assert.ok(attempts > 1 && attempts <= 8, `removal attempts: ${attempts}`);
      assert.ok(existsSync(work!));
    } else if (scenario === "a caller scratch error after the primary failure") {
      await assert.rejects(result, error => error === primary);
      assert.match(String(warning.mock.calls[0]?.arguments[0]), /fixture EPERM removing private stage/);
    } else if (scenario === "cancellation during caller scratch cleanup") {
      await assert.rejects(result, error => error === cancellation);
      assert.equal(existsSync(work!), false);
    } else {
      assert.deepEqual(await result, runtime);
      if (scenario === "a long caller scratch lock") {
        assert.ok(attempts > 1 && waited >= 2_000);
        assert.equal(existsSync(work!), false);
      } else {
        assert.equal(attempts, 1);
        assert.ok(existsSync(displaced));
        assert.equal(readFileSync(join(work!, "keep"), "utf8"), "replacement");
      }
    }
    assert.equal(staged, scenario === "a caller scratch error after the primary failure" ? 0 : 1);
    assert.equal(readFileSync(join(unrelated, "keep"), "utf8"), "unrelated");
    assert.deepEqual(readStagedRuntime(runtime.manifestPath), runtime);
    assert.deepEqual(readdirSync(join(setup.root, "releases")), [setup.artifact.build.contentId]);
    assert.deepEqual(readdirSync(join(setup.root, "locks")), []);
    assert.equal(readFileSync(setup.trace, "utf8"), "install\n");
  });
}

test("a cleanup error during cancellation cannot strand the installer's build lock", async t => {
  const setup = fixture(t);
  const work = setup.work("interrupted-cleanup");
  const hook = join(work, "busy-directory.mjs");
  writeFileSync(hook, `import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const remove = fs.rmSync;
fs.rmSync = function(path, ...args) {
  if (path === ${JSON.stringify(join(work, "release"))}) throw new Error('EBUSY: candidate still open');
  return remove.call(this, path, ...args);
};
syncBuiltinESMExports();`);
  writeFileSync(join(work, setup.npmPath),
    `require('node:fs').writeFileSync(${JSON.stringify(join(work, "cancel"))}, '');`);
  const result = await execute(join(work, setup.nodePath), ["--import", pathToFileURL(hook).href, join(work, "installer.ts"),
    work, setup.root, setup.artifact.sha256, "online", setup.artifact.build.contentId, "--caller-cleans"],
    { HOME: setup.home, PATH: process.env.PATH, SystemRoot: process.env.SystemRoot });
  assert.notEqual(result.exitCode, 0);
  assert.match(result.stderr, /installation cancelled/);
  assert.match(result.stderr, /EBUSY: candidate still open/);
  assert.deepEqual(readdirSync(join(setup.root, "locks")), []);
  assert.equal(existsSync(join(setup.root, "releases", setup.artifact.build.contentId)), false);
  const retry = await setup.install(setup.work("retry"));
  assert.equal(retry.exitCode, 0, retry.stderr);
});

test("cancelled install removes only its candidate and releases its owner lock", async (t) => {
  const setup = fixture(t);
  const path = setup.work("cancelled"); writeFileSync(join(path, "cancel"), "");
  const result = await setup.install(path);
  assert.notEqual(result.exitCode, 0); assert.match(result.stderr, /cancelled/);
  assert.equal(existsSync(join(setup.root, "releases", setup.artifact.build.contentId)), false);
});

test("an old live-owner lock survives a waiting connector's cancellation", { timeout: 15_000 }, async (t) => {
  const setup = fixture(t);
  const lock = join(setup.root, "locks", setup.artifact.build.contentId);
  mkdirSync(lock, { recursive: true });
  const owner = JSON.stringify({ pid: process.pid, work: "another connector" });
  writeFileSync(join(lock, "owner.json"), owner);
  utimesSync(lock, new Date(0), new Date(0));
  const work = setup.work("waiter");
  const result = await setup.install(work, (text) => { if (text.includes("Waiting for runtime build owner")) writeFileSync(join(work, "cancel"), ""); });
  assert.notEqual(result.exitCode, 0);
  assert.match(result.stderr, /installation cancelled/);
  assert.equal(readFileSync(join(lock, "owner.json"), "utf8"), owner);
  assert.equal(existsSync(work), false);
  assert.equal(existsSync(setup.trace), false);
});

test("stage refuses corrupt artifacts, explicit opt-out, and platform mismatch before creating directories", async (t) => {
  const setup = fixture(t);
  let commands = 0;
  const run: RunRemote = async () => { commands++; return { exitCode: 0, stdout: `${setup.home}\nLinux\nx86_64\n/explicit/launcher\nabsent\n`, stderr: "" }; };
  await assert.rejects(stageRuntime({ run, artifact: { ...setup.artifact, sha256: "bad" } }), /integrity/);
  assert.equal(commands, 0);
  await assert.rejects(stageRuntime({ run, artifact: setup.artifact }), /opts out/);
  assert.equal(commands, 1);
  await assert.rejects(stageRuntime({ run: async () => ({ exitCode: 0, stdout: `${setup.home}\nLinux\ns390x\n\nabsent\n`, stderr: "" }), artifact: setup.artifact }), /unsupported platform/);
  assert.deepEqual(readdirSync(setup.root), []);
});

for (const response of ["success", "lost", "timeout"] as const) {
test(`stage ${response} response after scratch creation cleans only its owned directory`, async (t) => {
  const setup = fixture(t);
  const published = join(setup.root, "releases", "existing-build");
  mkdirSync(published, { recursive: true });
  writeFileSync(join(published, "keep"), "shared release");
  const controller = new AbortController();
  const run: RunRemote = async (command, input) => {
    const result = await execute("/bin/sh", ["-c", command], { HOME: setup.home, PATH: process.env.PATH }, input);
    if (command.startsWith("set -eu; umask 077;")) {
      if (response === "timeout") return { ...result, timedOut: true };
      controller.abort();
      if (response === "lost") throw new DOMException("setup response lost", "AbortError");
    }
    return result;
  };
  await assert.rejects(stageRuntime({ run, artifact: setup.artifact, installRoot: setup.root, signal: controller.signal }), response === "timeout" ? /staging setup/ : { name: "AbortError" });
  assert.deepEqual(readdirSync(setup.root), ["releases"]);
  assert.equal(readFileSync(join(published, "keep"), "utf8"), "shared release");
});
}

test("stage rejects a symlink install root before downloading or writing through it", async (t) => {
  const setup = fixture(t);
  const foreign = join(setup.home, "foreign"); mkdirSync(foreign);
  const linked = join(setup.home, "linked"); symlinkSync(foreign, linked);
  const run: RunRemote = (command, input) => execute("/bin/sh", ["-c", command], { HOME: setup.home, PATH: process.env.PATH }, input);
  await assert.rejects(stageRuntime({ run, artifact: setup.artifact, installRoot: linked }), /staging setup.*permission.*symlink/);
  assert.deepEqual(readdirSync(foreign), []);
});

test("real private Node and locked SDK install through client-download fallback without touching the agent", { skip: process.env.PI_TEST_PRIVATE_RUNTIME_NETWORK !== "1", timeout: 600_000 }, async (t) => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "pi-install-network-")));
  t.after(() => { unseal(home); rmSync(home, { recursive: true, force: true }); });
  mkdirSync(join(home, ".pi/agent/packages"), { recursive: true });
  const originals = ["auth.json", "settings.json", "packages/installed.txt"].map((name) => { const path = join(home, ".pi/agent", name); writeFileSync(path, `synthetic ${name}`); return [path, readFileSync(path)] as const; });
  const phases: string[] = [];
  const downloadCache = process.env.PI_TEST_PRIVATE_RUNTIME_DOWNLOADS;
  if (downloadCache) t.mock.method(globalThis, "fetch", async (url: string | URL | Request) => new Response(readFileSync(join(downloadCache, digest(String(url))))));
  const run: RunRemote = (command, input) => {
    // Model a target with no outbound network, while preserving the real shell/upload/installer execution.
    if (command.startsWith("curl ")) return Promise.resolve({ exitCode: 7, stdout: "", stderr: "forced remote download failure" });
    if (/ online '[a-f0-9]{64}'$/.test(command)) return Promise.resolve({ exitCode: 75, stdout: "", stderr: "forced remote registry download failure" });
    return execute("/bin/sh", ["-c", command], { HOME: home, PATH: process.env.PATH }, input);
  };
  const artifact = createServerArtifact({ platform: `${process.platform}-${process.arch}` as RuntimePlatform });
  const runtime = await stageRuntime({ run, artifact, onProgress: (phase) => { phases.push(phase); console.log(`private-runtime integration: ${phase}`); } });
  assert.ok(phases.includes("node-upload")); assert.ok(phases.includes("dependencies-upload"));
  assert.deepEqual(readStagedRuntime(runtime.manifestPath), runtime);
  const version = await execute(runtime.node, ["--version"], { HOME: home });
  assert.equal(version.stdout.trim(), "v24.14.1");
  for (const [path, bytes] of originals) assert.deepEqual(readFileSync(path), bytes);
  assert.equal(existsSync(join(home, ".pi/remote-server.json")), false);
  assert.equal(existsSync(join(home, ".pi/agent/server")), false);
  assert.deepEqual(await stageRuntime({ run, artifact }), runtime, "a real sealed Node/npm/SDK release must pass integrity validation on reuse");
});
