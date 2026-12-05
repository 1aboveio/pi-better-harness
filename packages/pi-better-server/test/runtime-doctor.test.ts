import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { probePrivateStorage, probeProcess } from "../src/runtime/doctor-probe.ts";
import { ensureWindowsDirectory } from "../src/runtime/windows-directory.ts";

const project = fileURLToPath(new URL("../../../", import.meta.url));
const cli = join(project, "packages/pi-better-harness/bin/pi-better-doctor.mjs");
const windows = process.platform === "win32";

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
    const run = (args: string[]) => {
      const child = spawnSync(process.execPath, [cli, ...args], { env, timeout: 30000, cwd: project, encoding: "utf8" });
      assert.equal(child.status, 0, child.stderr);
      assert.equal(child.stdout.includes(root), false);
      assert.equal(child.stdout.includes(secret), false);
      return child.stdout;
    };
    const json = run(["--json"]);
    const report = JSON.parse(json);
    assert.equal(report.schemaVersion, 1);
    assert.equal(report.mode, "passive");
    assert.equal(report.redacted, true);
    assert.deepEqual(report.checks.find((c: { id: string }) => c.id === "direct.mode")?.evidence, { mode: "direct", source: "legacy-settings" });
    assert.match(run([]), /mode=direct source=legacy-settings/);
    assert.equal(readFileSync(legacy, "utf8"), config);
    assert.deepEqual(readdirSync(agent), ["extensions"]);
    assert.equal(existsSync(transport), false);
    assert.equal(existsSync(join(root, secret)), false);
    assert.deepEqual(readdirSync(temp), []);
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
