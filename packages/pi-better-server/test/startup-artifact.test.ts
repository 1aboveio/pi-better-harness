import assert from "node:assert/strict";
import { test } from "node:test";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";
import { createServerArtifact, createServerArchiveParts, decodeServerArtifact, ownPackageDir, readPackagedServerArchive, readStagedRuntime, serverArchiveVariant } from "../src/startup/artifact.ts";
import { BUNDLED_NODE_VERSIONS, NODE_DISTRIBUTIONS, digest, isSupportedManagedNode, stable } from "../scripts/private-runtime/format.ts";
import type { RuntimePlatform } from "../src/startup/managed-types.ts";

test("Pi supplies the extension's TypeBox while the private runtime installs its own", () => {
  const extension = JSON.parse(readFileSync(join(ownPackageDir, "package.json"), "utf8"));
  const runtime = JSON.parse(readFileSync(join(ownPackageDir, "scripts/private-runtime/package.json"), "utf8"));
  const lock = JSON.parse(readFileSync(join(ownPackageDir, "scripts/private-runtime/package-lock.json"), "utf8"));
  assert.equal(extension.dependencies.typebox, undefined);
  assert.equal(extension.peerDependencies.typebox, "*");
  assert.match(runtime.dependencies.typebox, /^\d+\.\d+\.\d+$/);
  assert.equal(lock.packages["node_modules/typebox"].version, runtime.dependencies.typebox);
});

test("the managed artifact locks one version across all Pi SDK packages", () => {
  const root = join(ownPackageDir, "scripts/private-runtime");
  const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const lock = JSON.parse(readFileSync(join(root, "package-lock.json"), "utf8"));
  const pin = manifest.dependencies["@earendil-works/pi-coding-agent"];
  assert.match(pin, /^\d+\.\d+\.\d+$/);
  for (const [name, version] of Object.entries({ ...manifest.dependencies, ...manifest.overrides })) {
    if (!name.startsWith("@earendil-works/pi-")) continue;
    assert.equal(version, pin, name);
    assert.equal(lock.packages[`node_modules/${name}`].version, pin, name);
  }
  for (const [path, pkg] of Object.entries(lock.packages)) {
    if (/(?:^|\/)node_modules\/@earendil-works\/pi-[^/]+$/.test(path)) assert.equal((pkg as { version: string }).version, pin, path);
  }
  assert.equal(createServerArtifact({ platform: "linux-x64" }).build.piSdkVersion, pin);
});

