import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { attestInstalledPackages } from "../packages/pi-better-server/test/support/installed-embedded-stages.mjs";
import { validateCandidatePacks, waitForCandidatePacks } from "./fixtures/windows-runtime-generation.mjs";

const fixture = fileURLToPath(new URL("./fixtures/windows-runtime-generation.mjs", import.meta.url));
const npm = process.env.npm_execpath ?? (process.platform === "win32"
  ? join(dirname(process.execPath), "node_modules/npm/bin/npm-cli.js")
  : realpathSync(process.env.PATH.split(delimiter).map(path => join(path, "npm")).find(existsSync)));
const json = path => JSON.parse(readFileSync(path, "utf8"));
const extensionPacks = ["pi-better-goal", "pi-better-sandbox", "pi-better-ssh"];

test("the ordinary Embedded install waits for complete candidate packs and observes build failure", { timeout: 5_000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), "pi embedded handoff "));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const packs = join(root, "packs"), staging = `${packs}-staging`;
  mkdirSync(staging);
  writeFileSync(join(staging, "harness.tgz"), "fixture bytes");
  let published = false;
  const waiting = waitForCandidatePacks(packs).then(() => { published = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(published, false);
  renameSync(staging, packs);
  await waiting;
  assert.equal(readFileSync(join(packs, "harness.tgz"), "utf8"), "fixture bytes");
  await waitForCandidatePacks(packs);

  const failed = join(root, "failed-build");
  const rejection = assert.rejects(waitForCandidatePacks(failed), /candidate pack build failed/);
  writeFileSync(`${failed}.failed`, "");
  await rejection;
  await assert.rejects(waitForCandidatePacks(failed), /candidate pack build failed/);
});

test("the hosted Windows completion emitter publishes only bounded driver and active RPC timing", () => {
  const module = new URL("./fixtures/windows-runtime-generation.mjs", import.meta.url).href;
  const stdout = execFileSync(process.execPath, ["--input-type=module", "-e", `
    import { publishWindowsEmbeddedSummary } from ${JSON.stringify(module)};
    const labels = ["embedded-A", "embedded-B", "embedded-subagent-sibling", "embedded-reclaim", "explicit-direct",
      "embedded-restricted", "embedded-untrusted-state", "embedded-degraded", "embedded-degraded-explicit-direct"];
    const foregrounds = Object.fromEntries(labels.map((label, i) => [label, { firstReplyMs: 7 + 2 * i, lifetimeMs: 8 + 2 * i, log: "PRIVATE" }]));
    foregrounds.PRIVATE = { firstReplyMs: 25, lifetimeMs: 26 };
    const windowsTiming = { processes: { count: 1, ms: 2, commandLine: "PRIVATE" }, endpoints: { count: 3, ms: 4 },
      sessionManagerMs: 5, updateMs: 6, foregrounds, updateLog: "PRIVATE" };
    const summary = { stageName: "full", passed: true, hosted: true, candidateManifest: {}, windowsTiming,
      activeRpcMs: { samples: 12, median: 1.25, max: 27, expected: "C:/PRIVATE/node.exe" } };
    publishWindowsEmbeddedSummary(summary);
    publishWindowsEmbeddedSummary({ ...summary, passed: false });
    publishWindowsEmbeddedSummary({ ...summary, hosted: false });
    publishWindowsEmbeddedSummary({ ...summary, activeRpcMs: { samples: 12, median: "PRIVATE", max: 27 }, windowsTiming: { ...windowsTiming, updateMs: 3600001 } });
    publishWindowsEmbeddedSummary({ ...summary, activeRpcMs: undefined, windowsTiming: { ...windowsTiming, foregrounds: {} } });
    publishWindowsEmbeddedSummary({ ...summary, hostedCheck: "lifecycle", activeRpcMs: undefined });
    publishWindowsEmbeddedSummary({ ...summary, hostedCheck: "policy", activeRpcMs: undefined,
      windowsPreparation: { sdkInstallMs: 100, registryReadyMs: 200, installBMs: 300, driverMs: 400 } });
  `], { encoding: "utf8", timeout: 5000 });
  assert.deepEqual(stdout.split(/\r?\n/).filter(line => line.startsWith("PI_EMBEDDED_RPC\t")),
    ["PI_EMBEDDED_RPC\t12\t1.250\t27.000\tms"]);
  assert.deepEqual(stdout.split(/\r?\n/).filter(line => line.startsWith("PI_EMBEDDED_DRIVER_MS\t")),
    [Array.from({ length: 24 }, (_, index) => index + 1),
      Array.from({ length: 24 }, (_, index) => index < 14 ? index + 1 : 0),
      Array.from({ length: 24 }, (_, index) => index < 4 || index >= 14 ? index + 1 : 0),
    ].map(times => ["PI_EMBEDDED_DRIVER_MS", ...times].join("\t")));
  assert.match(stdout, /^PI_EMBEDDED_PHASE_MS\t100\t200\t300\t400$/m);
  assert.equal(stdout.split(/\r?\n/).filter(line => line.startsWith("{")).length, 7);
  assert.doesNotMatch(stdout, /PRIVATE/);
});

