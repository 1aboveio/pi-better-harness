import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { collectDoctorReport, formatDoctorReport } from "../src/runtime/doctor.ts";
import { observeWindowsPolicy, probePrivateStorage, probeProcess, type ExecutePolicyCommand } from "../src/runtime/doctor-probe.ts";
import { ensureWindowsDirectory } from "../src/runtime/windows-directory.ts";
import { windowsApi } from "../src/runtime/windows-native.ts";
import type { RuntimeModeStatus } from "../src/runtime/domain/subagents/shared-runtime-mode.ts";
import { acquireMutationStore } from "../src/runtime/mutation-store.ts";
import { checkEmbeddedCandidate } from "../src/runtime/embedded-preflight.ts";
import { openSharedBackground } from "../src/runtime/shared-background.ts";

const windows = process.platform === "win32";

test("Embedded Doctor uses live durable evidence and redacts candidate diagnostics", { skip: windows }, async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "doctor-embedded-upgrade-")));
  const durableOverride = process.env.PI_SUBAGENT_DURABLE_DIR;
  delete process.env.PI_SUBAGENT_DURABLE_DIR;
  t.after(() => {
    if (durableOverride !== undefined) process.env.PI_SUBAGENT_DURABLE_DIR = durableOverride;
    rmSync(root, { recursive: true, force: true });
  });
  const shared = openSharedBackground(root, "doctor-fixture");
  const lease = acquireMutationStore(shared.root, true);
  try {
    const sdkDirectory = fileURLToPath(new URL("../../../node_modules/@earendil-works/pi-coding-agent/", import.meta.url));
    const contract = JSON.parse(readFileSync(new URL("../src/runtime/embedded-preflight.json", import.meta.url), "utf8"));
    const candidate = { abi: process.versions.modules, node: ">=22.19.0", sdk: ">=1.0.0", contract };
    const context = { agentDir: root, root: shared.root, instanceId: shared.owner.instance, sdkDirectory,
      projectTrusted: () => false, sharedSubagents: true };
    const check = (changes: Partial<typeof candidate> = {}) => Object.fromEntries(
      checkEmbeddedCandidate({ ...candidate, ...changes }, context).map(item => [item.id, item.status]));
    assert.deepEqual(check(), { abi: "pass", sdk: "pass", capabilities: "pass", policy: "pass", ownership: "pass", durable: "pass" });
    assert.equal(check({ abi: "different" }).abi, "fail");
    assert.equal(check({ sdk: ">=100.0.0" }).sdk, "fail");
    assert.equal(check({ contract: { ...contract, schemas: [99] } }).durable, "fail");
    assert.equal(check({ contract: { ...contract, capabilities: [] } }).capabilities, "fail");
    assert.equal(check({ contract: { ...contract, policy: 99 } }).policy, "fail");
    const harnessManifest = fileURLToPath(new URL("../../pi-better-harness/package.json", import.meta.url));
    const required = checkEmbeddedCandidate({ ...candidate, abi: "secret raw value" }, context);
    const report = await collectDoctorReport({ harnessManifest, agentDir: root, embeddedUpgrade: { installedBuild: "a".repeat(64),
      servingBuild: "b".repeat(64), serverVersion: "3.0.0", status: "blocked", required, risks: [] } });
    assert.ok(report.primaryBlockers.includes("execution.embedded.upgrade.abi"));
    assert.equal(report.checks.find(item => item.id === "execution.embedded.upgrade")?.evidence.installedBuild, "a".repeat(64));
    assert.match(formatDoctorReport(report), /servingBuild=b{64}/);
    assert.doesNotMatch(formatDoctorReport(report), /secret raw value/);
  } finally { lease.release(); }
});

