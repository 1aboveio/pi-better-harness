import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { createRequire } from "node:module";
import { release, userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { corporateTimeline } from "./fixtures/windows-corporate-timeline.mjs";
import { validateCandidatePacks } from "./fixtures/windows-runtime-generation.mjs";

assert.equal(process.platform + "-" + process.arch, "win32-x64");
const { homedir, username } = userInfo();
assert.ok(["pi product test", "piwintest"].includes(username.toLowerCase()), "Expected a disposable ordinary test account");
assert.doesNotMatch(execFileSync("whoami.exe", ["/groups", "/fo", "csv"], { encoding: "utf8" }), /S-1-5-32-544/);
const registry = process.argv[2] === "--registry";
const sandboxBaseline = process.argv.includes("--sandbox-baseline");
const corporate = process.argv.includes("--corporate-profile");
const timelineEnabled = corporate && process.argv.includes("--corporate-timeline");
const baseline = process.argv.includes("--baseline");
const directOnly = process.argv.includes("--direct-only");
const directSuite = process.argv.find(arg => arg.startsWith("--direct-suite="))?.slice("--direct-suite=".length);
const option = name => {
  const matches = process.argv.slice(3).filter(arg => arg.startsWith(`${name}=`));
  assert.ok(matches.length <= 1, `Duplicate ${name}`);
  return matches[0]?.slice(name.length + 1);
};
const harnessCheck = option("--harness-check") ?? "all";
assert.ok(["all", "direct", "generation", "embedded"].includes(harnessCheck) &&
  (harnessCheck === "all" || directSuite === "harness"), "Invalid installed Harness check");
const embeddedStage = option("--embedded-stage");
const embeddedNext = option("--embedded-next-packs");
const embeddedEvidence = option("--embedded-evidence");
const embeddedApproval = option("--embedded-approval");
const embeddedApprovalSha256 = option("--embedded-approval-sha256");
const embeddedStageSource = option("--embedded-stage-source");
const embeddedStageSourceSha256 = option("--embedded-stage-source-sha256");
const embeddedAttempt = option("--embedded-attempt");
const embeddedProtectedPipe = process.argv.includes("--embedded-protected-pipe");
const record = corporateTimeline("product", timelineEnabled ||
  (embeddedProtectedPipe && directSuite === "harness" && harnessCheck === "direct"));
const awaitCandidatePacks = process.argv.includes("--await-candidate-packs");
const hostedCheck = option("--hosted-embedded-check");
if (hostedCheck !== undefined) {
  assert.ok(awaitCandidatePacks && ["lifecycle", "policy"].includes(hostedCheck), "Invalid hosted Embedded check");
}
if (awaitCandidatePacks) {
  assert.ok(!registry && harnessCheck === "embedded" && embeddedProtectedPipe && process.argv[2] === "candidate-input/packs" && !embeddedStage,
    "Parallel candidate build requires the hosted Embedded pack handoff");
}
if ([embeddedStage, embeddedNext, embeddedEvidence, embeddedApproval, embeddedApprovalSha256].some(value => value !== undefined)) {
  assert.ok(embeddedStage && embeddedNext && embeddedEvidence && !registry && !corporate && !baseline && !directOnly && !sandboxBaseline,
    "Use --embedded-stage, --embedded-next-packs and --embedded-evidence together with local A packs");
}
if (directSuite !== undefined) {
  assert.ok(directOnly && !registry && !corporate && ["harness", "standalone"].includes(directSuite), "Invalid installed Direct suite");
}
let candidateArchives;
function findCandidatePacks(packs) {
  const files = readdirSync(packs).filter(name => name.endsWith(".tgz")).map(name => join(packs, name));
  candidateArchives = validateCandidatePacks(files, { standalone: directSuite === "standalone", historical: baseline });
  if (sandboxBaseline || corporate) {
    for (const file of files) console.log("Candidate SHA-256", createHash("sha256").update(readFileSync(file)).digest("hex"), file);
  }
  return files;
}
let candidates;
if (registry) {
  assert.match(process.argv[3] ?? "", /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/, "Expected a published Harness version");
  candidates = ["pi-better-harness@" + process.argv[3]];
} else if (!awaitCandidatePacks) candidates = record("candidate-packs", () => findCandidatePacks(resolve(process.argv[2])));
const ancestor = corporate ? join(homedir, "managed-policy-fixture") : homedir;
const root = mkdtempSync(join(ancestor, "Windows managed tools "));
const approvedCache = corporate ? readFileSync("corporate-cache.txt", "utf8") : undefined;
let packages = root;
if (approvedCache) packages = mkdtempSync(join(dirname(approvedCache), "packages-"));
else if (directSuite) packages = mkdtempSync(resolve("exchange", "Windows packages "));
const install = join(packages, "npm install");
const npm = join(dirname(process.execPath), "node_modules/npm/bin/npm-cli.js");
const local = join(homedir, "AppData/Local"), temp = join(local, "Temp");
const redirectedLocal = approvedCache && join(dirname(approvedCache), "LocalAppData");
const defaultCache = redirectedLocal && join(redirectedLocal, "PiBetter", "managed-runtime");
mkdirSync(temp, { recursive: true });
const npmCache = process.argv.includes("--seeded-npm-cache") ? resolve("exchange", "npm-cache") : join(local, "npm-cache");
const env = { ...process.env, USERPROFILE: homedir, LOCALAPPDATA: redirectedLocal || local, APPDATA: join(homedir, "AppData/Roaming"),
  TEMP: temp, TMP: temp, npm_config_cache: npmCache };
delete env.PI_SERVER_RUNTIME_ROOT;
const sdk = ["@earendil-works/pi-coding-agent@1.7.0", "@earendil-works/pi-ai@1.7.0", "@earendil-works/pi-tui@1.7.0"];
function npmRun(directory, args) {
  const cachePolicy = registry ? "--prefer-online" : "--prefer-offline";
  const started = performance.now();
  const logs = directSuite && join(root, "npm-timings");
  try {
    console.log("Running npm", args[0], "in", directory);
    execFileSync(process.execPath, [npm, ...args, "--save-exact", cachePolicy, "--no-audit", "--no-fund",
      ...(logs ? ["--prefix", directory, "--timing", `--logs-dir=${logs}`] : [])], {
      cwd: directory, env, stdio: "inherit", windowsHide: true, timeout: 420000,
    });
  } finally {
    console.log("npm", args[0], "elapsed seconds:", ((performance.now() - started) / 1000).toFixed(1));
    if (logs && existsSync(logs)) {
      const timing = readdirSync(logs).find(name => name.endsWith("-timing.json"));
      if (timing) {
        try {
          const { timers } = JSON.parse(readFileSync(join(logs, timing), "utf8"));
          console.log("npm install timings (ms):", Object.fromEntries(
            Object.entries(timers ?? {}).filter(([name]) => /^(idealTree|reify)(:[A-Za-z]+)?$/.test(name)),
          ));
        } catch {
          console.log("npm did not finish writing phase timings.");
        }
      }
    }
  }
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
function verify(directory, mode = "fresh") {
  const fixtures = [
    ["./fixtures/windows-public-tools.mjs", "windows-public-tools.mjs"],
    ["./fixtures/windows-public-recovery-probe.mjs", "windows-public-recovery-probe.mjs"],
    ["./fixtures/subagent-console.ps1", "subagent-console.ps1"],
    ["../packages/pi-better-server/test/support/subagent-offline-model.ts", "subagent-offline-model.mts"],
  ];
  record("fresh-fixture-copy", () => {
    for (const [source, name] of fixtures) {
      copyFileSync(fileURLToPath(new URL(source, import.meta.url)), join(directory, name));
    }
    copyFileSync(fileURLToPath(new URL("./fixtures/windows-corporate-timeline.mjs", import.meta.url)), join(directory, "windows-corporate-timeline.mjs"));
  });
  const flags = process.argv.includes("--batch-session") ? ["--batch-session"] : [];
  if (timelineEnabled) flags.push("--corporate-timeline=" + (mode === "offline" ? (directory.endsWith("clean reinstall") ? "reinstall" : "upgrade") : mode));
  if (sandboxBaseline) flags.push("--sandbox-baseline");
  if (mode !== "fresh") flags.push("--recover");
  if (mode === "switch-cache") flags.push("--switch-cache");
  if (mode === "fallback") flags.push("--check-fallback");
  let launchEnv = env;
  if (mode === "fallback") launchEnv = { ...env, PI_SERVER_RUNTIME_ROOT: join(ancestor, "rejected-cache") };
  else if (mode !== "fresh" && approvedCache) launchEnv = { ...env, LOCALAPPDATA: ancestor, PI_SERVER_RUNTIME_ROOT: approvedCache };
  record("fresh-public-tools", () => execFileSync(process.execPath, ["--import", "tsx", "windows-public-tools.mjs", root, ...flags], {
    cwd: directory, env: launchEnv, stdio: "inherit", windowsHide: true, timeout: 840000,
  }));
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
  const run = flags => execFileSync(process.env.ComSpec, ["/d", "/c", `node_modules\\.bin\\pi-better-doctor.cmd ${flags}`], {
    cwd: directory, env: doctorEnv, encoding: "utf8", windowsHide: true, timeout: 30000,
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
    record(`startup-profile-${mode}`, () => execFileSync(process.execPath, ["--import", "tsx", "startup-runtime-profile.mjs", mode, ...entries], {
      cwd: directory, env, stdio: "inherit", windowsHide: true, timeout: 120000,
    }));
  }
}
function verifyGeneration(directory) {
  const fixture = "windows-runtime-generation.mjs";
  for (const path of [fixture, "windows-startup-timing.mjs"]) {
    copyFileSync(fileURLToPath(new URL(`./fixtures/${path}`, import.meta.url)), join(directory, path));
  }
  const generationEnv = { ...env, PI_FIXTURE_WINDOWS_STARTUP_TIMING: process.argv.includes("--measure-startup") ? "1" : "0" };
  execFileSync(process.execPath, [fixture, "--generation-test", join(root, "generation"), npm, ...candidates], {
    cwd: directory, env: generationEnv, stdio: "inherit", windowsHide: true, timeout: 420000,
  });
}
function privateEmbeddedEvidence(name) {
  assert.match(name, /^[a-z0-9][a-z0-9_-]{0,63}$/i, "Evidence must be a directory name in the ordinary user's home");
  const home = realpathSync.native(homedir);
  const path = join(home, name);
  const sid = execFileSync("whoami.exe", ["/user", "/fo", "csv", "/nh"], { encoding: "utf8", timeout: 10000 }).match(/S-1-\d+(?:-\d+)+/)?.[0];
  assert.ok(sid, "Cannot determine the ordinary fixture SID");
  if (!existsSync(path)) {
    mkdirSync(path);
    execFileSync(join(process.env.SystemRoot, "System32", "icacls.exe"), [path, "/inheritance:r", "/grant:r", `*${sid}:(OI)(CI)F`],
      { windowsHide: true, timeout: 10000 });
  }
  const powershell = join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  execFileSync(powershell, ["-NoProfile", "-NonInteractive", "-Command", `
    $ErrorActionPreference = 'Stop'
    $item = Get-Item -LiteralPath $env:PI_EMBEDDED_EVIDENCE -Force
    if (!$item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'Evidence directory must be a real directory' }
    $acl = Get-Acl -LiteralPath $item.FullName
    $sid = $env:PI_EMBEDDED_SID
    $type = [System.Security.Principal.SecurityIdentifier]
    if (!$acl.AreAccessRulesProtected -or $acl.GetOwner($type).Value -ne $sid -or
        @($acl.GetAccessRules($true, $true, $type) | Where-Object { $_.IdentityReference.Value -ne $sid }).Count -ne 0) {
      throw 'Evidence directory must have an ordinary-owner-only protected DACL'
    }
  `], { env: { ...process.env, PI_EMBEDDED_EVIDENCE: path, PI_EMBEDDED_SID: sid }, windowsHide: true, timeout: 10000 });
  return path;
}
async function verifyEmbedded(directory, scenario, sdkInstallMs) {
  const { embeddedInvocation } = await import("../packages/pi-better-server/test/support/installed-embedded-stages.mjs");
  const { stage, hosted, launcherMs } = embeddedInvocation({ scenario, hostedCheck, nextPacks: embeddedNext, evidence: embeddedEvidence,
    approval: embeddedApproval, approvalSha256: embeddedApprovalSha256 });
  const tests = join(directory, "test");
  mkdirSync(tests);
  // The staged TypeScript fixtures import the ESM-only Pi SDK packages.
  writeFileSync(join(tests, "package.json"), '{"type":"module"}', { flag: "wx" });
  for (const path of ["installed-embedded.acceptance.mjs", "support/subagent-offline-model.ts", "support/installed-embedded-reload.ts",
    "support/installed-embedded-stages.mjs", "fixtures/agent/extensions/fake.ts"]) {
    const dest = join(tests, path);
    mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(fileURLToPath(new URL(`../packages/pi-better-server/test/${path}`, import.meta.url)), dest);
  }
  for (const path of ["windows-runtime-generation.mjs", "windows-startup-timing.mjs"]) {
    copyFileSync(fileURLToPath(new URL(`./fixtures/${path}`, import.meta.url)), join(directory, path));
  }
  const evidence = embeddedEvidence && privateEmbeddedEvidence(embeddedEvidence);
  if (evidence) assert.ok(!existsSync(join(evidence, `${stage}.json`)), `Evidence already exists for ${stage}`);
  execFileSync(process.execPath, ["windows-runtime-generation.mjs", "--embedded-test", join(root, "embedded"), npm, ...candidates,
    ...(hosted ? [] : [`--stage=${stage}`, `--evidence=${evidence}`, `--next-packs=${resolve(embeddedNext)}`]),
    ...(hostedCheck ? [`--hosted-check=${hostedCheck}`] : []),
    ...(embeddedProtectedPipe ? ["--protected-pipe"] : []),
    ...(embeddedStageSource !== undefined ? [`--stage-source=${resolve(embeddedStageSource)}`] : []),
    ...(embeddedStageSourceSha256 !== undefined ? [`--stage-source-sha256=${embeddedStageSourceSha256}`] : []),
    ...(embeddedAttempt !== undefined ? [`--attempt=${embeddedAttempt}`] : []),
    ...(embeddedApproval ? [`--approval=${resolve(embeddedApproval)}`, `--approval-sha256=${embeddedApprovalSha256}`] : [])], {
    cwd: directory, env: { ...env, PI_TEST_EMBEDDED_SDK_INSTALL_MS: String(sdkInstallMs) }, stdio: "inherit", windowsHide: true, timeout: launcherMs,
  });
}
async function embeddedDiagnostic(layer, phase, error) {
  try {
    const { embeddedFailureKind, writeEmbeddedDiagnostic } = await import("../packages/pi-better-server/test/support/installed-embedded-stages.mjs");
    writeEmbeddedDiagnostic(layer, phase, embeddedFailureKind(error), error);
  } catch { /* Keep the original fixture failure if its diagnostic helper cannot load. */ }
}
async function runProductAcceptance() {
  // Both lifecycle fixtures install the exact candidate in their own Pi npm root.
  if (embeddedStage !== undefined || harnessCheck === "generation" || harnessCheck === "embedded") {
    let phase = "sdk-install";
    try {
      mkdirSync(install);
      const start = performance.now();
      npmRun(install, ["install", ...sdk, "tsx@4.22.3"]);
      const sdkInstallMs = Math.round(performance.now() - start);
      if (awaitCandidatePacks) {
        phase = "candidate-handoff";
        const { waitForCandidatePacks } = await import("./fixtures/windows-runtime-generation.mjs");
        const directory = resolve(process.argv[2]);
        await waitForCandidatePacks(directory);
        candidates = findCandidatePacks(directory);
      }
      if (harnessCheck === "generation") verifyGeneration(install);
      else {
        phase = "embedded-launcher";
        await verifyEmbedded(install, embeddedStage, sdkInstallMs);
      }
    } catch (error) {
      if (embeddedProtectedPipe && harnessCheck !== "generation") await embeddedDiagnostic("fixture", phase, error);
      throw error;
    }
    return;
  }
  let installed, attest;
  if (directSuite !== "standalone") {
    record("npm-candidate", () => {
      mkdirSync(install);
      npmRun(install, ["install", ...candidates, ...sdk]);
    });
    await record("candidate-attestation", async () => {
      attest = await candidateAttestation();
      attest?.(install);
    });
    const manifest = join(install, "node_modules/pi-better-harness/package.json");
    installed = record("installed-package-checks", () => {
      if (defaultCache) assert.equal(existsSync(defaultCache), false, "npm installation selected a runtime cache");
      const harness = JSON.parse(readFileSync(manifest));
      const resolveInstalled = createRequire(manifest);
      if (registry) assert.equal(harness.version, process.argv[3]);
      console.log("Installed Harness", harness.version, "as", username, homedir, "on", release(), "from", candidates);
      for (const name of ["pi-better-subagents", "pi-better-background-tasks", "pi-better-server"]) {
        const dependency = JSON.parse(readFileSync(resolveInstalled.resolve(name + "/package.json")));
        assert.equal(dependency.version, harness.dependencies[name], name);
        console.log(name, dependency.version);
      }
      return resolveInstalled;
    });
    if (directSuite === "harness") {
      const failures = [];
      const checks = [["runtime-doctor", verifyDoctor]];
      if (harnessCheck === "all") checks.push(["runtime-generation", verifyGeneration], ["runtime-embedded", verifyEmbedded]);
      for (const [check, verify] of checks) {
        console.log(JSON.stringify({ check, status: "started" }));
        try {
          if (check === "runtime-doctor") await record("doctor", () => verify(install));
          else await verify(install);
          console.log(JSON.stringify({ check, status: "passed" }));
        } catch (error) {
          failures.push(error);
          console.error(JSON.stringify({ check, status: "failed", message: error.message }), error);
        }
      }
      if (failures.length) throw failures[0];
    } else if (!registry && !baseline) record("doctor", () => verifyDoctor(install));
  }
  if (directOnly) {
    if (directSuite !== "standalone") {
      record("direct-smoke", () => verifyDirect(install, "node_modules/pi-better-harness/extensions/subagents/index.ts", "node_modules/pi-better-harness/extensions/background-tasks/index.ts"));
      record("direct-background", () => verifyDirectBackground(install, ["background-tasks", "sandbox", "subagents"].map(name => `node_modules/pi-better-harness/extensions/${name}/index.ts`), true));
      verifyStartupProfile(install, ["subagents", "background-tasks", "supervisor"].map(name => `node_modules/pi-better-harness/extensions/${name}/index.ts`), ["direct", "auto", "mixed"]);
    }
    if (directSuite !== "harness") {
      const standalone = installStandalone(packages);
      verifyDirect(standalone, "node_modules/pi-better-subagents/index.ts", "node_modules/pi-better-background-tasks/src/index.ts");
      verifyDirectBackground(standalone, ["node_modules/pi-better-background-tasks/src/index.ts", "node_modules/pi-better-subagents/index.ts"], true);
      verifyStartupProfile(standalone, ["node_modules/pi-better-subagents/index.ts", "node_modules/pi-better-background-tasks/src/index.ts"], ["auto"]);
    }
  } else {
    if (!baseline && sandboxBaseline) {
      const pi = JSON.parse(readFileSync(join(install, "node_modules/@earendil-works/pi-coding-agent/package.json")));
      console.log("Host Node", process.version, process.arch, "Pi", pi.version);
      verify(install);
    } else if (!baseline) {
      if (!process.argv.includes("--batch-session")) verifyBootstrap(install);
      record("managed-fresh", () => verify(install));
      if (defaultCache) {
        record("managed-cache-populated", () => assert.ok(readdirSync(join(defaultCache, "releases")).length, "first launch did not populate the default cache"));
        record("direct-background", () => verifyDirectBackground(install, ["node_modules/pi-better-harness/extensions/background-tasks/index.ts"]));
        record("managed-fallback", () => verify(install, "fallback"));
        record("managed-approved-cache-empty", () => assert.equal(existsSync(join(approvedCache, "releases")), false));
        record("managed-cache-switch", () => verify(install, "switch-cache"));
        record("managed-approved-cache-populated", () => assert.ok(readdirSync(join(approvedCache, "releases")).length, "cold start did not populate the override cache"));
      }
      const reinstall = join(packages, "clean reinstall");
      record("npm-reinstall", () => {
        mkdirSync(reinstall);
        npmRun(reinstall, ["install", ...candidates, ...sdk]);
      });
      attest?.(reinstall);
      record("reinstall-offline", () => verify(reinstall, "offline"));

      const upgrade = join(packages, "registry upgrade");
      record("npm-upgrade-old", () => {
        mkdirSync(upgrade);
        npmRun(upgrade, ["install", "pi-better-harness@0.63.6", ...sdk]);
      });
      record("npm-upgrade-new", () => npmRun(upgrade, ["install", ...candidates]));
      attest?.(upgrade);
      record("upgrade-offline", () => verify(upgrade, "offline"));
    }
    // Finish Managed acceptance before the ACL fixture uses the same runner and test volume.
    if (corporate) {
      record("auto-harness", () => verifyCorporateAuto(install, "node_modules/pi-better-harness/extensions/subagents/index.ts",
        dirname(installed.resolve("pi-better-subagents/package.json")), "harness"));
      const standalone = record("npm-standalone", () => installStandalone(packages));
      record("auto-standalone", () => verifyCorporateAuto(standalone, "node_modules/pi-better-subagents/index.ts", "node_modules/pi-better-subagents", "standalone"));
      if (!baseline && !sandboxBaseline && defaultCache) {
        record("direct-background", () => verifyDirectBackground(standalone, ["node_modules/pi-better-background-tasks/src/index.ts"]));
      }
    }
    if (baseline) console.log("Baseline observation complete");
  }
}
async function candidateAttestation() {
  if (registry || baseline) return;
  const entries = Object.values(candidateArchives);
  const generation = Object.fromEntries(entries.map(({ manifest: { name, version } }) => [name, version]));
  const integrity = Object.fromEntries(entries.map(({ file, manifest: { name, version } }) =>
    [`${name}@${version}`, `sha512-${createHash("sha512").update(readFileSync(file)).digest("base64")}`]));
  const goal = candidateArchives["pi-better-goal"];
  const tar = join(process.env.SystemRoot, "System32", "tar.exe");
  const goalPermissionSha256 = goal && createHash("sha256").update(execFileSync(tar,
    ["-xOf", goal.file, "package/src/permission-hold.ts"], { windowsHide: true, timeout: 30000 })).digest("hex");
  const { attestInstalledPackages } = await import("../packages/pi-better-server/test/support/installed-embedded-stages.mjs");
  return directory => attestInstalledPackages(directory, generation, integrity, { hidden: true, goalPermissionSha256 });
}
// A Windows process may still hold a file after the service has stopped.
// Retry the tree with one shared budget and preserve the failing leaf path.
async function removeInstallation(path) {
  const deadline = performance.now() + 42_000;
  for (;;) {
    try {
      await rm(path, { recursive: true, force: true });
      return;
    } catch (error) {
      const remaining = deadline - performance.now();
      if (remaining <= 0 || !["EPERM", "EACCES", "EBUSY", "ENOTEMPTY"].includes(error.code)) throw error;
      await delay(Math.min(500, remaining));
    }
  }
}
try {
  await runProductAcceptance();
} catch (error) {
  console.error("Installed-package acceptance failed", error);
  throw error;
} finally {
  // The service releases its logs and SQLite handles after the idle timeout.
  for (const path of new Set([root, packages])) {
    try { await record("ordinary-cleanup", () => removeInstallation(path)); }
    catch (error) {
      if (embeddedProtectedPipe && (harnessCheck === "embedded" || embeddedStage !== undefined)) {
        // The staged fixture module is outside both ordinary install directories.
        await embeddedDiagnostic("cleanup", "ordinary-cleanup", error);
      }
      console.error("Installed-package cleanup failed", path, error);
      process.exitCode = 1;
    }
  }
}
