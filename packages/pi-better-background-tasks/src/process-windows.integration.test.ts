import type { ChildProcess } from "node:child_process";
import { channel } from "node:diagnostics_channel";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { Worker } from "node:worker_threads";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveDefaultShell } from "./process.js";
import { readMeta, taskDir } from "./registry.js";
import { spawnTask, startWatchTask } from "./runtime.js";

const windowsDescribe = process.platform === "win32" ? describe : describe.skip;
const taskIds: string[] = [];
const originalShell = process.env.PI_BETTER_BACKGROUND_TASKS_SHELL;
const pi = {} as ExtensionAPI;

afterEach(() => {
  vi.unstubAllEnvs();
  if (originalShell === undefined) delete process.env.PI_BETTER_BACKGROUND_TASKS_SHELL;
  else process.env.PI_BETTER_BACKGROUND_TASKS_SHELL = originalShell;
  for (const id of taskIds.splice(0)) rmSync(taskDir(id), { recursive: true, force: true });
});

windowsDescribe("Windows process integration", () => {
  it("loads the native process API in a worker with Git Bash's uppercase SYSTEMROOT", async () => {
    const env = { ...process.env };
    for (const key of Object.keys(env)) {
      if (key.toUpperCase() === "SYSTEMROOT") delete env[key];
    }
    env.SYSTEMROOT = process.env.SystemRoot ?? process.env.SYSTEMROOT;
    const module = new URL("./shared-windows-native.mjs", import.meta.url).href;
    const worker = new Worker(`
      const { parentPort, workerData } = require("node:worker_threads");
      import(workerData).then(({ windowsProcessStart }) => parentPort.postMessage(windowsProcessStart(process.pid)));
    `, { eval: true, env, workerData: module });
    try {
      const [start] = await once(worker, "message");
      expect(start).toMatch(/^\d+$/);
    } finally {
      await worker.terminate();
    }
  });

  it.each(["effective settings", "legacy settings file"])("runs spawns and watches with shellPath from %s", async (source) => {
    delete process.env.PI_BETTER_BACKGROUND_TASKS_SHELL;
    const bash = resolveDefaultShell();
    const directory = dirname(bash);
    // Preserve a different path spelling for a working Bash beside its DLLs.
    const configured = `${directory}\\..\\${basename(directory)}\\${basename(bash)}`;
    const agentDir = mkdtempSync(join(tmpdir(), "bbt-shell-"));
    vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
    const host = (source === "effective settings"
      ? { getSettings: () => ({ shellPath: configured }) }
      : {}) as ExtensionAPI;
    if (source === "legacy settings file") {
      writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ shellPath: configured }));
    }
    // The runner also has a standard Git Bash. A successful command alone
    // cannot distinguish that fallback from the session's configured shell.
    const children: ChildProcess[] = [];
    const onChild = (message: unknown) => children.push((message as { process: ChildProcess }).process);
    const spawns = channel("child_process");
    spawns.subscribe(onChild);
    try {
      const task = spawnTask(host, { command: "uname -s", callback: false }, process.cwd());
      taskIds.push(task.id);
      expect(await waitForMeta(task.id, value => value?.status === "succeeded", 25_000)).toMatchObject({ lastExitCode: 0 });
      expect(children.find(child => child.pid === task.pid)?.spawnfile).toBe(configured);
      expect(readFileSync(task.logPath, "utf8")).toMatch(/MINGW|MSYS/i);

      const watch = startWatchTask(host, {
        command: "uname -s; echo configured-watch", callback: false, interval_seconds: 1,
        success_when: { type: "stdout_contains", value: "configured-watch" },
      }, process.cwd());
      taskIds.push(watch.id);
      expect(watch.launchArgv).toEqual([configured, "-lc", "uname -s; echo configured-watch"]);
      expect(await waitForMeta(watch.id, value => value?.status === "succeeded", 25_000)).toMatchObject({ lastExitCode: 0 });
    } finally {
      spawns.unsubscribe(onChild);
      rmSync(agentDir, { recursive: true, force: true });
    }
  }, 55_000);

  it("logs a missing-shell spawn error and finalizes task metadata as failed", async () => {
    process.env.PI_BETTER_BACKGROUND_TASKS_SHELL = "Z:\\missing\\pi-background-bash.exe";
    const meta = spawnTask(pi, { command: "echo unreachable", callback: false }, process.cwd());
    taskIds.push(meta.id);

    const terminal = await waitForMeta(meta.id, (value) => value?.status === "failed");

    expect(terminal).toMatchObject({ status: "failed" });
    expect(readFileSync(meta.logPath, "utf8")).toMatch(/spawn error .*code=ENOENT/i);
  });

  it("runs the gated shell path through the Windows log redirect (#619)", async () => {
    delete process.env.PI_BETTER_BACKGROUND_TASKS_SHELL;
    // A semicolon chain is the reported shape: the summary command would make the shell
    // exit 0. The gate script, its command variable and its stderr marker all have to
    // survive the Windows redirect trampoline for the verdict to be truthful here.
    const meta = spawnTask(pi, {
      command: "false; echo summary ok",
      require_successful_steps: true,
      callback: false,
    }, process.cwd());
    taskIds.push(meta.id);

    const terminal = await waitForMeta(meta.id, (value) => value?.status !== "running", 30_000);

    expect(terminal).toMatchObject({ status: "failed", lastExitCode: 1 });
    expect(terminal?.stepGateFailure).toMatchObject({ stepExitCode: 1 });
    const log = readFileSync(meta.logPath, "utf8");
    expect(log).toContain("--- step gate [");
    expect(log).toContain("first failing step exit=1");
    // bash errexit stopped at the failing step; the masking summary never ran.
    expect(log).not.toContain("summary ok");
  }, 30_000);

  it("delivers POSIX-looking raw argv without MSYS2 rewriting", async () => {
    delete process.env.PI_BETTER_BACKGROUND_TASKS_SHELL;
    expect(resolveDefaultShell()).not.toBe("/bin/bash");
    const expected = ["/c", "/opt/x.sh"];
    const meta = spawnTask(pi, {
      shell: false,
      argv: [process.execPath, "-e", "console.log(JSON.stringify(process.argv.slice(1)))", ...expected],
      callback: false,
    }, process.cwd());
    taskIds.push(meta.id);

    const terminal = await waitForMeta(meta.id, (value) => value?.status !== "running");

    expect(terminal).toMatchObject({ status: "succeeded", lastExitCode: 0 });
    expect(readFileSync(meta.logPath, "utf8")).toContain(JSON.stringify(expected));
  });
});

async function waitForMeta(
  id: string,
  done: (meta: ReturnType<typeof readMeta>) => boolean,
  timeoutMs = 10_000,
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const meta = readMeta(id);
    if (done(meta)) return meta;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`task ${id} did not reach the expected state: ${JSON.stringify(readMeta(id))}`);
}
