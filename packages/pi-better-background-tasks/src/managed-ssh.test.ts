import { EventEmitter } from "node:events";
import { createHash } from "node:crypto";
import { execFile, spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { promisify } from "node:util";
import type { ExtensionAPI, ExtensionContext, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import { createDirectBackgroundFrontend } from "./direct-frontend.js";
import { createManagedBackgroundFrontend } from "./managed-frontend.js";
import { registerTools } from "./tools.js";
import { checkpointSshMeta, logPathFor, nextTaskId, readMeta, writeMeta } from "./registry.js";
import { getCallbackBatcher } from "./shared-callback-batcher.js";

const exec = promisify(execFile);
const tmux = spawnSync("which", ["tmux"], { encoding: "utf8" }).stdout?.trim();

it.each([1, 16])("keeps a single watch check scoped to its owner with %i unrelated sessions", async count => {
  const home = mkdtempSync(join(tmpdir(), "ssh-watch-"));
  vi.stubEnv("PI_CODING_AGENT_DIR", home);
  const events = new EventEmitter();
  const pi = { events } as unknown as ExtensionAPI;
  const run = vi.fn(async (_identity: unknown, _command: string) => ({ stdout: "ready", stderr: "", exitCode: 0, signal: null, startedAt: Date.now(), endedAt: Date.now() }));
  events.on("pi-better-ssh:resolve-background-channel", request => {
    if (request.ownerSessionId === "owner") request.reply({ target: "build", identity: async () => ({ hostname: "build", account: "user" }), run });
  });
  const sessions = Array.from({ length: count + 1 }, (_, i) => {
    const sessionId = i ? `unrelated-${i}` : "owner";
    const ctx = { cwd: home, sessionManager: { getSessionId: () => sessionId } } as unknown as ExtensionContext;
    const direct = createDirectBackgroundFrontend(pi);
    const notify = vi.fn();
    direct.onSshChange(notify);
    direct.run(ctx, () => undefined, undefined, true);
    return { ctx, direct, notify };
  });
  try {
    const { ctx, direct, notify } = sessions[0]!;
    const task = direct.run(ctx, () => direct.runtime.startWatchTask(pi, {
      command: "pwd", ssh: { session_id: "connection" }, callback: false, success_when: { type: "exit_code", equals: 0 },
    }, home, { cwd: home, sessionId: "owner" }), undefined, true);
    await vi.waitFor(() => expect(direct.read(() => readMeta(task.id), task.id)?.status).toBe("succeeded"));
    expect(run).toHaveBeenCalledOnce();
    expect(run.mock.calls[0]?.[1]).toBe("pwd");
    expect(notify).toHaveBeenCalled();
    for (const other of sessions.slice(1)) {
      expect(other.notify).not.toHaveBeenCalled();
      expect(other.direct.owns(task.id)).toBe(false);
    }
  } finally {
    await Promise.all(sessions.map(({ direct, ctx }) => direct.close(ctx)));
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  }
});

it.each([false, true])("expires a disconnected watch locally and delivers once (reload=%s)", async reload => {
  const home = mkdtempSync(join(tmpdir(), "ssh-offline-"));
  vi.stubEnv("PI_CODING_AGENT_DIR", home);
  vi.useFakeTimers();
  const events = new EventEmitter();
  const messages: { customType: string; content: string }[] = [];
  const pi = { events, sendMessage: (m: typeof messages[number]) => { messages.push(m); } } as unknown as ExtensionAPI;
  const ctx = { cwd: home, sessionManager: { getSessionId: () => "owner" } } as unknown as ExtensionContext;
  const origin = { cwd: home, sessionId: "owner" };
  const run = vi.fn().mockResolvedValueOnce({ exitCode: 0, signal: null, stdout: "tail", stderr: "",
    startedAt: Date.now(), endedAt: Date.now(), captureTruncated: true, stdoutDiscardedBytes: 3072 })
    .mockRejectedValue(new Error("SSH disconnected"));
  events.on("pi-better-ssh:resolve-background-channel", request => request.reply({ target: "build",
    identity: async () => ({ hostname: "build", account: "user" }), run }));
  let direct = createDirectBackgroundFrontend(pi);
  try {
    const { id } = direct.run(ctx, () => direct.runtime.startWatchTask(pi, {
      command: "check", ssh: { session_id: "connection" }, timeout_seconds: 4, interval_seconds: 1,
      success_when: { type: "exit_code", equals: 0 }, failure_when: { type: "stdout_contains", value: "FAIL" },
    }, home, origin, () => origin), undefined, true);
    const read = () => direct.read(() => readMeta(id), id);
    // Vitest executes timer callbacks in the caller's async context, unlike Node timers.
    const advance = (ms: number) => direct.run(ctx, () => vi.advanceTimersByTimeAsync(ms), undefined, true);
    await advance(1);
    expect(read()).toMatchObject({ status: "running", stdoutDiscardedBytes: 3072, error: expect.stringContaining("failure_when") });
    await advance(1000);
    expect(read()?.remote?.managed?.disconnected).toBe(true);
    if (reload) {
      await direct.close(ctx);
      await vi.advanceTimersByTimeAsync(4000);
      direct = createDirectBackgroundFrontend(pi);
      direct.restoreSsh(ctx);
    }
    await advance(4000);
    await getCallbackBatcher(pi).flush();
    expect(read()).toMatchObject({ status: "timed_out", callbackSentAt: expect.any(Number) });
    // An earlier incomplete check may also trigger a running-task failure alert.
    const completions = messages.filter(m => m.customType === "background-completion-batch");
    expect(completions).toHaveLength(1);
    expect(completions[0]!.content).toContain(id);
    expect(completions[0]!.content).toContain("status=timed_out");
    expect(run).toHaveBeenCalledTimes(2);
  } finally {
    await direct.close(ctx);
    vi.useRealTimers();
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  }
});

it("records an overdue remote job on restore without claiming it was stopped", async () => {
  const home = mkdtempSync(join(tmpdir(), "ssh-overdue-"));
  vi.stubEnv("PI_CODING_AGENT_DIR", home);
  const ctx = { cwd: home, sessionManager: { getSessionId: () => "owner" } } as unknown as ExtensionContext;
  const pi = { events: new EventEmitter() } as unknown as ExtensionAPI;
  const direct = createDirectBackgroundFrontend(pi);
  try {
    const id = direct.run(ctx, () => {
      const id = nextTaskId();
      writeMeta({ id, kind: "process", status: "running", cwd: home, callback: false, spawnPid: process.pid,
        startedAt: Date.now() - 5000, deadlineAt: Date.now() - 1000, logPath: logPathFor(id),
        callbackOrigin: { cwd: home, sessionId: "owner" }, ssh: { host: "build", target: "build" },
        remote: { command: "build", session: "tmux", managed: { executionId: "job", disconnected: true,
          startSubmitted: true, identity: { hostname: "build", account: "user" } } } });
      return id;
    }, undefined, true);
    direct.restoreSsh(ctx);
    expect(direct.read(() => readMeta(id), id)).toMatchObject({ status: "running", stopRequestedAt: expect.any(Number),
      remote: { managed: { pendingStop: "timed_out", disconnected: true } } });
  } finally {
    await direct.close(ctx);
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  }
});

it.skipIf(!tmux || process.platform === "win32")("recovers the same remote job after reload without replaying it or losing log offsets", async () => {
  const home = realpathSync(mkdtempSync("/tmp/bg-ssh-"));
  const socket = join(home, "tmux.sock");
  const project = join(home, "project dir");
  mkdirSync(project);
  writeFileSync(join(home, "tmux"), `#!/bin/sh\nexec "${tmux}" -S "${socket}" -f /dev/null "$@"\n`, { mode: 0o700 });
  vi.stubEnv("PI_CODING_AGENT_DIR", home);
  const ctx = { cwd: home, isIdle: () => true, sessionManager: { getSessionId: () => "original", getBranch: () => [] } } as unknown as ExtensionToolContext;
  const identity = { hostname: "test.example", account: "operator" };
  let starts = 0;
  const messages: string[] = [];
  let channelIdentity = identity;
  let timeoutNextRead = false;
  let refuseRetention = false;
  let retained = 0;
  function open(sessionId: string) {
    const tools = new Map<string, Parameters<ExtensionAPI["registerTool"]>[0]>();
    const events = new EventEmitter();
    const pi = { events, on() {}, sendMessage(m: { content: string }) { messages.push(m.content); },
      registerTool(tool: Parameters<ExtensionAPI["registerTool"]>[0]) { tools.set(tool.name, tool); } } as unknown as ExtensionAPI;
    events.on("pi-better-ssh:resolve-background-channel", request => {
      if (request.sessionId !== sessionId || request.ownerSessionId !== "original" || request.cwd !== home) return;
      request.reply({ target: "build", identity: async () => channelIdentity,
        retain() {
          if (refuseRetention) throw new Error("SSH disconnected after verification");
          retained++;
          return () => { retained--; };
        },
        async run(expected: typeof identity, command: string, maxBuffer = 100 * 1024) {
          expect(expected).toEqual(identity);
          if (command.includes(" new-session -d")) starts++;
          const startedAt = Date.now();
          if (timeoutNextRead && command.includes("next_offset=")) {
            timeoutNextRead = false;
            return { timedOut: true, stdout: "partial", stderr: "", exitCode: null, signal: "SIGTERM", startedAt, endedAt: Date.now() };
          }
          const { stdout, stderr } = await exec("sh", ["-c", command], { cwd: home, timeout: 3000, maxBuffer,
            env: { HOME: home, PATH: `${home}:${process.env.PATH}` } });
          return { stdout, stderr, startedAt, endedAt: Date.now(), exitCode: 0, signal: null };
        },
      });
    });
    const direct = createDirectBackgroundFrontend(pi, undefined, async () => ({ readPermissionSettings: () => ({ background: { enabled: false } }) }));
    const { proxy, host } = createManagedBackgroundFrontend(pi, { direct });
    registerTools(proxy, direct.runtime, () => undefined, { resumeLocal: false, directLocal: direct.isLocal, foregroundSsh: true });
    direct.restoreSsh(ctx);
    return {
      call: (name: string, params: Record<string, unknown>) => tools.get(name)!.execute("call", params, undefined, undefined, ctx),
      meta: (id: string) => direct.read(() => readMeta(id), id),
      flush: () => getCallbackBatcher(pi).flush(),
      interruptImport: (id: string) => direct.read(() => {
        const meta = readMeta(id)!;
        meta.remote!.managed!.pendingLogStart = statSync(meta.logPath).size;
        checkpointSshMeta(meta);
        // Simulate Pi exiting mid-append, before advancing the remote offset.
        appendFileSync(meta.logPath, "0".repeat(100) + "\n");
      }, id),
      close: async () => { host.close(); await direct.close(ctx); },
    };
  }
  let frontend = open("first");
  try {
    const ssh = { session_id: "first" };
    const result = await frontend.call("bg_task_spawn", { ssh, callback: true,
      command: `pwd; tmux wait-for done; awk 'BEGIN {for(i=0;i<3000;i++) printf "%0100d\\n",i}'; echo finished` });
    const { id } = result.details as { id: string };
    await vi.waitFor(() => expect(frontend.meta(id)?.remote?.logOffset).toBe(Buffer.byteLength(home) + 1), { timeout: 5000 });
    const watch = await frontend.call("bg_task_watch", { ssh, command: "pwd", remote: { workdir: project }, callback: false,
      success_when: { type: "stdout_contains", value: project } });
    expect(frontend.meta((watch.details as {id: string}).id)?.status).toBe("succeeded");
    expect(retained).toBe(1);
    frontend.interruptImport(id);
    await frontend.close();
    expect(retained).toBe(0);
    frontend = open("second");
    expect(frontend.meta(id)?.remote?.managed?.disconnected).toBe(true);
    const rebind = { action: "rebind", id, ssh: { session_id: "second" } };
    channelIdentity = { ...identity, account: "different" };
    await expect(frontend.call("bg_task", rebind)).rejects.toThrow(/hostname or account changed/);
    channelIdentity = identity;
    refuseRetention = true;
    await expect(frontend.call("bg_task", rebind)).rejects.toThrow(/SSH disconnected after verification/);
    expect(frontend.meta(id)?.remote?.managed?.disconnected).toBe(true);
    refuseRetention = false;
    timeoutNextRead = true;
    await frontend.call("bg_task", rebind);
    await vi.waitFor(() => expect(frontend.meta(id)?.remote?.managed?.disconnected).toBe(true));
    expect(retained).toBe(0);
    expect(frontend.meta(id)?.remote?.managed?.pendingStop).toBeUndefined();
    await exec(tmux, ["-S", socket, "wait-for", "-S", "done"]);
    await vi.waitFor(() => expect(readFileSync(join(home, ".pi-bg-tmux", executionKey(), "exit"), "utf8")).toMatch(/ 0\n$/));
    function executionKey() { return createHash("sha256").update(frontend.meta(id)!.remote!.managed!.executionId).digest("hex"); }
    await frontend.call("bg_task_stop", { id });
    expect(frontend.meta(id)?.status).toBe("running");
    await frontend.call("bg_task", rebind);
    await vi.waitFor(() => expect(frontend.meta(id)?.status).toBe("succeeded"), { timeout: 5000 });
    expect(retained).toBe(0);
    expect(starts).toBe(1);
    expect(frontend.meta(id)?.remote?.managed?.pendingStop).toBeUndefined();
    expect(frontend.meta(id)?.remote?.logOffset).toBe(Buffer.byteLength(home) + 1 + 303000 + 9);
    const log = readFileSync(frontend.meta(id)!.logPath, "utf8").split("\n");
    expect(log.filter(line => line === home)).toHaveLength(1);
    expect(log.filter(line => line === "0".repeat(100))).toHaveLength(1);
    expect(log).toContain("finished");
    await frontend.flush();
    expect(frontend.meta(id)?.callbackSentAt).toBeTypeOf("number");
    await frontend.close();
    frontend = open("third");
    await frontend.flush();
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain(id);
  } finally {
    await frontend.close();
    spawnSync(tmux, ["-S", socket, "kill-server"], { timeout: 3000 });
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  }
}, 20000);