test("worker readiness still validates the B packs before installing A", t => {
  const root = mkdtempSync(join(tmpdir(), "pi embedded readiness "));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const tar = process.platform === "win32" ? join(process.env.SystemRoot, "System32", "tar.exe") : "tar";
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
  const goal = "pi-better-goal";
  const pack = (directory, name, version, dependencies = {}, bundledDependencies = []) => {
    const packageDir = join(root, directory, "package");
    mkdirSync(join(packageDir, "src"), { recursive: true });
    writeFileSync(join(packageDir, "package.json"), JSON.stringify({ name, version, dependencies, bundledDependencies }));
    writeFileSync(join(packageDir, "src", "version.ts"), `export const version = ${JSON.stringify(version)};`);
    if (name === goal) writeFileSync(join(packageDir, "src", "permission-hold.ts"), `// ${directory} Goal permission producer\n`);
    const dest = join(root, directory, `${name}-${version}.tgz`);
    execFileSync(tar, ["-czf", dest, "-C", dirname(packageDir), "package"]);
    return dest;
  };
  const a = [pack("a", "pi-better-server", "1.0.0"), pack("a", "pi-better-harness", "1.0.0", { "pi-better-server": "1.0.0" }, components)];
  pack("unrelated", "unrelated", "1.0.0");
  pack("same", "pi-better-server", "1.0.0");
  pack("same", "pi-better-harness", "2.0.0", {}, components);
  pack("inconsistent", "pi-better-server", "2.0.0");
  pack("inconsistent", "pi-better-harness", "2.0.0", { "pi-better-server": "1.0.0" }, components);
  for (const [input, expected] of [["unrelated", /Expected one exact tarball for pi-better-harness/],
    ["same", /B must identify a distinct pi-better-server release/], ["inconsistent", /B pi-better-harness pin for pi-better-server/]]) {
    const result = spawnSync(process.execPath, [fixture, "--embedded-test", join(root, `run-${input}`), "must-not-run.mjs", ...a,
      "--stage=worker-readiness", `--evidence=${root}`, `--next-packs=${join(root, input)}`], { cwd: root, encoding: "utf8", timeout: 15_000 });
    assert.ifError(result.error);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, expected);
    assert.doesNotMatch(result.stdout, /Generation A reification/);
  }

  const pinned = [pack("pinned", "pi-better-server", "1.0.0"), ...extensionPacks.map(name => pack("pinned", name, "1.0.0")),
    ...components.map(component => pack("pinned", component, "1.0.0", { "pi-better-server": "1.0.0" })),
    pack("pinned", "pi-better-harness", "1.0.0", Object.fromEntries(["pi-better-server", ...components, ...extensionPacks].map(name => [name, "1.0.0"])))];
  const inspect = join(root, "inspect-registry.mjs");
  writeFileSync(inspect, `
    import assert from 'node:assert/strict';
    import { execFileSync } from 'node:child_process';
    import { createHash } from 'node:crypto';
    import { existsSync, readFileSync, writeFileSync } from 'node:fs';
    import { basename, join } from 'node:path';
    import { attestInstalledPackages } from ${JSON.stringify(new URL("../packages/pi-better-server/test/support/installed-embedded-stages.mjs", import.meta.url).href)};
    const tar = ${JSON.stringify(tar)};
    if (process.argv[2] === 'pack') {
      execFileSync(process.execPath, [${JSON.stringify(npm)}, ...process.argv.slice(2)], {stdio:'inherit'});
      console.log('Fixture npm packed ' + basename(process.cwd()));
    } else {
      const root = join(process.cwd(), '../..');
      const { candidate, next, goalArchives, integrity, serverIdentities, hostedCheck } = JSON.parse(readFileSync(join(root, 'artifacts.json')));
      const names = ${JSON.stringify(["pi-better-harness", ...components, ...extensionPacks, "pi-better-server"])};
      const synthetic = next['pi-better-harness'] === '999.0.0-windows-embedded';
      const aDir = join(root, candidate['pi-better-goal'] ? '../pinned' : '../a');
      const bDir = synthetic ? root : join(root, '../reviewed-b');
      const verifyArchive = async (manifest, name, version, directory) => {
        assert.equal(manifest.version, version);
        const response = await fetch(manifest.dist.tarball);
        assert.equal(response.status, 200);
        const bytes = Buffer.from(await response.arrayBuffer());
        assert.deepEqual(bytes, readFileSync(join(directory, name + '-' + version + '.tgz')));
        assert.equal(manifest.dist.integrity, 'sha512-' + createHash('sha512').update(bytes).digest('base64'));
        assert.equal(manifest.dist.integrity, integrity[name + '@' + version]);
      };
      for (const name of names) {
        const { versions } = await (await fetch(process.env.npm_config_registry + '/' + name)).json();
        if (candidate[name]) await verifyArchive(versions[candidate[name]], name, candidate[name], aDir);
        if (next[name]) {
          await verifyArchive(versions[next[name]], name, next[name], bDir);
          if (${JSON.stringify(["pi-better-harness", ...components])}.includes(name)) assert.equal(versions[next[name]].dependencies['pi-better-server'], next['pi-better-server']);
          if (name === 'pi-better-harness') for (const component of ${JSON.stringify([...components, ...extensionPacks])}) {
            if (next[component]) assert.equal(versions[next[name]].dependencies[component], next[component]);
          }
        }
      }
      for (const name of ${JSON.stringify(extensionPacks)}) {
        const absent = await fetch(process.env.npm_config_registry + '/' + name + '/-/unreviewed.tgz', { redirect: 'manual' });
        assert.equal(absent.status, 404);
      }
      const goal = goalArchives[next['pi-better-goal']];
      const response = await fetch(process.env.npm_config_registry + goal.tarball);
      assert.equal(response.status, 200);
      const bytes = Buffer.from(await response.arrayBuffer());
      const source = execFileSync(tar, ['-xOzf', '-', 'package/src/permission-hold.ts'], { input: bytes });
      const expected = candidate['pi-better-goal'] ? '// pinned Goal permission producer\\n' : '// reviewed-b Goal permission producer\\n';
      assert.equal(source.toString(), expected);
      assert.equal(goal.permissionSha256, createHash('sha256').update(source).digest('hex'));
      assert.equal(integrity['pi-better-goal@' + next['pi-better-goal']], 'sha512-' + createHash('sha512').update(bytes).digest('base64'));
      if (synthetic) {
        const runNpm = (...args) => execFileSync(process.execPath, [${JSON.stringify(npm)}, ...args,
          '--ignore-scripts', '--no-audit', '--no-fund', '--fetch-retries=0', '--cache', join(root, 'test-npm-cache')]);
        const attest = generation => {
          const goal = goalArchives[generation['pi-better-goal']];
          attestInstalledPackages(process.cwd(), generation, integrity, { hidden: true, goalPermissionSha256: goal.permissionSha256,
            goalTarball: process.env.npm_config_registry + goal.tarball });
          const version = readFileSync(join('node_modules/pi-better-server/src/version.ts'));
          assert.equal(createHash('sha256').update(version).digest('hex'), serverIdentities[generation['pi-better-server']]);
        };
        runNpm(...process.argv.slice(2));
        if (hostedCheck === 'policy') {
          assert.equal(existsSync(join(root, 'latest')), false);
          assert.equal(JSON.parse(readFileSync('package.json')).dependencies['pi-better-harness'], next['pi-better-harness']);
          attest(next);
          console.log('Exact B installed directly for policy');
          process.exit(7);
        }
        attest(candidate);
        for (const name of names) {
          const files = archive => execFileSync(tar, ['-tf', archive], { encoding: 'utf8' }).trim().split(/\\r?\\n/)
            .filter(file => !file.endsWith('/')).sort();
          assert.deepEqual(files(join(bDir, name + '-' + next[name] + '.tgz')), files(join(aDir, name + '-' + candidate[name] + '.tgz')));
        }
        // Pi updates an unversioned npm source by installing its latest tag.
        writeFileSync(join(root, 'latest'), 'B');
        runNpm('install', 'pi-better-harness@latest', '--prefer-online');
        attest(next);
      }
      console.log('Pinned A and exact B registry proved before driver');
      process.exitCode = 7;
    }
  `);
  const hosted = spawnSync(process.execPath, [fixture, "--embedded-test", join(root, "run-pinned"), inspect, ...pinned], {
    cwd: root, encoding: "utf8", timeout: 25_000,
  });
  assert.ifError(hosted.error);
  assert.match(hosted.stdout, /Pinned A and exact B registry proved before driver/, hosted.stderr);
  assert.match(hosted.stderr, /Generation A reification exited \(7\)/);
  const packed = [...hosted.stdout.matchAll(/^Fixture npm packed pack-(.*)$/gm)].map(([, name]) => name).sort();
  assert.deepEqual(packed, process.platform === "darwin" ? [] : ["pi-better-harness", "pi-better-server", ...components, ...extensionPacks].sort());

  const policy = spawnSync(process.execPath, [fixture, "--embedded-test", join(root, "run-policy"), inspect, ...pinned, "--hosted-check=policy"], {
    cwd: root, encoding: "utf8", timeout: 25_000,
  });
  assert.ifError(policy.error);
  assert.equal(policy.status, 1, policy.stderr);
  assert.match(policy.stdout, /Exact B installed directly for policy/, policy.stderr);
  assert.match(policy.stderr, /Generation B reification exited \(7\)/);
  assert.doesNotMatch(policy.stdout, /Generation A reification|Installed Embedded driver/);

  const nextDir = "reviewed-b";
  const bPins = Object.fromEntries(["pi-better-server", ...components, ...extensionPacks].map(name => [name, "2.0.0"]));
  pack(nextDir, "pi-better-server", "2.0.0");
  for (const component of components) pack(nextDir, component, "2.0.0", { "pi-better-server": "2.0.0" });
  pack(nextDir, "pi-better-harness", "2.0.0", bPins);
  const explicit = (label, packs, selectedB = nextDir, stage = "worker-readiness", npmPath = "must-not-run.mjs") => spawnSync(process.execPath,
    [fixture, "--embedded-test", join(root, `run-${label}`), npmPath, ...packs,
      `--stage=${stage}`, `--evidence=${root}`, `--next-packs=${join(root, selectedB)}`], { cwd: root, encoding: "utf8", timeout: 15_000 });
  assert.match(explicit("unbound-goal", pinned).stderr, /Expected one exact B tarball for pi-better-goal/);
  pack(nextDir, goal, "2.0.0");
  assert.match(explicit("unbound-sandbox", pinned).stderr, /Expected one exact B tarball for pi-better-sandbox/);
  pack(nextDir, "pi-better-sandbox", "2.0.0");
  pack(nextDir, "pi-better-ssh", "2.0.0");
  const damaged = pack("bad-a", components[0], "1.0.0", { "pi-better-server": "9.0.0" });
  assert.match(explicit("wrong-a-dependency", pinned.map(path => path.includes(components[0]) ? damaged : path)).stderr,
    /A pi-better-background-tasks pin for pi-better-server/);
  const sameGoal = "same-goal-version";
  pack(sameGoal, "pi-better-server", "2.0.0");
  for (const component of components) pack(sameGoal, component, "2.0.0", { "pi-better-server": "2.0.0" });
  pack(sameGoal, "pi-better-harness", "2.0.0", { ...bPins, [goal]: "1.0.0" });
  pack(sameGoal, goal, "1.0.0");
  assert.match(explicit("wrong-same-version-goal", pinned, sameGoal).stderr, /Same-version pi-better-goal must have identical bytes/);
  const historical = explicit("historical-a", a, nextDir, "active-update", inspect);
  assert.match(historical.stdout, /Pinned A and exact B registry proved before driver/, historical.stderr);
  assert.doesNotMatch(historical.stdout, /Fixture npm packed/);
  assert.match(historical.stderr, /Generation A reification exited \(7\)/);
});

