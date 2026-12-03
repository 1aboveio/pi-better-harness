import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const platform = "win32-x64";
assert.equal(`${process.platform}-${process.arch}`, platform);
const packs = resolve(process.argv[2]);
const readJson = path => JSON.parse(readFileSync(path, "utf8"));
const pins = readJson(new URL("../packages/pi-better-harness/package.json", import.meta.url)).dependencies;
const consumers = ["pi-better-subagents", "pi-better-background-tasks"];
const staging = mkdtempSync(join(tmpdir(), "pi Windows runtime "));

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

  const format = join(modules, consumers[0], "runtime-client/scripts/private-runtime/format.mjs");
  const { digest, nodeDistribution, PINNED_NODE_VERSION } = await import(pathToFileURL(format));
  const distribution = nodeDistribution(platform);
  const response = await fetch(distribution.url, { signal: AbortSignal.timeout(120_000) });
  assert.equal(response.status, 200);
  const zip = Buffer.from(await response.arrayBuffer());
  assert.equal(digest(zip), distribution.archiveSha256);
  const archive = join(staging, "node.zip");
  writeFileSync(archive, zip);
  execFileSync("tar.exe", ["-xf", archive, distribution.executable], { cwd: staging });
  const node = join(staging, distribution.executable);
  assert.equal(digest(readFileSync(node)), distribution.executableSha256);
  const version = execFileSync(node, ["--version"], { encoding: "utf8" }).trim();
  assert.equal(version, `v${PINNED_NODE_VERSION}`);
  console.log(`Verified Node ZIP and node.exe checksums. node.exe --version returned ${version}.`);
} finally {
  rmSync(staging, { recursive: true, force: true });
}
