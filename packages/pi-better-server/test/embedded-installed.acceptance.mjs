// Run explicitly with an installed Pi CLI. Dependencies are installed into disposable state.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { closeSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const pi = process.argv[2];
assert.ok(pi, "Supply the absolute path to the installed Pi CLI");
const evidence = resolve(process.argv[3] ?? join(here, "../../../.work/1111/installed"));
mkdirSync(evidence, { recursive: true, mode: 0o700 });
const root = realpathSync(mkdtempSync(join(evidence, "run-")));
const agent = join(root, "agent"), cwd = join(root, "workspace"), prefix = join(root, "packages");
for (const dir of [agent, cwd, prefix]) mkdirSync(dir, { mode: 0o700 });
const env = { PATH: process.env.PATH, HOME: root, TMPDIR: root, TEMP: root, TMP: root, LC_ALL: "C",
  PI_CODING_AGENT_DIR: agent, PI_OFFLINE: "1", npm_config_cache: process.env.PI_EMBEDDED_NPM_CACHE ?? join(evidence, "npm-cache") };
const reportPath = join(evidence, "installed.json");
const report = { commands: [], fixtureRoot: root };
function run(stage, command, args, workingDir = cwd) {
  const path = join(evidence, `${stage}.log`);
  const output = openSync(path, "w");
  report.commands.push({ stage, command, args, cwd: workingDir, log: path });
  try {
    const result = spawnSync(command, args, { cwd: workingDir, env, stdio: ["pipe", output, output], timeout: 30_000 });
    assert.ok(result.status === 0, `${stage} failed: ${result.error ?? result.signal ?? result.status}\n${readFileSync(path, "utf8").slice(-3000)}`);
    return result.pid;
  } finally { closeSync(output); }
}
try {
  run("pack", "npm", ["pack", "--ignore-scripts", "--json", "--pack-destination", prefix], join(here, ".."));
  const [pack] = JSON.parse(readFileSync(join(evidence, "pack.log"), "utf8"));
  report.package = { name: pack.name, version: pack.version, integrity: pack.integrity };
  run("install", "npm", ["install", "--prefix", prefix, "--no-save", "--ignore-scripts", "--legacy-peer-deps", "--no-audit",
    "--prefer-offline", "--fetch-retries=0", "--fetch-timeout=6000", join(prefix, pack.filename)]);
  const extension = join(prefix, "probe.ts");
  copyFileSync(join(here, "support", "embedded-installed-probe.ts"), extension);
  env.PI_EMBEDDED_REPORT = join(root, "probe.json");
  const pid = run("foreground", pi, ["--mode", "rpc", "--no-session", "--no-extensions", "-e", extension]);
  report.probe = JSON.parse(readFileSync(env.PI_EMBEDDED_REPORT, "utf8"));
  assert.equal(report.probe.firstFailure, undefined, report.probe.firstFailure);
  assert.equal(report.probe.cleanupFailure, undefined);
  assert.equal(report.probe.shutdownFailure, undefined);
  assert.equal(report.probe.foregroundPid, pid);
  assert.equal(report.probe.hostPid, pid);
  assert.equal(report.probe.hostThread, 0);
  assert.deepEqual(report.probe.runtimeArtifacts, []);
  assert.equal(report.probe.terminal.terminal, true);
} catch (error) {
  report.firstFailure = String(error.stack ?? error);
  throw error;
} finally {
  if (!report.probe && env.PI_EMBEDDED_REPORT && existsSync(env.PI_EMBEDDED_REPORT)) {
    report.probe = JSON.parse(readFileSync(env.PI_EMBEDDED_REPORT, "utf8"));
  }
  try {
    const remaining = () => report.probe?.processes?.filter(({ pid }) => {
      try { process.kill(pid, 0); return true; } catch (error) { if (error.code !== "ESRCH") throw error; return false; }
    }) ?? [];
    const deadline = Date.now() + 3000;
    while (remaining().length && Date.now() < deadline) await delay(50);
    assert.deepEqual(remaining(), []);
    rmSync(root, { recursive: true, force: true });
    report.cleaned = true;
  } catch (error) {
    report.cleanupFailure = String(error.stack ?? error);
    if (!report.firstFailure) throw error;
  } finally {
    writeFileSync(reportPath, JSON.stringify(report, null, 2) + "\n");
  }
}
console.log(reportPath);
