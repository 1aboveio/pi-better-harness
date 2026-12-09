import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, openSync, closeSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { stageHarnessDependencies } from "../stage-harness-dependencies.mjs";

const [directory, cache] = process.argv.slice(2);
assert.ok(directory && cache, "Usage: node prepare-installed-runtime.mjs NEW_DIRECTORY NPM_CACHE");
const root = resolve(directory);
const checkout = fileURLToPath(new URL("../../", import.meta.url));
const mkdir = path => mkdirSync(path, { mode: 0o700 });
mkdir(root);
for (const name of ["home", "tmp", "pi", "npm", "tarballs"]) mkdir(join(root, name));
const env = { PATH: process.env.PATH, HOME: join(root, "home"), TMPDIR: join(root, "tmp"), TEMP: join(root, "tmp"), TMP: join(root, "tmp"), LC_ALL: "C",
  npm_config_cache: resolve(cache), npm_config_registry: "https://registry.npmjs.org", npm_config_userconfig: join(root, "npmrc"),
  npm_config_globalconfig: join(root, "global-npmrc"), npm_config_ignore_scripts: "true" };
Object.assign(process.env, env);

const report = { commands: [], packages: {} };
const log = (stage, command, args, cwd) => {
  const path = join(root, `${stage}.log`);
  report.commands.push({ stage, command, args, cwd, log: path });
  const fd = openSync(path, "w", 0o600);
  let result;
  try { result = spawnSync(command, args, { cwd, env, stdio: ["ignore", fd, fd], timeout: 120_000 }); }
  finally { closeSync(fd); }
  if (result.status !== 0) throw new Error(`${stage}: ${result.error ?? result.signal ?? `exit ${result.status}`}\n${readFileSync(path, "utf8").slice(-3000)}`);
  return readFileSync(path, "utf8");
};
const npm = (stage, args, cwd = checkout) => log(stage, "npm", args, cwd);
const installArgs = ["install", "--no-audit", "--no-fund", "--prefer-offline", "--fetch-retries=0", "--fetch-timeout=25000"];
const json = path => JSON.parse(readFileSync(path, "utf8"));
const lock = cwd => json(join(cwd, "package-lock.json")).packages;
const server = "pi-better-server", harness = "pi-better-harness";
try {
  report.source = log("source", "git", ["rev-parse", "HEAD"], checkout).trim();
  log("source-diff", "git", ["status", "--short"], checkout);
  log("sync-runtime", process.execPath, ["scripts/sync-runtime-client.mjs"], checkout);
  npm("build-installer", ["run", "build:installer", "-w", server]);
  npm("build-doctor", ["run", "build:doctor", "-w", server]);
  npm("build-web", ["run", "build:web", "-w", harness]);
  const packageDir = name => join(checkout, "packages", name);
  const stage = join(root, "pack-harness");
  cpSync(packageDir(harness), stage, { recursive: true, filter: path => basename(path) !== "node_modules" });
  report.commands.push({ stage: "bundle-harness", command: "stageHarnessDependencies", args: [{ harnessRoot: stage, ignoreScripts: true }], cwd: checkout });
  stageHarnessDependencies({ harnessRoot: stage, ignoreScripts: true });
  const tarballs = [packageDir(server), stage].map((path, index) => {
    const [packed] = JSON.parse(npm(`pack-${index}`, ["pack", "--json", "--ignore-scripts", "--pack-destination", join(root, "tarballs"), path]));
    const { name, version, integrity, filename } = packed;
    report.packages[name] = { version, integrity };
    return join(root, "tarballs", filename);
  });

  const piVersion = "1.7.0", piPackage = "@earendil-works/pi-coding-agent";
  const pi = join(root, "pi"), packages = join(root, "npm");
  writeFileSync(join(pi, "package.json"), JSON.stringify({ private: true, dependencies: { [piPackage]: piVersion },
    overrides: Object.fromEntries(["ai", "agent-core", "tui", "schema", "mcp", "codemode", "telemetry"].map(name => [`@earendil-works/pi-${name}`, piVersion])) }));
  npm("install-pi", installArgs, pi);
  report.pi = { version: piVersion, integrity: lock(pi)[`node_modules/${piPackage}`].integrity };
  for (const [path, entry] of Object.entries(lock(pi))) {
    if (/(?:^|\/)node_modules\/@earendil-works\/pi-[^/]+$/.test(path)) assert.equal(entry.version, piVersion, path);
  }
  const workspaceLock = lock(checkout);
  writeFileSync(join(packages, "package.json"), JSON.stringify({ private: true, overrides:
    Object.fromEntries(["tsx", "esbuild"].map(name => [name, workspaceLock[`node_modules/${name}`].version])) }));
  npm("install-harness", [...installArgs, "--legacy-peer-deps", ...tarballs], packages);
  for (const [name, { version, integrity }] of Object.entries(report.packages)) {
    const entry = lock(packages)[`node_modules/${name}`];
    assert.equal(entry.version, version);
    assert.equal(entry.integrity, integrity);
  }
  // Runtime Doctor identifies the Embedded Server by the SHA-256 of this packaged file.
  report.embeddedServerIdentity = createHash("sha256")
    .update(readFileSync(join(packages, "node_modules", server, "src/version.ts"))).digest("hex");
  report.ready = true;
} catch (error) {
  report.firstFailure = String(error.stack ?? error);
  throw error;
} finally {
  writeFileSync(join(root, "prepared.json"), JSON.stringify(report, null, 2) + "\n");
}