function fixture(t: any) {
  const root = mkdtempSync(join(tmpdir(), "pi-artifact-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "src"));
  writeFileSync(join(root, "src/cli.ts"), "export const cli = true;\n");
  writeFileSync(join(root, "src/server.ts"), "export const server = true;\n");
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "fixture", version: "1.0.0", type: "module" }));
  cpSync(join(ownPackageDir, "scripts/private-runtime"), join(root, "scripts/private-runtime"), { recursive: true });
  return root;
}
test("a server staged directly from source can load all bundled roles", async t => {
  const root = mkdtempSync(join(ownPackageDir, "test", "pi-staged-catalog-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { files } = decodeServerArtifact(createServerArtifact({ platform: "linux-x64" }));
  for (const { path, data } of files) {
    if (!path.startsWith("src/runtime/domain/")) continue;
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), Buffer.from(data, "base64"));
  }
  const store = await import(pathToFileURL(join(root, "src/runtime/domain/catalog/catalog-store.mjs")).href);
  const source = join(ownPackageDir, "../pi-better-subagents/roles");
  const roles = readdirSync(source).filter(file => file.endsWith(".md")).sort();
  assert.ok(roles.includes("role.developer.md"));
  const bundled = store.bundledRolesRoot();
  assert.deepEqual(readdirSync(bundled).sort(), roles);
  for (const name of roles) assert.deepEqual(readFileSync(join(bundled, name)), readFileSync(join(source, name)), name);
});
test("artifact identity tracks unpublished source and target, ignores formatting and unrelated files", (t) => {
  const packageDir = fixture(t);
  const options = { platform: "linux-x64" as const, packageDir };
  const first = createServerArtifact(options);
  writeFileSync(join(packageDir, "package.json"), '{ "version": "1.0.0", "type": "module", "name": "fixture" }');
  writeFileSync(join(packageDir, "private-notes.txt"), "must not ship");
  mkdirSync(join(packageDir, "src/node_modules"));
  writeFileSync(join(packageDir, "src/node_modules/secret"), "must not ship");
  writeFileSync(join(packageDir, "src/.env"), "must not ship");
  writeFileSync(join(packageDir, "src/auth.json"), "must not ship");
  const second = createServerArtifact(options);
  assert.deepEqual(second.bytes, first.bytes);
  assert.notEqual(createServerArtifact({ ...options, platform: "linux-arm64" }).build.contentId, first.build.contentId);
  writeFileSync(join(packageDir, "src/server.ts"), "export const server = 'changed';\n");
  assert.notEqual(createServerArtifact(options).build.contentId, first.build.contentId);
  assert.equal(decodeServerArtifact(first).files.some((f) => f.path.includes("node_modules") || f.path.endsWith(".env") || f.path.endsWith("auth.json")), false);
});
test("packaged Node variants share source and bind the selected version into the build", t => {
  const packageDir = fixture(t);
  const platforms = Object.keys(NODE_DISTRIBUTIONS) as RuntimePlatform[];
  const { source, headers } = createServerArchiveParts(platforms, packageDir, BUNDLED_NODE_VERSIONS);
  const files = new Map([["source.gz", source], ...headers.map(({ build, bytes }) => [`${serverArchiveVariant(build.platform, build.nodeVersion)}.build.gz`, bytes] as const)]);
  const read = (path: string) => files.get(path.split(/[/\\]/).at(-1)!)!;
  assert.deepEqual(headers.map(({ build }) => [build.platform, build.nodeVersion]),
    platforms.flatMap(platform => BUNDLED_NODE_VERSIONS.map(version => [platform, version])));
  assert.equal(new Set(headers.map(({ build }) => build.contentId)).size, headers.length);
  assert.equal(new Set(headers.map(({ build }) => build.sourceDigest)).size, 1);
  for (const { build } of headers) {
    const { platform, nodeVersion } = build;
    const artifact = createServerArtifact({ packageDir, platform, nodeVersion });
    assert.deepEqual(readPackagedServerArchive(packageDir, platform, read, nodeVersion), artifact.bytes);
    assert.deepEqual(decodeServerArtifact(artifact).build, build);
  }
});

test("individual artifacts bind and validate managed Node integrity", t => {
  const packageDir = fixture(t);
  const platform = "linux-x64";
  for (const nodeVersion of ["22.19.0", "22.22.11", "24.21.0", "26.1.0"]) {
    assert.equal(isSupportedManagedNode(nodeVersion), true);
    const nodeIntegrity = { archiveSha256: "a".repeat(64), executableSha256: "b".repeat(64) };
    const candidate = createServerArtifact({ packageDir, platform, nodeVersion, nodeIntegrity });
    assert.deepEqual(decodeServerArtifact(candidate).build.nodeIntegrity, nodeIntegrity);
    assert.equal(decodeServerArtifact(candidate).build.nodeVersion, nodeVersion);
  }
  for (const nodeVersion of ["22.18.9", "23.11.1", "24.0.0-rc.1", "../../22.22.2"]) {
    assert.equal(isSupportedManagedNode(nodeVersion), false);
    assert.throws(() => createServerArtifact({ packageDir, platform, nodeVersion }), /unsupported platform/);
  }
  assert.throws(() => createServerArtifact({ packageDir, platform, nodeVersion: "22.19.0" }), /Missing or invalid managed Node integrity/);
});

