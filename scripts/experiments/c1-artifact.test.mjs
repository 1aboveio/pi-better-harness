import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createServerArtifact, decodeServerArchive } from "../../packages/pi-better-server/src/startup/artifact.ts";
import { digest, nodeDistribution } from "../../packages/pi-better-server/scripts/private-runtime/format.ts";
import { buildArtifact, stageArtifact } from "./c1-artifact.mjs";

const platform = "win32-x64";
const server = new URL("../../packages/pi-better-server/", import.meta.url);
const lockPath = "scripts/private-runtime/package-lock.json";
const koffi = "node_modules/@koromix/koffi-win32-x64/win32_x64/koffi.node";
const tui = "node_modules/@earendil-works/pi-tui/native/win32/prebuilds/win32-x64/win32-platform.node";
const cli = fileURLToPath(new URL("./c1-artifact.mjs", import.meta.url));
const isWindows = process.platform === "win32";

function sandbox(t) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "pi c1 artifact ")));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  return root;
}

function put(root, path, data) {
  const full = join(root, path);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, data);
}

function relocatedVerifier(root) {
  const script = "scripts/experiments/c1-artifact.mjs";
  put(root, script, readFileSync(cli));
  for (const path of ["src/startup/artifact.ts", "scripts/private-runtime/format.ts", "scripts/private-runtime/package.json", lockPath, "package.json"]) {
    put(root, `packages/pi-better-server/${path}`, readFileSync(new URL(path, server)));
  }
  return join(root, script);
}

function strictInput(parent, name, reverse = false) {
  const fixture = join(parent, "source");
  put(fixture, "package.json", readFileSync(new URL("package.json", server)));
  for (const path of [lockPath, "scripts/private-runtime/package.json"]) put(fixture, path, readFileSync(new URL(path, server)));
  for (const path of ["src/cli.ts", "src/server.ts", "scripts/private-runtime/format.ts", "scripts/private-runtime/installer.ts"]) {
    put(fixture, path, "// inert fixture\n");
  }
  const { bytes, build } = createServerArtifact({ platform, packageDir: fixture });
  const lock = JSON.parse(readFileSync(join(fixture, lockPath)));
  const installed = Object.entries(lock.packages).filter(([path, pin]) => path && (!pin.os || pin.os.includes("win32")));
  const pe = Buffer.alloc(70);
  pe.write("MZ");
  pe.writeUInt32LE(64, 60);
  pe.writeUInt32LE(0x4550, 64);
  pe.writeUInt16LE(0x8664, 68);
  const files = [
    ...decodeServerArchive(bytes).files.map(({ path, data }) => [path, Buffer.from(data, "base64")]),
    ...installed.map(([path, pin]) => [`${path}/package.json`, JSON.stringify({ version: pin.version })]),
    ["node_modules/.package-lock.json", JSON.stringify({ lockfileVersion: 3, packages: Object.fromEntries(installed) })],
    [koffi, pe], [tui, pe],
    ["managed-build.json", JSON.stringify(build)],
  ];
  const root = join(parent, name);
  const integrity = {};
  if (reverse) files.reverse();
  for (const [path, data] of files) {
    put(root, path, data);
    if (reverse) utimesSync(join(root, path), new Date(0), new Date(0));
    integrity[path] = `0:${digest(data)}`;
  }
  put(root, "integrity.json", JSON.stringify(integrity));
  put(root, "artifact.gz", bytes);
  put(root, "runtime.json", JSON.stringify({ build, root }));
  return root;
}

