import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { userInfo } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const platform = "win32-x64";
assert.equal(`${process.platform}-${process.arch}`, platform);
const packs = resolve(process.argv[2]);
const readJson = path => JSON.parse(readFileSync(path, "utf8"));
const pins = readJson(new URL("../packages/pi-better-harness/package.json", import.meta.url)).dependencies;
const consumers = ["pi-better-subagents", "pi-better-background-tasks"];
const profile = userInfo();
assert.match(profile.homedir, /Pi Runtime Test/i);
const groups = execFileSync("whoami.exe", ["/groups", "/fo", "csv"], { encoding: "utf8" });
assert.doesNotMatch(groups, /S-1-5-32-544/);
console.log(`Verifying installed packages as ordinary user ${profile.username} under ${profile.homedir}`);
const staging = mkdtempSync(join(profile.homedir, "pi Windows runtime "));

try {
  const modules = join(staging, "node_modules");
  for (const name of ["pi-better-server", ...consumers]) {
    const target = join(modules, name);
    mkdirSync(target, { recursive: true });
    const tarball = `${name}-${pins[name]}.tgz`;
    execFileSync("tar.exe", ["-xf", join(packs, tarball), "--strip-components=1", "-C", target]);
    const pkg = readJson(join(target, "package.json"));
    assert.equal(pkg.name, name);
    assert.equal(pkg.version, pins[name]);
    if (consumers.includes(name)) assert.equal(pkg.dependencies["pi-better-server"], pins["pi-better-server"]);
    console.log(`Verified ${tarball}`);
  }

  for (const name of consumers) {
    const client = join(modules, name, "runtime-client");
    const manifest = readJson(join(client, "artifacts", `${platform}.json`));
    const require = createRequire(join(client, "src/runtime/client.mjs"));
    const bytes = readFileSync(require.resolve(`pi-better-server/runtime-artifacts/${platform}.gz`));
    const { decodeServerArtifact } = await import(pathToFileURL(join(client, "src/startup/artifact.mjs")));
    const { build } = decodeServerArtifact({ ...manifest, bytes });
    assert.equal(build.platform, platform);
    assert.equal(build.serverVersion, pins["pi-better-server"]);
    console.log(`${name}: ${platform} archive sha256=${manifest.sha256} contentId=${build.contentId} SDK=${build.piSdkVersion}`);

    const damaged = Buffer.from(bytes);
    damaged[0] ^= 1;
    assert.throws(() => decodeServerArtifact({ ...manifest, bytes: damaged }), /compressed integrity mismatch/);

    const { ensureRuntime } = await import(pathToFileURL(join(client, "src/runtime/client.mjs")));
    await assert.rejects(ensureRuntime({ agentDir: staging }), error => {
      assert.match(error.message, /does not support managed Subagents and Background Tasks on win32-x64/);
      assert.ok(error.message.includes("https://github.com/1aboveio/pi-better-harness/issues/917"));
      assert.doesNotMatch(error.message, /reinstall/i);
      return true;
    });
  }

  const client = join(modules, consumers[0], "runtime-client");
  const manifest = readJson(join(client, "artifacts", platform + ".json"));
  const artifact = { ...manifest, bytes: readFileSync(join(modules, "pi-better-server", "runtime-artifacts", platform + ".gz")) };
  const { stageLocalRuntime } = await import(pathToFileURL(join(client, "src/startup/stage-local.mjs")));
  const { nodeDistribution, digest } = await import(pathToFileURL(join(client, "scripts/private-runtime/format.mjs")));
  const installRoot = join(staging, "managed runtime");
  const options = { artifact, installRoot };
  await assert.rejects(stageLocalRuntime({ ...options, offline: true }), /Offline cache miss/);
  const runtime = await stageLocalRuntime({ ...options, onProgress: stage => console.log(stage) });
  assert.equal(digest(readFileSync(runtime.node)), nodeDistribution(platform).executableSha256);
  const version = execFileSync(runtime.node, ["--version"], { encoding: "utf8" }).trim();
  assert.equal(version, "v" + manifest.build.nodeVersion);
  assert.deepEqual(readJson(runtime.manifestPath), runtime);
  const cached = { ...options, offline: true };
  const [first, second] = await Promise.all([stageLocalRuntime(cached), stageLocalRuntime(cached)]);
  assert.deepEqual(first, runtime);
  assert.deepEqual(second, runtime);

  const locked = join(installRoot, "locks", manifest.build.contentId);
  mkdirSync(locked);
  const controller = new AbortController();
  await assert.rejects(stageLocalRuntime({ ...cached, signal: controller.signal, onProgress(stage) {
    if (stage === "verifying") setTimeout(() => controller.abort(), 500);
  } }), { name: "AbortError" });
  assert.deepEqual(readdirSync(join(installRoot, "locks")), [manifest.build.contentId]);
  assert.deepEqual(readdirSync(installRoot).filter(name => name.startsWith(".stage-")), []);
  rmSync(locked, { recursive: true });
  const linked = join(staging, "junction");
  symlinkSync(installRoot, linked, "junction");
  await assert.rejects(stageLocalRuntime({ ...cached, installRoot: linked }), /unsafe directory/);
  assert.equal(execFileSync(runtime.node, ["--version"], { encoding: "utf8" }).trim(), version);
  execFileSync(runtime.node, ["--input-type=module", "-e", `import {verifyWindowsService} from "./scripts/verify-windows-runtime-service.mjs";
    await verifyWindowsService(${JSON.stringify(runtime)}, ${JSON.stringify(staging)}, ${JSON.stringify(resolve("exchange"))});`],
    { stdio: "inherit", windowsHide: true, timeout: 100000 });
  const archive = join(runtime.root, "artifact.gz");
  chmodSync(archive, 0o600);
  writeFileSync(archive, "damaged");
  await assert.rejects(stageLocalRuntime(cached));
  console.log(`Verified ${runtime.node} ${version}, isolated SDK/server import, concurrent offline reuse, cancellation, junction and cache integrity checks.`);
} finally {
  rmSync(staging, { recursive: true, force: true });
}
