import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { startSharedEmbeddedBackground } from "../src/runtime/embedded.ts";
import { foregroundProfile } from "../../pi-better-background-tasks/src/shared-runtime-profile.ts";
import { defaultSupervisorDirectory, supervisorPaths } from "../../pi-better-background-tasks/src/supervisor/index.ts";

const fixtures = "../../pi-better-background-tasks/src/test-support/";
const { nativeBackground } = await import(fixtures + "native-background.ts");
const { startWorkRuntime } = await import(fixtures + "work-runtime.ts");

async function until(read: () => Promise<string>, expected: RegExp): Promise<string> {
  const deadline = performance.now() + 5000;
  let text: string;
  do {
    text = await read();
    if (expected.test(text)) return text;
    await delay(50);
  } while (performance.now() < deadline);
  assert.match(text, expected);
  return text;
}

for (const mode of ["embedded", "direct", "managed"] as const) test(`#1230 ${mode} reports a live process through completion`, {
  timeout: 35000, skip: !["linux", "darwin"].includes(process.platform),
}, async t => {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), "bg-clock-")));
  const previous = process.env.PI_CODING_AGENT_DIR;
  const durable = process.env.PI_SUBAGENT_DURABLE_DIR;
  t.after(() => {
    if (durable !== undefined) process.env.PI_SUBAGENT_DURABLE_DIR = durable;
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    rmSync(workspace, { recursive: true, force: true });
  });
  if (mode === "managed") {
    const stop = await startWorkRuntime();
    t.after(stop);
  } else process.env.PI_CODING_AGENT_DIR = workspace;
  const agent = process.env.PI_CODING_AGENT_DIR!;
  if (mode === "direct") {
    writeFileSync(join(agent, "settings.json"), JSON.stringify({ piBetterHarness: { backgroundTasks: { executionMode: mode } } }));
  }
  const profile = foregroundProfile(agent);
  if (mode === "embedded") {
    delete process.env.PI_SUBAGENT_DURABLE_DIR;
    profile.offerEmbedded({ start: () => startSharedEmbeddedBackground(agent) });
    t.after(() => profile.stopEmbedded());
  }
  const harness = await nativeBackground({ cwd: workspace });
  const release = join(workspace, "release");
  try {
    const startup = await profile.start();
    assert.equal(startup.backends.backgroundTasks, mode, JSON.stringify(startup.refusals));
    const launch = await harness.execute("bg_task_spawn", {
      shell: false, callback: false, timeout_seconds: 15,
      argv: [process.execPath, "-e", `
        const fs = require('node:fs');
        console.log('ready');
        const timer = setInterval(() => {
          if (fs.existsSync(process.argv[1])) clearInterval(timer);
        }, 20);
      `, release],
    });
    const id = launch.match(/bgs_[0-9a-f]{20}|bg_[a-z0-9_]+/)?.[0];
    assert.ok(id, launch);
    const status = () => harness.execute("bg_task_status", { id, verbose: true });
    const running = /"status":\s*"running"/;
    assert.match(await status(), running);
    await until(() => harness.execute("bg_task_log", { id }), /ready/);
    const paths = mode === "direct" ? undefined : supervisorPaths(
      mode === "embedded" ? join(profile.embedded()!.root, "supervisor") : defaultSupervisorDirectory(), id);
    if (paths && process.platform === "linux") {
      const claim = JSON.parse(readFileSync(paths.claim, "utf8"));
      assert.match(claim.linuxStartToken, /^[0-9a-f-]{36}:\d+$/);
      // Shift the recorded ps time while preserving the live runner's PID and Linux token.
      assert.equal(typeof claim.pidStartTime, "string");
      writeFileSync(`${paths.claim}.tmp`, JSON.stringify({ ...claim, pidStartTime: "Thu Dec 10 13:38:18 2026" }));
      renameSync(`${paths.claim}.tmp`, paths.claim);
    }
    assert.match(await status(), running);
    if (paths) assert.equal(existsSync(paths.lost), false);
    writeFileSync(release, "finish");
    const result = await until(status, /"status":\s*"succeeded"/);
    assert.match(result, /"(?:lastExitCode|exitCode)":\s*0/);
  } finally {
    writeFileSync(release, "finish");
    await harness.close();
  }
});