test("archive batches preserve empty inputs and validate later headers", t => {
  const packageDir = fixture(t);
  const platform = "linux-x64";
  assert.throws(() => createServerArchiveParts([platform], packageDir, [BUNDLED_NODE_VERSIONS[0], "23.0.0"]), /invalid build metadata/);
  rmSync(join(packageDir, "src/server.ts"));
  const empty = createServerArchiveParts([], packageDir, ["23.0.0"]);
  assert.deepEqual(empty.headers, []);
  assert.deepEqual(createServerArchiveParts([platform], packageDir, []), empty);
  assert.throws(() => createServerArchiveParts([platform], packageDir, ["23.0.0"]), /invalid build metadata/);
  assert.throws(() => createServerArchiveParts([platform], packageDir, [BUNDLED_NODE_VERSIONS[0], "23.0.0"]), /missing src\/server\.ts/);
});

test("archive batches reject dependency locks without official integrity", t => {
  const packageDir = fixture(t);
  const path = join(packageDir, "scripts/private-runtime/package-lock.json");
  const lock = JSON.parse(readFileSync(path, "utf8"));
  lock.packages["node_modules/typebox"].integrity = "invalid";
  writeFileSync(path, JSON.stringify(lock));
  assert.throws(() => createServerArchiveParts(["linux-x64", "win32-x64"], packageDir, BUNDLED_NODE_VERSIONS), /dependency lacks official locked integrity: node_modules\/typebox/);
});

test("artifact rejects symlink source and corrupt compressed data", (t) => {
  const packageDir = fixture(t);
  const artifact = createServerArtifact({ platform: "linux-x64", packageDir });
  artifact.bytes[20] = artifact.bytes[20]! ^ 1;
  assert.throws(() => decodeServerArtifact(artifact), /integrity/);
  symlinkSync("server.ts", join(packageDir, "src/link.ts"));
  assert.throws(() => createServerArtifact({ platform: "linux-x64", packageDir }), /symlink/);
});
test("artifact rejects traversal, duplicate paths, exclusions, collisions, and oversized decoded tables", (t) => {
  const packageDir = fixture(t);
  const artifact = createServerArtifact({ platform: "linux-x64", packageDir });
  for (const path of ["../escape", "/absolute", "src/../../escape", "src/node_modules/x", "src/.env.local", "src/settings.json", "src\\escape", "src/cli.ts", "src/CLI.ts", "src/a:b", "src/NUL.txt", "src/file.", "src"]) {
    const payload = decodeServerArtifact(artifact);
    payload.files.push({ path, data: "eA==" });
    const bytes = gzipSync(JSON.stringify(payload));
    assert.throws(() => decodeServerArtifact({ ...artifact, bytes, sha256: digest(bytes) }), /unsafe|duplicate|collision/);
  }
  const bytes = gzipSync(Buffer.alloc(65 * 1024 * 1024, 32));
  assert.throws(() => decodeServerArtifact({ ...artifact, bytes, sha256: digest(bytes) }), /larger|length|size/i);
});
test("staged manifest must bind its paths to its build and actual manifest location", (t) => {
  const packageDir = fixture(t);
  const { build } = createServerArtifact({ platform: "linux-x64", packageDir });
  const root = join(packageDir, "releases", build.contentId);
  mkdirSync(root, { recursive: true });
  const manifestPath = join(root, "runtime.json");
  const runtime = { format: 1, build, root, installRoot: packageDir, node: join(root, "node/bin/node"), entrypoint: join(root, "src/cli.ts"), manifestPath };
  writeFileSync(manifestPath, stable(runtime));
  assert.deepEqual(readStagedRuntime(manifestPath), runtime);
  writeFileSync(manifestPath, stable({ ...runtime, node: "/foreign/node" }));
  assert.throws(() => readStagedRuntime(manifestPath), /path identity/);
  writeFileSync(manifestPath, stable({ ...runtime, build: { ...build, contentId: "a".repeat(64) } }));
  assert.throws(() => readStagedRuntime(manifestPath), /identity mismatch/);
});