test("attests the exact archives at Harness's hoisted and nested resolution paths", t => {
  const root = mkdtempSync(join(tmpdir(), "pi-embedded-lock-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const packageDir = join(root, "package"), prefix = join(root, "npm"), version = "1.0.0";
  const names = ["pi-better-harness", "pi-better-server", "pi-better-background-tasks", "pi-better-subagents", "pi-better-goal"];
  const generation = Object.fromEntries(names.map(name => [name, version]));
  const permission = "// Reviewed Goal permission producer\n";
  const hash = (algorithm, bytes, encoding) => createHash(algorithm).update(bytes).digest(encoding);
  mkdirSync(join(packageDir, "src"), { recursive: true });
  mkdirSync(prefix);
  writeFileSync(join(prefix, "package.json"), '{"private":true}');
  writeFileSync(join(packageDir, "src/permission-hold.ts"), permission);
  const packs = names.map(name => {
    writeFileSync(join(packageDir, "package.json"), JSON.stringify({ name, version,
      dependencies: name === names[0] ? Object.fromEntries(names.slice(1).map(name => [name, version])) : {} }));
    const archive = join(root, `${name}.tgz`);
    execFileSync("tar", ["-czf", archive, "-C", root, "package"]);
    return archive;
  });
  execFileSync(process.execPath, [npm, "install", "--offline", "--ignore-scripts", "--no-audit", "--no-fund", ...packs],
    { cwd: prefix, env: { ...process.env, npm_config_cache: join(root, "cache") }, timeout: 15_000 });
  const integrity = Object.fromEntries(names.map((name, index) => [`${name}@${version}`, `sha512-${hash("sha512", readFileSync(packs[index]), "base64")}`]));
  const locks = ["package-lock.json", "node_modules/.package-lock.json"];
  const goal = names.at(-1), key = `node_modules/${goal}`;
  const options = { hidden: true, goalPermissionSha256: hash("sha256", permission, "hex"), goalTarball: json(join(prefix, locks[0])).packages[key].resolved };
  const attest = () => attestInstalledPackages(prefix, generation, integrity, options);
  attest();

  const component = "node_modules/pi-better-background-tasks";
  const nested = `node_modules/pi-better-harness/${component}`;
  cpSync(join(prefix, component), join(prefix, nested), { recursive: true });
  for (const lock of locks) {
    const path = join(prefix, lock), saved = json(path);
    saved.packages[nested] = { ...saved.packages[component], integrity: integrity[`${goal}@${version}`] };
    writeFileSync(path, JSON.stringify(saved));
  }
  for (const lock of locks) {
    assert.throws(attest, new RegExp(`${lock} .*pi-better-background-tasks archive integrity`));
    const path = join(prefix, lock), saved = json(path);
    saved.packages[nested].integrity = saved.packages[component].integrity;
    writeFileSync(path, JSON.stringify(saved));
  }
  attest();
  const path = join(prefix, locks[1]), hidden = json(path);
  const publicGoal = structuredClone(hidden);
  publicGoal.packages[key].resolved = "https://registry.npmjs.org/pi-better-goal/-/pi-better-goal-1.0.0.tgz";
  writeFileSync(path, JSON.stringify(publicGoal));
  assert.throws(attest, /Goal archive source/);
  writeFileSync(path, JSON.stringify(hidden));
  writeFileSync(join(prefix, key, "src/permission-hold.ts"), "// Different code under the same version\n");
  assert.throws(attest, /Installed Goal permission-hold bytes/);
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
  const runtimeDeps = Object.fromEntries(["pi-better-server", "pi-better-background-tasks", "pi-better-subagents", ...extensionPacks].map(name => [name, "1.0.0"]));
  const original = pack("pi-better-harness", "1.0.0", runtimeDeps), update = pack("pi-better-harness", "2.0.0", runtimeDeps);
  const deps = Object.keys(runtimeDeps).map(name => pack(name, "1.0.0"));
  assert.deepEqual(Object.keys(validateCandidatePacks([original, ...deps])).sort(), ["pi-better-harness", ...Object.keys(runtimeDeps)].sort());
  assert.throws(() => validateCandidatePacks([original, ...deps.slice(0, -1)]), /Expected one candidate tarball for pi-better-ssh/);
  const wrongSsh = pack("pi-better-ssh", "2.0.0");
  assert.throws(() => validateCandidatePacks([original, ...deps.slice(0, -1), wrongSsh]), /Harness pin for pi-better-ssh/);
  const setup = spawnSync(process.execPath, [fixture, "--install-generation-a", agent, npm, original, ...deps], {
    cwd: common, env: { ...env, npm_config_offline: "true" }, encoding: "utf8", timeout: 15000,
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

  const missingInput = pack("pi-better-harness", "3.0.0", { ...runtimeDeps, "pi-fixture-uncached": "1.0.0" });
  const missing = spawnSync(process.execPath, [fixture, "--install-generation-a", join(root, "incomplete"), npm, missingInput, ...deps], {
    cwd: common, env: { ...env, npm_config_registry: "http://127.0.0.1:1/", npm_config_fetch_retries: "10" },
    encoding: "utf8", timeout: 15000,
  });
  assert.ifError(missing.error);
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /ECONNREFUSED/);
  assert.match(missing.stdout, /"stage":"initial-reification".*"status":"failed"/);
});
