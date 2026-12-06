import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { release, userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

assert.equal(process.platform + "-" + process.arch, "win32-x64");
const { homedir, username } = userInfo();
assert.ok(["pi product test", "piwintest"].includes(username.toLowerCase()), "Expected a disposable ordinary test account");
assert.doesNotMatch(execFileSync("whoami.exe", ["/groups", "/fo", "csv"], { encoding: "utf8" }), /S-1-5-32-544/);
const registry = process.argv[2] === "--registry";
const sandboxBaseline = process.argv.includes("--sandbox-baseline");
const corporate = process.argv.includes("--corporate-profile");
const baseline = process.argv.includes("--baseline");
let candidates;
if (registry) {
  assert.match(process.argv[3] ?? "", /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/, "Expected a published Harness version");
  candidates = ["pi-better-harness@" + process.argv[3]];
} else {
  const packs = resolve(process.argv[2]);
  candidates = readdirSync(packs).filter(name => name.endsWith(".tgz")).map(name => join(packs, name));
  assert.equal(candidates.length, 4);
  if (sandboxBaseline || corporate) {
    for (const file of candidates) console.log("Candidate SHA-256", createHash("sha256").update(readFileSync(file)).digest("hex"), file);
  }
}
const ancestor = corporate ? join(homedir, "managed-policy-fixture") : homedir;
const root = mkdtempSync(join(ancestor, "Windows managed tools "));
const approvedCache = corporate ? readFileSync("corporate-cache.txt", "utf8") : undefined;
const packages = approvedCache ? mkdtempSync(join(dirname(approvedCache), "packages-")) : root;
const install = join(packages, "npm install");
mkdirSync(install);
const npm = join(dirname(process.execPath), "node_modules/npm/bin/npm-cli.js");
const local = join(homedir, "AppData/Local"), temp = join(local, "Temp");
const redirectedLocal = approvedCache && join(dirname(approvedCache), "LocalAppData");
const defaultCache = redirectedLocal && join(redirectedLocal, "PiBetter", "managed-runtime");
mkdirSync(temp, { recursive: true });
const env = { ...process.env, USERPROFILE: homedir, LOCALAPPDATA: redirectedLocal || local, APPDATA: join(homedir, "AppData/Roaming"),
  TEMP: temp, TMP: temp, npm_config_cache: join(local, "npm-cache") };
delete env.PI_SERVER_RUNTIME_ROOT;
const sdk = ["@earendil-works/pi-coding-agent@1.7.0", "@earendil-works/pi-ai@1.7.0", "@earendil-works/pi-tui@1.7.0"];
function npmRun(directory, args) {
  console.log("Running npm", args[0], "in", directory);
  const cachePolicy = registry ? "--prefer-online" : "--prefer-offline";
  execFileSync(process.execPath, [npm, ...args, "--save-exact", cachePolicy, "--no-audit", "--no-fund"], {
    cwd: directory, env, stdio: "inherit", windowsHide: true, timeout: 420000,
  });
}
// Run the detached bootstrap and its SDK CLI against the same npm installation.
function verifyBootstrap(directory) {
  for (const path of [
    "scripts/smoke-subagent-bootstrap.mjs", "scripts/fixtures/subagent-console.mjs",
    "scripts/fixtures/subagent-console.ps1", "packages/pi-better-server/package.json",
    "packages/pi-better-server/test/support/subagent-offline-model.ts",
  ]) {
    const dest = join(directory, path);
    mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(fileURLToPath(new URL("../" + path, import.meta.url)), dest);
  }
  execFileSync(process.execPath, ["--import", "tsx", "scripts/smoke-subagent-bootstrap.mjs", directory, "--check-windows"], {
    cwd: directory, env, stdio: "inherit", windowsHide: true, timeout: 180000,
  });
}
function verify(directory, mode = "fresh", stateRoot = root) {
  const fixtures = [
    ["./fixtures/windows-public-tools.mjs", "windows-public-tools.mjs"],
    ["./fixtures/subagent-console.ps1", "subagent-console.ps1"],
    ["../packages/pi-better-server/test/support/subagent-offline-model.ts", "subagent-offline-model.mts"],
  ];
  for (const [source, name] of fixtures) {
    copyFileSync(fileURLToPath(new URL(source, import.meta.url)), join(directory, name));
  }
  const flags = process.argv.includes("--batch-session") ? ["--batch-session"] : [];
  if (sandboxBaseline) flags.push("--sandbox-baseline");
  if (mode !== "fresh") flags.push("--recover");
  if (mode === "switch-cache") flags.push("--switch-cache");
  if (mode === "fallback") flags.push("--check-fallback");
  if (stateRoot !== root) flags.push("--split-state");
  let launchEnv = env;
  if (mode === "fallback") launchEnv = { ...env, PI_SERVER_RUNTIME_ROOT: join(ancestor, "rejected-cache") };
  else if (approvedCache && (mode !== "fresh" || stateRoot !== root)) launchEnv = { ...env, LOCALAPPDATA: ancestor, PI_SERVER_RUNTIME_ROOT: approvedCache };
  execFileSync(process.execPath, ["--import", "tsx", "windows-public-tools.mjs", stateRoot, ...flags], {
    cwd: directory, env: launchEnv, stdio: "inherit", windowsHide: true, timeout: 840000,
  });
}
function verifyDirect(directory, entry, backgroundEntry) {
  for (const path of ["scripts/smoke-direct-subagents.mjs", "packages/pi-better-server/package.json", "packages/pi-better-server/test/support/subagent-offline-model.ts"]) {
    const dest = join(directory, path);
    mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(fileURLToPath(new URL("../" + path, import.meta.url)), dest);
  }
  execFileSync(process.execPath, ["--import", "tsx", "scripts/smoke-direct-subagents.mjs", entry, backgroundEntry], {
    cwd: directory, env, stdio: "inherit", windowsHide: true, timeout: 180000,
  });
}
function verifyDoctor(directory) {
  const agent = join(root, "doctor private agent");
  const transport = join(root, "doctor private transport");
  const doctorEnv = { ...env, PI_CODING_AGENT_DIR: agent, PI_SERVER_DIR: transport, NODE_DISABLE_COMPILE_CACHE: "1",
    PATH: dirname(process.execPath) + ";" + env.PATH,
    ...(approvedCache ? { LOCALAPPDATA: ancestor, PI_SERVER_RUNTIME_ROOT: join(ancestor, "doctor-rejected-cache") } : {}) };
  const run = (flags, launchEnv = doctorEnv) => execFileSync(process.env.ComSpec, ["/d", "/c", `node_modules\\.bin\\pi-better-doctor.cmd ${flags}`], {
    cwd: directory, env: launchEnv, encoding: "utf8", windowsHide: true, timeout: 30000,
  });
  const processSnapshot = () => execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
    "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { $_.CommandLine -like ('*' + $env:DOCTOR_ROOT + '*') } | Select-Object -ExpandProperty ProcessId | Sort-Object"],
  { env: { ...env, DOCTOR_ROOT: root }, encoding: "utf8", timeout: 10000 });
  const before = processSnapshot();
  const json = run("--json");
  const report = JSON.parse(json);
  assert.equal(report.schemaVersion, 1);
  assert.equal(report.mode, "passive");
  assert.equal(report.redacted, true);
  assert.ok(report.checks.some(c => c.id === "artifact.pi-better-subagents" && c.status === "pass"), json);
  assert.ok(report.checks.some(c => c.id === "direct.mode" && c.evidence.mode === "auto"), json);
  assert.ok(report.checks.some(c => c.id === "native.windows" && c.status === "pass"), json);
  assert.equal(existsSync(agent), false);
  assert.equal(existsSync(transport), false);
  assert.equal(processSnapshot(), before);
  const text = run("");
  for (const secret of [username, "doctor private agent", "doctor private transport", "S-1-5-21-111111111-222222222-333333333-5555"]) {
    assert.equal(json.toLowerCase().includes(secret.toLowerCase()), false);
    assert.equal(text.toLowerCase().includes(secret.toLowerCase()), false);
  }
  // The installed native addon stays mapped for the lifetime of its Node process.
  const policyFixture = fileURLToPath(new URL("./fixtures/windows-doctor-policy.installed.mjs", import.meta.url));
  execFileSync(process.execPath, [policyFixture], {
    cwd: directory, env: doctorEnv, stdio: "inherit", windowsHide: true, timeout: 30000,
  });
  console.log("Installed Runtime Doctor reports denied policy log reads as unknown and excludes unrelated event evidence in JSON and text.");
  if (approvedCache) {
    assert.ok(report.primaryBlockers.includes("cache.configured-cache"), json);
    assert.ok(report.checks.some(c => c.id === "cache.configured-cache" && c.reason === "untrusted-allow" && c.evidence.rightsMask), json);
    const active = JSON.parse(run("--json --probe"));
    assert.ok(active.checks.some(c => c.id === "probe.managed-node" && c.status === "not-tested"), JSON.stringify(active));
  }
  if (process.argv.includes("--compare-volume-root")) {
    const rejectedCache = readFileSync("corporate-volume-cache.txt", "utf8");
    const volumeEnv = { ...doctorEnv, PI_SERVER_RUNTIME_ROOT: rejectedCache, PI_OFFLINE: "1" };
    delete volumeEnv.PI_SERVER_COMMAND;
    assert.deepEqual(readdirSync(rejectedCache), [], "Expected an existing empty cache below the fixture volume root");
    const volumeJson = run("--json", volumeEnv);
    const volumeReport = JSON.parse(volumeJson);
    const configured = volumeReport.checks.find(c => c.id === "cache.configured-cache");
    assert.equal(configured?.status, "fail", volumeJson);
    assert.equal(configured.reason, "untrusted-allow", volumeJson);
    assert.deepEqual(configured.evidence, {
      object: "ancestor-up-1", principal: "untrusted-or-unresolved", rightsMask: "0x4", scope: "code-ancestor",
      aceFlags: "0x0", inherited: false, inheritsToFiles: false, inheritsToDirectories: false, inheritOnly: false,
    });
    assert.ok(volumeReport.primaryBlockers.includes(configured.id), volumeJson);
    console.log("Fixed NTFS volume-root Doctor refusal", JSON.stringify(configured));

    // Both fallback bases are still under the existing corporate profile ACL.
    const statusCli = join(directory, "node_modules/pi-better-subagents/runtime-client/src/runtime/status-cli.mjs");
    const status = spawnSync(process.execPath, [statusCli, "--start"], {
      cwd: directory, env: volumeEnv, encoding: "utf8", windowsHide: true, timeout: 30000,
    });
    if (status.error) throw status.error;
    assert.equal(status.status, 1, status.stderr || status.stdout);
    assert.match(status.stderr, /no usable Windows runtime root/i);
    assert.ok(status.stderr.includes(`${rejectedCache}: permission: unsafe directory or file at ${dirname(rejectedCache)}: untrusted Allow access mask 0x4.`), status.stderr);
    assert.deepEqual(readdirSync(rejectedCache), [], "Managed must leave the refused cache empty");
    console.log("Fixed NTFS volume-root Managed startup refused mask 0x4 and exhausted the blocked fallback roots");
  }
  console.log("Installed Runtime Doctor passive report (synthetic fixture):\n" + text);
  const archive = join(directory, "node_modules", "pi-better-server", "runtime-artifacts", "source.gz");
  const held = `${archive}.fixture-held`;
  renameSync(archive, held);
  try {
    const artifactReason = () => JSON.parse(run("--json")).checks.find(c => c.id === "artifact.pi-better-subagents")?.reason;
    assert.equal(artifactReason(), "archive-missing");
    writeFileSync(archive, "not a runtime archive", { flag: "wx" });
    assert.equal(artifactReason(), "archive-invalid");
  } finally {
    rmSync(archive, { force: true });
    renameSync(held, archive);
  }
}
function verifyDirectBackground(directory, entries, combined = false) {
  const fixture = "direct-background-tools.mjs";
  copyFileSync(fileURLToPath(new URL(`./fixtures/${fixture}`, import.meta.url)), join(directory, fixture));
  const args = combined ? ["--import", "tsx", fixture, "--combined", ...entries] : [fixture, ...entries];
  execFileSync(process.execPath, args, {
    cwd: directory, env,
    stdio: "inherit", windowsHide: true, timeout: 240000,
  });
}
function verifyCorporateAuto(directory, entry, subagents, label) {
  for (const [source, name] of [["./fixtures/windows-auto-subagents.mjs", "windows-auto-subagents.mjs"],
    ["../packages/pi-better-server/test/support/subagent-offline-model.ts", "subagent-offline-model.mts"]]) {
    copyFileSync(fileURLToPath(new URL(source, import.meta.url)), join(directory, name));
  }
  const policy = join(homedir, "managed-auto-policy-fixture");
  for (const mode of ["direct", "auto"]) {
    const agent = join(policy, `${label}-${mode}`);
    const workspace = join(packages, `${label}-${mode}`);
    mkdirSync(workspace);
    try {
      execFileSync(process.execPath, ["--import", "tsx", "windows-auto-subagents.mjs", entry, subagents, agent, policy,
        workspace, mode, ...(baseline ? ["--baseline"] : []), ...(!baseline && label === "harness" ? ["--doctor"] : [])], {
        cwd: directory, env, stdio: "inherit", windowsHide: true, timeout: 240000,
      });
    } finally {
      for (const path of [agent, agent + "-status"]) {
        try { rmSync(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 350 }); }
        catch (error) { console.error("Corporate fixture cleanup failed", path, error); process.exitCode = 1; }
      }
    }
  }
}
function installStandalone(parent) {
  const standalone = join(parent, "standalone");
  mkdirSync(standalone);
  const standalonePacks = candidates.filter(path => /pi-better-(?:server|subagents|background-tasks)-[^/\\]+\.tgz$/.test(path));
  assert.equal(standalonePacks.length, 3);
  npmRun(standalone, ["install", ...standalonePacks, ...sdk]);
  return standalone;
}
function verifyStartupProfile(directory, entries, modes) {
  copyFileSync(fileURLToPath(new URL("./fixtures/startup-runtime-profile.mjs", import.meta.url)), join(directory, "startup-runtime-profile.mjs"));
  copyFileSync(fileURLToPath(new URL("../packages/pi-better-server/test/support/subagent-offline-model.ts", import.meta.url)), join(directory, "subagent-offline-model.mts"));
  for (const mode of modes) {
    execFileSync(process.execPath, ["--import", "tsx", "startup-runtime-profile.mjs", mode, ...entries], {
      cwd: directory, env, stdio: "inherit", windowsHide: true, timeout: 120000,
    });
  }
}
function verifyC1Experiment(install) {
  const releases = join(approvedCache, "releases");
  const entries = readdirSync(releases).filter(name => /^[a-f0-9]{64}$/.test(name));
  assert.equal(entries.length, 1, "Expected one verified Windows runtime release");
  const source = join(releases, entries[0]);
  const { root: runtimeRoot, node } = JSON.parse(readFileSync(join(source, "runtime.json"), "utf8"));
  assert.equal(runtimeRoot, source);
  const artifact = join(packages, "c1-artifact");
  const repeatArtifact = join(packages, "c1-artifact-repeat");
  const artifactScript = fileURLToPath(new URL("./experiments/c1-artifact.mjs", import.meta.url));
  const probeScript = fileURLToPath(new URL("./experiments/c1-windows-probe.mjs", import.meta.url));
  const bootstrapProbe = fileURLToPath(new URL("./experiments/trusted-bootstrap-probe.mjs", import.meta.url));
  const managedEntryProbe = fileURLToPath(new URL("./experiments/managed-entry-probe.mjs", import.meta.url));
  const invoke = (args, cwd = packages) => {
    const result = spawnSync(node, args, {
      cwd, env: { SystemRoot: process.env.SystemRoot, TEMP: temp, TMP: temp },
      encoding: "utf8", windowsHide: true, timeout: 240000,
    });
    if (result.error) throw result.error;
    assert.equal(result.status, 0, [result.stdout, result.stderr].filter(Boolean).join("\n"));
    return result.stdout;
  };
  const build = directory => invoke([artifactScript, "build", source, directory]).trim().split(/\r?\n/).at(-1);
  const loaderComparison = fileURLToPath(new URL("./experiments/loader-boundary-comparison.mjs", import.meta.url));
  console.log(invoke([loaderComparison]).trim());
  const digest = build(artifact);
  assert.match(digest, /^[a-f0-9]{64}$/);
  assert.equal(build(repeatArtifact), digest, "Repeated builder manifest differs");
  console.log("C1 repeated artifact manifest", digest);

  const layouts = [
    ["strict", approvedCache],
    ["volume-0x4", readFileSync("corporate-volume-cache.txt", "utf8")],
    ["profile-0x1201bf", readFileSync("corporate-c1-profile-child.txt", "utf8")],
  ];
  for (const [name, directory] of layouts) {
    const destination = join(directory, "c1-verified-tree");
    const anchor = name === "strict" ? directory : dirname(directory);
    const marker = join(anchor, "node_modules", "pi-1066-marker");
    mkdirSync(marker, { recursive: true });
    try {
      writeFileSync(join(marker, "package.json"), JSON.stringify({ name: "pi-1066-marker", exports: "./marker.json" }), { flag: "wx" });
      writeFileSync(join(marker, "marker.json"), JSON.stringify({ fixture: "outside-data" }), { flag: "wx" });
      invoke([artifactScript, "stage", artifact, digest, destination]);
      console.log(invoke([probeScript, destination, name], directory).trim());
      const observeBootstrap = () => {
        const observation = JSON.parse(invoke([bootstrapProbe, destination, name], directory));
        console.log(JSON.stringify(observation));
        assert.equal(observation.status, "observed");
        return observation.controls;
      };
      const before = observeBootstrap();
      writeFileSync(join(marker, "package.json"), JSON.stringify({ name: "pi-1066-marker", exports: "./package.json" }));
      const after = observeBootstrap();
      assert.deepEqual(after.closed, before.closed, "Ancestor metadata changed the verified test graph");
      assert.notEqual(after.stock.cjsRequireResolve, before.stock.cjsRequireResolve);
      assert.notEqual(after.stock.esmImportMetaResolve, before.stock.esmImportMetaResolve);
      assert.notEqual(after.stock.findPackageJSON.selectedPath, before.stock.findPackageJSON.selectedPath);
      console.log(invoke([managedEntryProbe, destination, name], directory).trim());
    } finally {
      rmSync(marker, { recursive: true, force: true });
    }
  }
  const failures = [];
  for (const [name, directory] of layouts.slice(1)) {
    const state = mkdtempSync(join(directory, "split-state-"));
    try {
      verify(install, "fresh", state);
      verify(install, "offline", state);
      console.log(JSON.stringify({ probe: "managed-split-state", case: name, status: "passed", codeCache: approvedCache }));
    } catch (error) {
      console.error(JSON.stringify({ probe: "managed-split-state", case: name, status: "failed", error: error.message }));
      failures.push(error);
    } finally {
      rmSync(state, { recursive: true, force: true, maxRetries: 15, retryDelay: 350 });
    }
  }
  if (failures.length) throw new AggregateError(failures, "Split code and state acceptance failed");
}

