import { EventEmitter } from "node:events";
import type { ExtensionAPI, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { validateToolArguments } from "@earendil-works/pi-ai";
import { expect, it, vi } from "vitest";
import { BACKGROUND_ADAPTER_REQUEST, BACKGROUND_ADAPTER_VERSION } from "./adapter-contract.js";
import { logPathFor, writeMeta } from "./registry.js";
import type { BackgroundTaskRuntime } from "./runtime.js";
import { FOREGROUND_SANDBOX_POLICY_CHANNEL, FOREGROUND_SANDBOX_POLICY_REQUEST_CHANNEL } from "./sandbox.js";
import { backgroundWireSchema, registerTools } from "./tools.js";
import { backgroundParametersDigest } from "./managed-authority.js";
import type { BackgroundTaskMeta } from "./types.js";

const ssh = { session_id: "login-7" };
const success_when = { type: "exit_code", equals: 0 };
const origin = { cwd: process.cwd(), sessionId: "owner", branchId: null };

function harness({ supported = true, sessionId = origin.sessionId, cwd = origin.cwd, useRealRuntime = false } = {}) {
  const tools = new Map<string, Parameters<ExtensionAPI["registerTool"]>[0]>();
  const events = new EventEmitter();
  const pi = {
    events,
    on() {},
    registerTool(tool: Parameters<ExtensionAPI["registerTool"]>[0]) { tools.set(tool.name, tool); },
  } as unknown as ExtensionAPI;
  events.on("pi-better-ssh:resolve-background-channel", (request) => {
    if (request.cwd === origin.cwd && request.ownerSessionId === origin.sessionId && request.sessionId === ssh.session_id) {
      request.reply({ target: "build.example", identity() { throw new Error("Unexpected identity probe"); },
        run() { throw new Error("Unexpected SSH execution"); } });
    }
  });
  const ctx = { cwd, sessionManager: { getSessionId: () => sessionId } } as ExtensionToolContext;
  const meta: BackgroundTaskMeta = {
    id: "bg_fixture", kind: "process", status: "running", startedAt: Date.now(), spawnPid: process.pid,
    cwd: ctx.cwd, callbackOrigin: origin, logPath: "bg-fixture.log",
  };
  const spawnTask = vi.fn<BackgroundTaskRuntime["spawnTask"]>(() => meta);
  const startWatchTask = vi.fn<BackgroundTaskRuntime["startWatchTask"]>(() => ({ ...meta, kind: "command_watch" }));
  const awaitFirstWatchCheck = vi.fn<BackgroundTaskRuntime["awaitFirstWatchCheck"]>(async () => ({
    exitCode: 0, signal: null, durationMs: 10, stdout: "connection ready", stderr: "",
  }));
  const rebindTask = vi.fn<BackgroundTaskRuntime["rebindTask"]>(async () => meta);
  const stopTask = vi.fn<BackgroundTaskRuntime["stopTask"]>();
  const runtime = { spawnTask, startWatchTask, awaitFirstWatchCheck, stopTask,
    resumeRunningTask: (_pi: ExtensionAPI, saved: BackgroundTaskMeta) => saved, ...(supported && { rebindTask }) };
  registerTools(pi, useRealRuntime ? undefined : runtime, () => undefined, { resumeLocal: false, foregroundSsh: true });
  async function call(name: string, input: Parameters<typeof validateToolArguments>[1]["arguments"], validate = true) {
    const tool = tools.get(name)!;
    const args = validate ? validateToolArguments(tool, { id: "call", type: "toolCall", name, arguments: input }) : input;
    return tool.execute("call", args, undefined, undefined, ctx);
  }
  return { pi, ctx, events, tools, call, spawnTask, startWatchTask, awaitFirstWatchCheck, rebindTask, stopTask };
}

it.each([
  ["bg_task_spawn", {}], ["bg_task_watch", { success_when }],
  ["bg_task", { action: "spawn" }], ["bg_task", { action: "watch", success_when }],
] as const)("passes only the selected connection to %s with %j", async (name, options) => {
  const { pi, call, spawnTask, startWatchTask, awaitFirstWatchCheck } = harness();
  const watch = "success_when" in options;
  const params = { ...options, command: "pwd", ssh, ...(watch ? {} : { remote: { workdir: "/srv/project" } }) };
  const result = await call(name, params);

  expect(result.details).toMatchObject({ id: "bg_fixture" });
  const calls = (watch ? startWatchTask : spawnTask).mock.calls;
  expect(calls).toHaveLength(1);
  const [receivedPi, received, cwd, owner, activeOwner] = calls[0]!;
  expect(receivedPi).toBe(pi);
  expect(received.ssh).toEqual(ssh);
  expect(received.remote).toEqual(params.remote);
  expect(cwd).toBe(origin.cwd);
  expect(owner).toEqual(origin);
  expect(activeOwner?.()).toEqual(origin);
  if (watch) {
    expect(awaitFirstWatchCheck).toHaveBeenCalledWith("bg_fixture", expect.any(Number), undefined);
    expect(result.content[0]).toMatchObject({ text: expect.stringContaining("connection ready") });
  }
});

it("keeps the published Server request schema for every foreground SSH entry", () => {
  const { tools } = harness();
  const server = new Map<string, object>();
  registerTools({ events: new EventEmitter(), on() {}, registerTool(tool: { name: string; parameters: object }) {
    server.set(tool.name, tool.parameters);
  } } as unknown as ExtensionAPI);
  for (const name of ["bg_task_spawn", "bg_task_watch", "bg_task_spawn_batch", "bg_task"]) {
    const parameters = tools.get(name)!.parameters;
    expect(JSON.stringify(parameters)).toContain("session_id");
    expect(JSON.stringify(server.get(name))).not.toContain("session_id");
    expect(backgroundParametersDigest(backgroundWireSchema(parameters))).toBe(backgroundParametersDigest(server.get(name)));
  }
});

it("rejects every connection override alongside an SSH session ID", async () => {
  const { call, spawnTask, startWatchTask } = harness();
  const overrides = { host: "other.example", user: "other", port: 2022, identity_file: "key", jump: "jump.example", options: {} };
  for (const [field, value] of Object.entries(overrides)) {
    const input = { action: "watch", command: "pwd", success_when, ssh: { ...ssh, [field]: value } };
    await expect(call("bg_task", input)).rejects.toThrow(/Validation failed.*bg_task/);
    await expect(call("bg_task", input, false)).rejects.toThrow(`cannot be combined with ssh.${field}`);
  }
  await expect(call("bg_task_spawn", { command: "pwd", ssh: { session_id: "  " } })).rejects.toThrow(/non-empty/);
  await expect(call("bg_task_spawn", { command: "pwd", ssh, remote: { session: "direct" } })).rejects.toThrow(/requires remote tmux/);
  expect(startWatchTask).not.toHaveBeenCalled();
  expect(spawnTask).not.toHaveBeenCalled();
});

it("keeps host-based direct launches available without managed SSH support", async () => {
  const { call, spawnTask } = harness({ supported: false });
  const host = { host: "build.example", jump: "jump.example", options: { ServerAliveInterval: "10" } };
  const remote = { session: "direct" };
  await call("bg_task_spawn", { command: "pwd", ssh: host, remote });
  expect(spawnTask).toHaveBeenCalledWith(expect.anything(), { command: "pwd", ssh: host, remote }, origin.cwd, origin, expect.any(Function));
});

it("passes batch shared SSH settings and whole-object per-job overrides to the runtime", async () => {
  const { call, spawnTask } = harness();
  const host = { host: "build.example" };
  const remote = { session: "direct" };
  const result = await call("bg_task_spawn_batch", {
    shared: { ssh }, jobs: [{ command: "pwd" }, { command: "pwd", ssh: host, remote }],
  });
  expect(result.details).toMatchObject({ launched: [{ job: 1 }, { job: 2 }], failed: [] });
  expect(spawnTask.mock.calls.map(([, params]) => [params.ssh, params.remote])).toEqual([[ssh, undefined], [host, remote]]);
});

it("refuses the entire batch if a later job has an invalid effective SSH session selector or spawn mode", async () => {
  const { call, spawnTask } = harness();
  const shared = { ssh };
  const earlier = { command: "pwd", ssh: { host: "build.example" } };
  await expect(call("bg_task_spawn_batch", {
    shared, jobs: [earlier, { command: "pwd", ssh: { ...ssh, host: "other.example" } }],
  }, false)).rejects.toThrow(/Invalid batch job 2: ssh.session_id cannot be combined/);
  await expect(call("bg_task_spawn_batch", {
    shared, jobs: [earlier, { command: "pwd", remote: { session: "direct" } }],
  })).rejects.toThrow(/Invalid batch job 2: ssh.session_id spawn requires remote tmux/);
  expect(spawnTask).not.toHaveBeenCalled();
});

it("refuses the entire batch when the managed SSH connection belongs to another Pi session", async () => {
  const { call, spawnTask } = harness({ sessionId: "other" });
  await expect(call("bg_task_spawn_batch", { jobs: [{ command: "true" }, { command: "pwd", ssh }] }))
    .rejects.toThrow(/Invalid batch job 2: No live managed SSH connection.*belongs to this Pi session and workspace/);
  expect(spawnTask).not.toHaveBeenCalled();
});

it("rebinds the original task and passes the Pi context and active owner to the runtime", async () => {
  const { pi, ctx, call, rebindTask, spawnTask, startWatchTask } = harness();
  const input = { action: "rebind", id: "bg_fixture", ssh };
  const result = await call("bg_task", input);
  expect(result.details).toEqual({ id: input.id });
  expect(rebindTask).toHaveBeenCalledExactlyOnceWith(pi, input.id, ssh.session_id, ctx, expect.any(Function));
  expect(rebindTask.mock.calls[0]![4]?.()).toEqual(origin);
  expect(spawnTask).not.toHaveBeenCalled();
  expect(startWatchTask).not.toHaveBeenCalled();
});

it("surfaces a refused rebind without falling through to launch or stop", async () => {
  const { call, rebindTask, spawnTask, startWatchTask, stopTask } = harness();
  const rebind = { action: "rebind", id: "bg_fixture", ssh };
  const refused = new Error("The connection does not belong to this workspace");
  rebindTask.mockRejectedValue(refused);

  await expect(call("bg_task", rebind)).rejects.toBe(refused);
  await expect(call("bg_task", { ...rebind, all: true })).rejects.toThrow(/accepts only action, id, and ssh/);
  await expect(call("bg_task", { ...rebind, id: " " })).rejects.toThrow(/requires a background task id/);
  await expect(call("bg_task", { ...rebind, ssh: { host: "build.example" } })).rejects.toThrow(/requires ssh:\{session_id\}/);
  await expect(call("bg_status", rebind)).rejects.toThrow(/Validation failed.*bg_status/);
  await expect(call("bg_task", { ...rebind, action: "stop" })).rejects.toThrow(/only supported for spawning, watching, or rebinding/);
  expect(rebindTask).toHaveBeenCalledTimes(1);
  expect(spawnTask).not.toHaveBeenCalled();
  expect(startWatchTask).not.toHaveBeenCalled();
  expect(stopTask).not.toHaveBeenCalled();
});

function savedManagedTask(id: string): BackgroundTaskMeta {
  return { id, kind: "process", status: "running", startedAt: Date.now(), spawnPid: process.pid,
    cwd: origin.cwd, callbackOrigin: origin, logPath: logPathFor(id), command: "pwd",
    ssh: { host: "build.example", target: "build.example" }, remote: {
      command: "pwd", session: "tmux", managed: { executionId: "original", disconnected: true, startSubmitted: true,
        identity: { hostname: "build", account: "owner" } },
    } };
}

it("checks rebind ownership and current Background permissions before resolving a live channel", async () => {
  const id = "bg_rebind_permissions";
  writeMeta(savedManagedTask(id));
  const input = { action: "rebind", id, ssh };
  const resolveChannel = vi.fn();
  for (const wrongOwner of [{ sessionId: "other" }, { cwd: `${origin.cwd}/other-workspace` }]) {
    const { call, events } = harness({ ...wrongOwner, useRealRuntime: true });
    events.on("pi-better-ssh:resolve-background-channel", resolveChannel);
    await expect(call("bg_task", input)).rejects.toThrow(/only the original Pi session and workspace/i);
  }

  const { call, events } = harness({ useRealRuntime: true });
  const permissions = { enabled: true, commands: false, network: true, projectFiles: "write", outsideProject: "read", storedCredentials: "off" };
  events.on(FOREGROUND_SANDBOX_POLICY_REQUEST_CHANNEL, () => events.emit(FOREGROUND_SANDBOX_POLICY_CHANNEL, {
    state: "disabled", background: { state: "enabled", writableRoot: origin.cwd, denyWrite: [], permissions },
  }));
  events.on("pi-better-ssh:resolve-background-channel", resolveChannel);
  await expect(call("bg_task", input)).rejects.toThrow(/Background tasks profile disables commands/);
  expect(resolveChannel).not.toHaveBeenCalled();
});

it("keeps managed SSH stop owner-only even when the caller passes all:true", async () => {
  const managed = savedManagedTask("bg_managed_stop_owner");
  const host = { ...managed, id: "bg_host_stop_owner", remote: { command: "pwd", session: "tmux" as const } };
  writeMeta(managed);
  writeMeta(host);
  const foreign = harness({ sessionId: "other" });
  const refused = await foreign.call("bg_task_stop", { id: managed.id, all: true });
  expect(refused.content[0]).toMatchObject({ text: expect.stringContaining("Only the original Pi session and workspace") });
  expect(foreign.stopTask).not.toHaveBeenCalled();
  await foreign.call("bg_task_stop", { id: host.id, all: true });
  expect(foreign.stopTask).toHaveBeenCalledExactlyOnceWith(foreign.pi, host.id, expect.any(Function));

  const owner = harness();
  await owner.call("bg_task", { action: "stop", id: managed.id });
  expect(owner.stopTask).toHaveBeenCalledExactlyOnceWith(owner.pi, managed.id, expect.any(Function));
});

it("rejects an unsupported runtime and requests without a native Pi session before dispatch", async () => {
  const unsupported = harness({ supported: false });
  await expect(unsupported.call("bg_task_spawn", { command: "pwd", ssh })).rejects.toThrow(/runtime does not support ssh.session_id/);
  await expect(unsupported.call("bg_task", { action: "rebind", id: "bg_fixture", ssh })).rejects.toThrow(/runtime does not support ssh.session_id/);
  expect(unsupported.spawnTask).not.toHaveBeenCalled();

  const sessionless = harness({ sessionId: "" });
  await expect(sessionless.call("bg_task", { action: "rebind", id: "bg_fixture", ssh })).rejects.toThrow(/requires the owning Pi session and workspace/);
  expect(sessionless.rebindTask).not.toHaveBeenCalled();
});

it("never advertises managed SSH launch or rebind as a sandbox-exempt operation", () => {
  const { events } = harness();
  const reply = vi.fn();
  const request = (name: string, input: Record<string, unknown>) =>
    events.emit(BACKGROUND_ADAPTER_REQUEST, { version: BACKGROUND_ADAPTER_VERSION, name, input, reply });
  request("bg_task_spawn", { command: "true" });
  expect(reply).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ admission: "local-launch" }));
  reply.mockClear();
  request("bg_task_spawn", { command: "pwd", ssh });
  request("bg_task_spawn_batch", { shared: { ssh }, jobs: [{ command: "pwd" }] });
  request("bg_task", { action: "watch", command: "pwd", success_when, ssh });
  request("bg_task", { action: "rebind", id: "bg_fixture", ssh });
  expect(reply).not.toHaveBeenCalled();
});
