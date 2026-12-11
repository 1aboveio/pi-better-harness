import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const fixture = fileURLToPath(new URL("./fixtures/windows-runtime-generation.mjs", import.meta.url));
const npm = process.env.npm_execpath ?? (process.platform === "win32"
  ? join(dirname(process.execPath), "node_modules/npm/bin/npm-cli.js")
  : realpathSync(process.env.PATH.split(delimiter).map(path => join(path, "npm")).find(existsSync)));
const json = path => JSON.parse(readFileSync(path, "utf8"));

test("the hosted Windows completion emitter publishes safe active RPC timing", () => {
  const module = new URL("./fixtures/windows-runtime-generation.mjs", import.meta.url).href;
  const stdout = execFileSync(process.execPath, ["--input-type=module", "-e", `
    import { publishWindowsEmbeddedSummary } from ${JSON.stringify(module)};
    const summary = { stageName: "full", passed: true, hosted: true, candidateManifest: {},
      activeRpcMs: { samples: 12, median: 1.25, max: 27, expected: "C:/PRIVATE/node.exe" } };
    publishWindowsEmbeddedSummary(summary);
    publishWindowsEmbeddedSummary({ ...summary, passed: false });
    publishWindowsEmbeddedSummary({ ...summary, hosted: false });
    publishWindowsEmbeddedSummary({ ...summary, activeRpcMs: { samples: 12, median: "PRIVATE", max: 27 } });
  `], { encoding: "utf8", timeout: 5000 });
  assert.deepEqual(stdout.split(/\r?\n/).filter(line => line.startsWith("PI_EMBEDDED_RPC\t")),
    ["PI_EMBEDDED_RPC\t12\t1.250\t27.000\tms"]);
  assert.equal(stdout.split(/\r?\n/).filter(line => line.startsWith("{")).length, 4);
  assert.doesNotMatch(stdout, /PRIVATE/);
});

test("worker readiness still validates the B packs before installing A", t => {
  const root = mkdtempSync(join(tmpdir(), "pi-embedded-readiness-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const sdk = join(root, "node_modules/@earendil-works/pi-coding-agent");
  mkdirSync(sdk, { recursive: true });
  writeFileSync(join(sdk, "package.json"), JSON.stringify({ version: "1.7.0", bin: "cli.js" }));
  writeFileSync(join(sdk, "cli.js"), "");
  const fixtureFiles = ["support/installed-embedded-stages.mjs", "installed-embedded.acceptance.mjs",
    "support/subagent-offline-model.ts", "support/installed-embedded-reload.ts", "fixtures/agent/extensions/fake.ts"];
  for (const file of fixtureFiles) {
    const dest = join(root, "test", file);
    mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(new URL(`../packages/pi-better-server/test/${file}`, import.meta.url), dest);
  }
  const components = ["pi-better-background-tasks", "pi-better-subagents"];
  const pack = (directory, name, version, dependencies = {}, bundledDependencies = []) => {
    const packageDir = join(root, directory, "package");
    mkdirSync(join(packageDir, "src"), { recursive: true });
    writeFileSync(join(packageDir, "package.json"), JSON.stringify({ name, version, dependencies, bundledDependencies }));
    writeFileSync(join(packageDir, "src", "version.ts"), `export const version = ${JSON.stringify(version)};`);
    const dest = join(root, directory, `${name}-${version}.tgz`);
    execFileSync("tar", ["-czf", dest, "-C", dirname(packageDir), "package"]);
    return dest;
  };
  const a = [pack("a", "pi-better-server", "1.0.0"), pack("a", "pi-better-harness", "1.0.0", {}, components)];
  pack("unrelated", "unrelated", "1.0.0");
  pack("same", "pi-better-server", "1.0.0");
  pack("same", "pi-better-harness", "2.0.0", {}, components);
  pack("inconsistent", "pi-better-server", "2.0.0");
  pack("inconsistent", "pi-better-harness", "2.0.0", { "pi-better-server": "1.0.0" }, components);
  for (const [input, expected] of [["unrelated", /Expected one exact tarball for pi-better-harness/],
    ["same", /B must identify a distinct pi-better-server release/], ["inconsistent", /'1\.0\.0' !== '2\.0\.0'/]]) {
    const result = spawnSync(process.execPath, [fixture, "--embedded-test", join(root, `run-${input}`), "must-not-run.mjs", ...a,
      "--stage=worker-readiness", `--evidence=${root}`, `--next-packs=${join(root, input)}`], { cwd: root, encoding: "utf8", timeout: 15_000 });
    assert.ifError(result.error);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, expected);
    assert.doesNotMatch(result.stdout, /Generation A reification/);
  }

  const pinned = [pack("pinned", "pi-better-server", "1.0.0"),
    ...components.map(component => pack("pinned", component, "1.0.0", { "pi-better-server": "1.0.0" })),
    pack("pinned", "pi-better-harness", "1.0.0", Object.fromEntries(["pi-better-server", ...components].map(name => [name, "1.0.0"])))];
  const inspect = join(root, "inspect-registry.mjs");
  writeFileSync(inspect, `
    import assert from 'node:assert/strict';
    import { execFileSync } from 'node:child_process';
    if (process.argv[2] === 'pack') {
      execFileSync(process.execPath, [${JSON.stringify(npm)}, ...process.argv.slice(2)], {stdio:'inherit'});
    } else {
      const next = '999.0.0-windows-embedded';
      for (const name of ${JSON.stringify(["pi-better-harness", ...components, "pi-better-server"])}) {
        const { versions } = await (await fetch(process.env.npm_config_registry + '/' + name)).json();
        assert.equal(versions['1.0.0'].version, '1.0.0');
        assert.equal(versions[next].version, next);
        if (name !== 'pi-better-server') assert.equal(versions[next].dependencies['pi-better-server'], next);
        if (name === 'pi-better-harness') for (const component of ${JSON.stringify(components)}) {
          assert.equal(versions[next].dependencies[component], next);
        }
      }
      console.log('Pinned A and synthetic B registry proved before driver');
      process.exitCode = 7;
    }
  `);
  const hosted = spawnSync(process.execPath, [fixture, "--embedded-test", join(root, "run-pinned"), inspect, ...pinned], {
    cwd: root, encoding: "utf8", timeout: 20_000,
  });
  assert.ifError(hosted.error);
  assert.match(hosted.stdout, /Pinned A and synthetic B registry proved before driver/);
  assert.match(hosted.stderr, /Generation A reification exited \(7\)/);
});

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