try {
  npmRun(install, ["install", ...candidates, ...sdk]);
  if (!registry && !baseline) verifyDoctor(install);
  if (process.argv.includes("--direct-only")) {
    verifyDirect(install, "node_modules/pi-better-harness/extensions/subagents/index.ts", "node_modules/pi-better-harness/extensions/background-tasks/index.ts");
    verifyDirectBackground(install, ["background-tasks", "sandbox", "subagents"].map(name => `node_modules/pi-better-harness/extensions/${name}/index.ts`), true);
    const standalone = installStandalone(root);
    verifyDirect(standalone, "node_modules/pi-better-subagents/index.ts", "node_modules/pi-better-background-tasks/src/index.ts");
    verifyDirectBackground(standalone, ["node_modules/pi-better-background-tasks/src/index.ts", "node_modules/pi-better-subagents/index.ts"], true);
    verifyStartupProfile(install, ["subagents", "background-tasks", "supervisor"].map(name => `node_modules/pi-better-harness/extensions/${name}/index.ts`), ["direct", "auto", "mixed"]);
    verifyStartupProfile(standalone, ["node_modules/pi-better-subagents/index.ts", "node_modules/pi-better-background-tasks/src/index.ts"], ["auto"]);
  } else {
    if (defaultCache) assert.equal(existsSync(defaultCache), false, "npm installation selected a runtime cache");
    const manifest = join(install, "node_modules/pi-better-harness/package.json");
    const harness = JSON.parse(readFileSync(manifest));
    const installed = createRequire(manifest);
    if (registry) assert.equal(harness.version, process.argv[3]);
    console.log("Installed Harness", harness.version, "as", username, homedir, "on", release(), "from", candidates);
    for (const name of ["pi-better-subagents", "pi-better-background-tasks", "pi-better-server"]) {
      const dependency = JSON.parse(readFileSync(installed.resolve(name + "/package.json")));
      assert.equal(dependency.version, harness.dependencies[name]);
      console.log(name, dependency.version);
    }
    if (!baseline && sandboxBaseline) {
      const pi = JSON.parse(readFileSync(join(install, "node_modules/@earendil-works/pi-coding-agent/package.json")));
      console.log("Host Node", process.version, process.arch, "Pi", pi.version);
      verify(install);
    } else if (!baseline) {
      if (!process.argv.includes("--batch-session")) verifyBootstrap(install);
      verify(install);
      if (defaultCache) {
        assert.ok(readdirSync(join(defaultCache, "releases")).length, "first launch did not populate the default cache");
        verifyDirectBackground(install, ["node_modules/pi-better-harness/extensions/background-tasks/index.ts"]);
        verify(install, "fallback");
        assert.equal(existsSync(join(approvedCache, "releases")), false);
        verify(install, "switch-cache");
        assert.ok(readdirSync(join(approvedCache, "releases")).length, "cold start did not populate the override cache");
        if (process.argv.includes("--c1-experiment")) verifyC1Experiment(install);
      }
      const reinstall = join(packages, "clean reinstall");
      mkdirSync(reinstall);
      npmRun(reinstall, ["install", ...candidates, ...sdk]);
      verify(reinstall, "offline");

      const upgrade = join(packages, "registry upgrade");
      mkdirSync(upgrade);
      npmRun(upgrade, ["install", "pi-better-harness@0.63.6", ...sdk]);
      npmRun(upgrade, ["install", ...candidates]);
      verify(upgrade, "offline");
    }
    // Finish Managed acceptance before the ACL fixture uses the same runner and test volume.
    if (corporate) {
      verifyCorporateAuto(install, "node_modules/pi-better-harness/extensions/subagents/index.ts",
        dirname(installed.resolve("pi-better-subagents/package.json")), "harness");
      const standalone = installStandalone(packages);
      verifyCorporateAuto(standalone, "node_modules/pi-better-subagents/index.ts", "node_modules/pi-better-subagents", "standalone");
      if (!baseline && !sandboxBaseline && defaultCache) {
        verifyDirectBackground(standalone, ["node_modules/pi-better-background-tasks/src/index.ts"]);
      }
    }
    if (baseline) console.log("Baseline observation complete");
  }
} catch (error) {
  console.error("Installed-package acceptance failed", error);
  throw error;
} finally {
  // The service releases its logs and SQLite handles after the idle timeout.
  for (const path of new Set([root, packages])) {
    try { rmSync(path, { recursive: true, force: true, maxRetries: 15, retryDelay: 350 }); }
    catch (error) { console.error("Installed-package cleanup failed", path, error); process.exitCode = 1; }
  }
}