test("build has a reproducible digest and stage CLI publishes only the closure", t => {
  const root = sandbox(t);
  const first = join(root, "artifact one");
  const second = join(root, "artifact two");
  const input = strictInput(root, "input one");
  const verifier = relocatedVerifier(join(root, "public fixture"));
  const pin = isWindows && process.arch === "x64"
    ? execFileSync(process.execPath, [verifier, "build", input, first], { encoding: "utf8" }).trim().split(/\r?\n/).at(-1)
    : buildArtifact(input, first);
  assert.match(pin, /^[a-f0-9]{64}$/);
  assert.equal(buildArtifact(strictInput(root, "input two", true), second), pin);
  const manifest = readFileSync(join(first, "manifest.json"));
  assert.equal(digest(manifest), pin);
  assert.deepEqual(readFileSync(join(second, "manifest.json")), manifest);
  const parsed = JSON.parse(manifest);
  assert.equal(parsed.node.executableSha256, nodeDistribution(platform).executableSha256);
  assert.equal(parsed.node.version, parsed.build.nodeVersion);

  const destination = join(root, "staged runtime");
  const staged = execFileSync(process.execPath, [verifier, "stage", first, pin, destination], { encoding: "utf8" });
  assert.equal(staged.trim(), destination);
  assert.deepEqual(readdirSync(destination).sort(), ["managed-build.json", "node_modules", "package.json", "scripts", "src"]);
  for (const [path, expected] of Object.entries(parsed.entries)) {
    if (expected !== null) assert.equal(digest(readFileSync(join(destination, path))), expected, path);
  }
  assert.throws(() => stageArtifact(first, pin, destination), /destination already exists/);
  assert.throws(() => stageArtifact(first, pin, join(first, "nested")), /outside the input tree/);
  assert.equal(readdirSync(root).some(name => name.startsWith(".c1-")), false);
});

test("stage refuses corrupt manifests, altered trees, and links before publishing", t => {
  const root = sandbox(t);
  const artifact = join(root, "artifact");
  const pin = buildArtifact(strictInput(root, "input"), artifact);
  const dest = join(root, "dest");
  const refuse = (message, expected = pin, from = artifact) => {
    assert.throws(() => stageArtifact(from, expected, dest), message);
    assert.equal(existsSync(dest), false);
    assert.equal(readdirSync(root).some(name => name.startsWith(".c1-")), false);
  };
  refuse(/manifest SHA-256 mismatch/, "0".repeat(64));
  refuse(/Expected a lowercase manifest SHA-256 pin/, "bogus");
  const manifest = readFileSync(join(artifact, "manifest.json"));
  const changed = Buffer.concat([manifest, Buffer.from(" ")]);
  put(artifact, "manifest.json", changed);
  refuse(/manifest SHA-256 mismatch/);
  refuse(/tree differs/, digest(changed));
  put(artifact, "manifest.json", manifest);

  put(artifact, "src/extra.ts", "extra");
  refuse(/tree differs/);
  rmSync(join(artifact, "src/extra.ts"));
  mkdirSync(join(artifact, "src/extra"));
  refuse(/tree differs/);
  rmSync(join(artifact, "src/extra"), { recursive: true });
  mkdirSync(join(artifact, "node"));
  refuse(/Unexpected C1 closure root entries/);
  rmSync(join(artifact, "node"), { recursive: true });

  const addon = readFileSync(join(artifact, koffi));
  const wrongMachine = Buffer.from(addon);
  wrongMachine.writeUInt16LE(0x14c, 68);
  put(artifact, koffi, wrongMachine);
  refuse(/Expected a Windows x64 PE native resource/);
  put(artifact, koffi, Buffer.concat([addon, Buffer.from("tamper")]));
  refuse(/tree differs/);
  put(artifact, koffi, addon);
  rmSync(join(artifact, tui));
  refuse(/Missing C1 closure file/);
  put(artifact, tui, addon);

  const linked = join(root, "linked");
  symlinkSync(artifact, linked, isWindows ? "junction" : "dir");
  refuse(/link|reparse/i, pin, linked);
  symlinkSync(root, join(artifact, "src/link"), isWindows ? "junction" : "dir");
  refuse(/link|reparse/i);
  rmSync(join(artifact, "src/link"));
  linkSync(join(artifact, "src/cli.ts"), join(artifact, "src/hardlink"));
  refuse(/link/i);
});

test("build rejects drift from the strict runtime inventory and separate Node pin", t => {
  const root = sandbox(t);
  const input = strictInput(root, "input");
  const output = join(root, "artifact");
  const addon = readFileSync(join(input, koffi));
  put(input, koffi, Buffer.concat([addon, Buffer.from("tamper")]));
  assert.throws(() => buildArtifact(input, output), /Strict runtime integrity mismatch/);
  put(input, koffi, addon);
  put(input, "src/cli.ts", "// tamper\n");
  assert.throws(() => buildArtifact(input, output), /Strict runtime source mismatch/);
  put(input, "src/cli.ts", "// inert fixture\n");
  put(input, "node/node.exe", "inert wrong executable");
  assert.throws(() => buildArtifact(input, output), /Strict runtime Node executable pin mismatch/);
  assert.equal(existsSync(output), false);
});
