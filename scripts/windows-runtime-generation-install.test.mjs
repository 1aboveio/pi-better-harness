import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const fixture = fileURLToPath(new URL("./fixtures/windows-runtime-generation.mjs", import.meta.url));
const npm = process.env.npm_execpath ?? (process.platform === "win32"
  ? join(dirname(process.execPath), "node_modules/npm/bin/npm-cli.js")
  : realpathSync(process.env.PATH.split(delimiter).map(path => join(path, "npm")).find(existsSync)));
const json = path => JSON.parse(readFileSync(path, "utf8"));

test("generation A reifies the Pi package closure and reports bounded npm failure", t => {
  const root = mkdtempSync(join(tmpdir(), "pi-generation-install-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const common = join(root, "shared install"), agent = join(root, "agent profile"), stage = join(root, "stage");
  mkdirSync(common);
  mkdirSync(stage);
  const env = { ...process.env, npm_config_cache: join(root, "cache") };
  const runNpm = (cwd, ...args) => execFileSync(process.execPath, [npm, ...args, "--offline", "--ignore-scripts", "--no-audit", "--no-fund"],
    { cwd, env, encoding: "utf8", timeout: 15000 });
  const pack = (name, version, dependencies) => {
    writeFileSync(join(stage, "package.json"), JSON.stringify({ name, version, dependencies }));
    return join(root, runNpm(stage, "pack", "--pack-destination", root, "--quiet").trim());
  };
  const runtimeDeps = { "pi-better-server": "1.0.0", "pi-better-background-tasks": "1.0.0", "pi-better-subagents": "1.0.0" };
  const original = pack("pi-better-harness", "1.0.0", runtimeDeps), update = pack("pi-better-harness", "2.0.0", runtimeDeps);
  const server = pack("pi-better-server", "1.0.0");
  const background = pack("pi-better-background-tasks", "1.0.0");
  const subagents = pack("pi-better-subagents", "1.0.0");
  const setup = spawnSync(process.execPath, [fixture, "--install-generation-a", agent, npm, original, server, background, subagents], {
    cwd: common, env, encoding: "utf8", timeout: 15000,
  });
  assert.equal(setup.status, 0, setup.stderr);
  const prefix = join(agent, "npm");
  const installed = join(prefix, "node_modules/pi-better-harness/package.json");
  assert.ok(existsSync(installed), "the fixture must run npm reification in the agent prefix");
  assert.match(setup.stdout, /"stage":"initial-reification".*"status":"exited"/);
  const row = "node_modules/pi-better-harness";
  const locked = json(join(prefix, "package-lock.json"));
  assert.equal(locked.packages[row].resolved, "file:../packs/pi-better-harness-1.0.0.tgz");
  assert.deepEqual(Object.keys(locked.packages).sort(), ["", row, ...Object.keys(runtimeDeps).map(name => `node_modules/${name}`)].sort());
  for (const name of Object.keys(runtimeDeps)) {
    assert.equal(locked.packages[`node_modules/${name}`].resolved, `file:../packs/${name}-1.0.0.tgz`);
  }
  assert.deepEqual(locked.packages[row], json(join(prefix, "node_modules/.package-lock.json")).packages[row]);
  assert.equal(json(installed).version, "1.0.0");
  runNpm(prefix, "install", "--save-exact", update);
  assert.equal(json(installed).version, "2.0.0");
  runNpm(prefix, "install", "--save-exact", join(agent, "packs", "pi-better-harness-1.0.0.tgz"));
  assert.equal(json(installed).version, "1.0.0");

  const missingInput = pack("pi-better-harness", "3.0.0", { "pi-fixture-uncached": "1.0.0" });
  const missing = spawnSync(process.execPath, [fixture, "--install-generation-a", join(root, "incomplete"), npm, missingInput, server, background, subagents], {
    cwd: common, env: { ...env, npm_config_registry: "http://127.0.0.1:1/", npm_config_fetch_retries: "10" },
    encoding: "utf8", timeout: 15000,
  });
  assert.ifError(missing.error);
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /ECONNREFUSED/);
  assert.match(missing.stdout, /"stage":"initial-reification".*"status":"failed"/);
});
