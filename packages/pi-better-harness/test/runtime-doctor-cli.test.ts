import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { ensureWindowsDirectory } from "../../pi-better-server/src/runtime/windows-directory.ts";
import type { collectDoctorReport } from "../../pi-better-server/src/runtime/doctor.ts";

const project = fileURLToPath(new URL("../../../", import.meta.url));
const cli = fileURLToPath(new URL("../bin/pi-better-doctor.mjs", import.meta.url));
const windows = process.platform === "win32";
type DoctorReport = Awaited<ReturnType<typeof collectDoctorReport>>;

function stableWindowsPassiveReport(report: DoctorReport) {
  const channels = new Set(["policy.applocker", "policy.code-integrity"]);
  const checks = report.checks.map(check => {
    if (!channels.delete(check.id)) return check;
    const { reason, status, confidence, ...stable } = check;
    // Export collects a fresh report. A bounded live Windows event lookup can change between invocations.
    if (reason === "policy-no-match" || reason === "policy-unavailable") {
      assert.equal(status, "unknown", check.id);
      assert.equal(confidence, "unavailable", check.id);
    } else {
      assert.ok(reason === "policy-audit" || reason === "policy-denial", `${check.id}: ${reason}`);
      assert.equal(status, "warn", check.id);
      assert.equal(confidence, "observed", check.id);
    }
    assert.equal(stable.stage, "execution-policy");
    assert.equal(stable.severity, "warning");
    assert.deepEqual(stable.evidence, { lookbackMinutes: 5, maximumEvents: 32 });
    return stable;
  });
  assert.equal(channels.size, 0, "Both Windows policy channels must be reported");
  return { ...report, checks };
}

test("passive export comparison allows independent Windows policy observations", () => {
  function sample(reason: string): DoctorReport {
    return { schemaVersion: 1, mode: "passive", redacted: true, primaryBlockers: [],
      checks: ["policy.applocker", "policy.code-integrity"].map(id => ({ id, reason, stage: "execution-policy",
        status: "unknown", confidence: "unavailable", severity: "warning", detail: "Checked recent events.",
        evidence: { lookbackMinutes: 5, maximumEvents: 32 } })) };
  }
  assert.deepEqual(stableWindowsPassiveReport(sample("policy-no-match")), stableWindowsPassiveReport(sample("policy-unavailable")));
  assert.throws(() => stableWindowsPassiveReport(sample("policy-denial")), /policy\.applocker/);
});

test("passive Doctor reports saved mode without migrating it, starting workers or sharing private data", () => {
  const parent = windows ? userInfo().homedir : realpathSync(tmpdir());
  const root = mkdtempSync(join(parent, "doctor-private-account-"));
  const secret = "doctor-secret-token-S-1-5-21-12345678-4321";
  try {
    const agent = join(root, "hidden-agent"), transport = join(root, "hidden-server");
    const temp = join(root, "temp");
    const extensions = join(agent, "extensions");
    if (windows) { ensureWindowsDirectory(extensions); ensureWindowsDirectory(temp); }
    else { mkdirSync(extensions, { recursive: true, mode: 0o700 }); mkdirSync(temp, { mode: 0o700 }); }
    const legacy = join(extensions, "pi-better-subagents-config.json");
    const config = JSON.stringify({ executionMode: "direct", unrelated: secret });
    writeFileSync(legacy, config);
    const env = { ...process.env, PI_CODING_AGENT_DIR: agent, PI_SERVER_DIR: transport, NODE_DISABLE_COMPILE_CACHE: "1",
      PI_SERVER_RUNTIME_ROOT: join(root, secret), PI_SUBAGENT_DURABLE_DIR: join(agent, "durable"), OPENAI_API_KEY: secret,
      TMPDIR: temp, TEMP: temp, TMP: temp };
    const run = (args: string[], { printsPath = false } = {}) => {
      const child = spawnSync(process.execPath, [cli, ...args], { env, timeout: 30000, cwd: project, encoding: "utf8" });
      assert.equal(child.status, 0, child.stderr);
      if (!printsPath) assert.equal(child.stdout.includes(root), false);
      assert.equal(child.stdout.includes(secret), false);
      return child.stdout;
    };
    const json = run(["--json"]);
    const report = JSON.parse(json);
    assert.equal(report.schemaVersion, 1);
    assert.equal(report.mode, "passive");
    assert.equal(report.redacted, true);
    const checks = new Map<string, { evidence: unknown; reason: string; status: string }>(report.checks.map((c: { id: string }) => [c.id, c]));
    assert.deepEqual(checks.get("direct.mode")?.evidence, {
      mode: "direct", source: "legacy-settings", requestedMode: "direct", effectiveMode: "direct", modeSource: "component",
    });
    assert.equal(checks.get("auto.fallback")?.reason, "no-launch-receipt");
    assert.equal(checks.get("execution.direct")?.status, "not-tested");
    assert.match(run([]), /mode=direct source=legacy-settings/);
    assert.equal(readFileSync(legacy, "utf8"), config);
    assert.deepEqual(readdirSync(agent), ["extensions"]);
    assert.equal(existsSync(transport), false);
    assert.equal(existsSync(join(root, secret)), false);
    assert.deepEqual(readdirSync(temp), []);
    const settingsPath = join(agent, "settings.json");
    const settings = JSON.stringify({ piBetterHarness: {
      runtime: { executionMode: "direct" }, subagents: { executionMode: "auto" }, backgroundTasks: { executionMode: "inherit" },
    } });
    writeFileSync(settingsPath, settings);
    const modern = JSON.parse(run(["--json"]));
    assert.deepEqual(modern.checks.find((c: { id: string }) => c.id === "direct.mode")?.evidence, {
      mode: "auto", source: "harness-settings", requestedMode: "auto", effectiveMode: "auto", modeSource: "component",
    });
    assert.deepEqual(modern.checks.find((c: { id: string }) => c.id === "direct.mode.background-tasks")?.evidence, {
      mode: "direct", source: "harness-settings", requestedMode: "inherit", effectiveMode: "direct", modeSource: "global",
    });
    assert.equal(readFileSync(settingsPath, "utf8"), settings);
    assert.deepEqual(readdirSync(agent).sort(), ["extensions", "settings.json"]);

    const path = run(["--export"], { printsPath: true }).trim();
    assert.equal(realpathSync(dirname(dirname(path))), realpathSync(temp));
    const exported = readFileSync(path, "utf8");
    assert.equal(exported.includes(root), false);
    assert.equal(exported.includes(secret), false);
    const exportedReport = JSON.parse(exported);
    if (windows) assert.deepEqual(stableWindowsPassiveReport(exportedReport), stableWindowsPassiveReport(modern));
    else assert.deepEqual(exportedReport, modern);
    assert.equal(readFileSync(settingsPath, "utf8"), settings);
    assert.equal(readFileSync(legacy, "utf8"), config);
    assert.deepEqual(readdirSync(agent).sort(), ["extensions", "settings.json"]);
    assert.equal(existsSync(transport), false);
    assert.equal(existsSync(join(root, secret)), false);
    if (!windows) {
      assert.equal(statSync(dirname(path)).mode & 0o777, 0o700);
      assert.equal(statSync(path).mode & 0o777, 0o600);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});