test("Doctor distinguishes observed fallback, refused Direct preflight and untested backends", async () => {
  const root = mkdtempSync(join(windows ? userInfo().homedir : realpathSync(tmpdir()), "doctor-modes-test-"));
  const privateMessage = "private raw error from a runtime launch";
  const fallback = { reason: "infrastructure-unavailable", stage: "runtime-cache-root", admission: "not-submitted", message: privateMessage } as const;
  const runtimeModes: RuntimeModeStatus[] = [
    { version: 1, component: "subagents", requestedMode: "auto", effectiveMode: "auto", source: "component", backend: "direct", fallback,
      backends: { managed: { supported: true, availability: { status: "unavailable", failure: fallback } },
        direct: { supported: true, availability: { status: "available" } } } },
    { version: 1, component: "backgroundTasks", requestedMode: "inherit", effectiveMode: "auto", source: "default",
      backends: { managed: { supported: true, availability: { status: "untested" } },
        direct: { supported: true, availability: { status: "unavailable", failure: { ...fallback, reason: "unsafe-trust-boundary", stage: "shared-runtime-state" } } } } },
  ];
  try {
    const harnessManifest = fileURLToPath(new URL("../../pi-better-harness/package.json", import.meta.url));
    const report = await collectDoctorReport({ harnessManifest, agentDir: join(root, "absent-agent"), runtimeModes });
    const check = (id: string) => report.checks.find(check => check.id === id);
    assert.equal(check("auto.fallback")?.reason, "fallback-observed");
    assert.deepEqual(check("auto.fallback")?.evidence, {
      backend: "direct", failureReason: "infrastructure-unavailable", failureStage: "runtime-cache-root", admission: "not-submitted",
    });
    assert.equal(check("execution.managed.background-tasks")?.status, "not-tested");
    assert.equal(check("execution.direct.background-tasks")?.evidence.failureReason, "unsafe-trust-boundary");
    assert.equal(check("auto.fallback.background-tasks")?.reason, "no-launch-receipt");
    assert.ok(!JSON.stringify(report).includes(privateMessage));
    assert.ok(!formatDoctorReport(report).includes(privateMessage));
    assert.deepEqual(readdirSync(root), []);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("probe bounds a real child, handles refusal and cancellation, and cleans its own storage", async () => {
  const root = mkdtempSync(join(windows ? userInfo().homedir : realpathSync(tmpdir()), "doctor-probe-test-"));
  const retained = join(root, "keep");
  writeFileSync(retained, "retained");
  try {
    const check = (file: string, args: string[], signal?: AbortSignal, timeout?: number) =>
      probePrivateStorage(root, (cwd, env) => probeProcess(file, args, cwd, env, signal, timeout));
    assert.deepEqual(await check(process.execPath, ["--version"]), { reason: "exited-zero", cleanup: true });
    assert.deepEqual(await check(join(root, "absent"), []), { reason: "spawn-error", cleanup: true });
    assert.deepEqual(await check(process.execPath, ["-e", "setInterval(() => {}, 1000)"], undefined, 100), { reason: "timeout", cleanup: true });
    const controller = new AbortController();
    const pending = check(process.execPath, ["-e", "setInterval(() => {}, 1000)"], controller.signal);
    controller.abort();
    assert.deepEqual(await pending, { reason: "cancelled", cleanup: true });
    assert.deepEqual(readdirSync(root), ["keep"]);
    assert.equal(readFileSync(retained, "utf8"), "retained");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("Windows policy targets stay literal and a denied launch is not retried", async () => {
  const temp = mkdtempSync(join(windows ? userInfo().homedir : realpathSync(tmpdir()), "doctor-policy-storage-"));
  if (windows) ensureWindowsDirectory(temp, false);
  const existingRoot = process.env.SystemRoot;
  process.env.SystemRoot ??= "C:\\Windows";
  try {
    const first = "C:\\Program Files\\node.exe";
    const second = "C:\\O'Brien & $cache\\node.exe";
    const third = "C:\\Pi\\pi.exe";
    const commands: string[][] = [];
    const policyCommand = (options: Parameters<ExecutePolicyCommand>[2]) => {
      const scratch = options.env?.TEMP;
      assert.ok(scratch);
      assert.equal(dirname(scratch), temp);
      assert.equal(options.env?.TMP, scratch);
      assert.equal(options.env?.TMPDIR, scratch);
      writeFileSync(join(scratch, "policy-probe.ps1"), "");
    };
    const observed = await observeWindowsPolicy([first, second, third], undefined, async (_file, command, options) => {
      commands.push(command);
      policyCommand(options);
      assert.deepEqual([options.env?.PI_DOCTOR_EXECUTABLE_1, options.env?.PI_DOCTOR_EXECUTABLE_2, options.env?.PI_DOCTOR_EXECUTABLE_3],
        [first, second, third]);
      return { stdout: "unavailable\r\nno-match\r\n" };
    }, temp);
    assert.deepEqual(observed, ["unavailable", "no-match"]);
    assert.deepEqual(readdirSync(temp), []);
    const denied = await observeWindowsPolicy([third], undefined, async (_file, command, options) => {
      commands.push(command);
      policyCommand(options);
      throw Object.assign(new Error("Policy query denied"), { code: "EACCES" });
    }, temp);
    assert.deepEqual(denied, ["unavailable", "unavailable"]);
    assert.deepEqual(readdirSync(temp), []);
    assert.equal(commands.length, 2);
    assert.deepEqual(commands[0], commands[1]);
  } finally {
    if (existingRoot === undefined) delete process.env.SystemRoot;
    else process.env.SystemRoot = existingRoot;
    rmSync(temp, { recursive: true, force: true });
  }
});

test("Windows layout execute denial survives cleanup and prevents any later launch", { skip: !windows }, async t => {
  const root = mkdtempSync(join(userInfo().homedir, "doctor-execute-denial-"));
  const cache = join(root, "cache"), temp = join(root, "temp"), modules = join(root, "node_modules");
  const harnessManifest = join(root, "package.json");
  const subagents = join(modules, "pi-better-subagents"), sdk = join(modules, "sdk");
  const piManifest = join(sdk, "package.json");
  const previous = { ...process.env };
  try {
    for (const path of [join(cache, "locks"), join(cache, "releases"), temp, subagents, sdk]) ensureWindowsDirectory(path);
    writeFileSync(harnessManifest, JSON.stringify({ name: "pi-better-harness" }));
    writeFileSync(join(subagents, "package.json"), JSON.stringify({ name: "pi-better-subagents" }));
    writeFileSync(piManifest, JSON.stringify({ name: "@earendil-works/pi-coding-agent", bin: { pi: "pi.mjs" } }));
    writeFileSync(join(sdk, "pi.mjs"), "");
    writeFileSync(join(subagents, "child-runtime.mjs"), "");
    delete process.env.PI_SERVER_COMMAND;
    process.env.PI_SERVER_RUNTIME_ROOT = cache;
    process.env.TEMP = process.env.TMP = temp;

    const options = { harnessManifest, piManifest, agentDir: join(root, "agent"), probe: true };
    let launchCalls = 0, policyCalls = 0, executeAccessCalls = 0;
    const operations = {
      runProbeProcess: async () => { launchCalls++; return "exited-zero"; },
      executePolicyCommand: async () => { policyCalls++; return { stdout: "no-match no-match" }; },
    };
    const control = await collectDoctorReport(options, operations);
    assert.equal(control.checks.find(check => check.id === "probe.direct-launcher")?.status, "pass");
    assert.equal(launchCalls, 1);
    assert.equal(policyCalls, 1);

    const os = windowsApi();
    const originalOpen = os.openPipe;
    const open = t.mock.method(os, "openPipe", (...args: Parameters<typeof os.openPipe>) => {
      if (args[1] === 0x20 && String(args[0]).endsWith("\\check.exe")) {
        executeAccessCalls++;
        return -1n;
      }
      return originalOpen(...args);
    });
    const lastError = t.mock.method(os, "lastError", () => 5);
    try {
      const report = await collectDoctorReport(options, operations);
      const layout = report.checks.find(check => check.id === "probe.managed-layout");
      assert.equal(layout?.reason, "os-execution-denied");
      assert.equal(layout.evidence.win32Code, 5);
      for (const id of ["probe.managed-node", "probe.direct-launcher", "policy.applocker", "policy.code-integrity"]) {
        const check = report.checks.find(check => check.id === id);
        assert.equal(check?.status, "not-tested", id);
        assert.equal(check.reason, "prior-os-denial", id);
      }
      assert.equal(report.checks.find(check => check.id === "direct.launcher")?.status, "pass");
      assert.deepEqual({ executeAccessCalls, launchCalls, policyCalls }, { executeAccessCalls: 1, launchCalls: 1, policyCalls: 1 });
      assert.deepEqual(readdirSync(cache).sort(), ["locks", "releases"]);
      assert.deepEqual(readdirSync(temp), []);
    } finally { open.mock.restore(); lastError.mock.restore(); }
  } finally {
    for (const key of ["PI_SERVER_COMMAND", "PI_SERVER_RUNTIME_ROOT", "TEMP", "TMP"]) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
    rmSync(root, { recursive: true, force: true });
  }
});

test("Windows Doctor omits unrelated event contents and marks denied log reads unknown", { skip: !windows }, async () => {
  const { verifyDoctorPolicyEvidence } = await import("../../../scripts/fixtures/windows-doctor-policy.mjs");
  const root = mkdtempSync(join(userInfo().homedir, "doctor-policy-test-"));
  try {
    const harnessManifest = fileURLToPath(new URL("../../pi-better-harness/package.json", import.meta.url));
    await verifyDoctorPolicyEvidence({ collectDoctorReport, formatDoctorReport }, { harnessManifest, agentDir: join(root, "absent-agent") });
  } finally { rmSync(root, { recursive: true, force: true }); }
});
