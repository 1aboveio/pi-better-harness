import { randomUUID } from "node:crypto";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { expandSshRemoteTaskPreset, type SshRemoteTaskIntent } from "./remote-task-preset.js";
import { assertBackgroundExecutionAllowed, resolveForegroundSandboxPlan } from "./sandbox.js";
import { readMeta, writeMeta } from "./registry.js";
import type { BackgroundTaskCallbackOrigin, CommandResult, ResolvedRemoteTaskMetadata } from "./types.js";

type Binding = NonNullable<ResolvedRemoteTaskMetadata["managed"]>;
type Identity = NonNullable<Binding["identity"]>;
interface Channel {
  target: string;
  retain?(): () => void;
  identity(): Promise<Identity>;
  run(expected: Identity, command: string, maxBufferBytes?: number, timeoutMs?: number): Promise<CommandResult>;
}

export function resolveManagedChannel(pi: ExtensionAPI, owner: BackgroundTaskCallbackOrigin | undefined, ssh: { session_id: string }): Channel {
  if (!owner?.sessionId || !owner.cwd || typeof ssh.session_id !== "string" || !ssh.session_id.trim() ||
      Object.keys(ssh).some(key => key !== "session_id")) throw new Error("Use only ssh.session_id in the owning Pi session and workspace.");
  let channel: Channel | undefined;
  pi.events?.emit("pi-better-ssh:resolve-background-channel", {
    cwd: owner.cwd, ownerSessionId: owner.sessionId, sessionId: ssh.session_id,
    reply: (value: Channel) => { channel = value; },
  });
  if (!channel) throw new Error("No live managed SSH connection with that ID belongs to this Pi session and workspace.");
  return channel;
}

export function managedPreset(pi: ExtensionAPI, channel: Channel,
  intent: Omit<SshRemoteTaskIntent, "ssh"> & { taskId: string }, current: () => boolean,
  binding: Binding = { executionId: randomUUID() }) {
  if (!intent.command?.trim()) throw new Error("command is required when ssh is set");
  if (intent.operation === "spawn" && intent.remote?.session === "direct") throw new Error("Managed SSH jobs require remote tmux.");
  const check = () => {
    if (!current()) throw new Error("SSH task binding expired.");
    const plan = resolveForegroundSandboxPlan(pi, true, intent, intent.operation === "watch" ? "bg_task_watch" : "bg_task_spawn");
    assertBackgroundExecutionAllowed(intent, plan, { remote: true, cwd: intent.cwd });
  };
  const task = expandSshRemoteTaskPreset({ ...intent, ssh: { host: channel.target }, executionId: binding.executionId }, {
    spawn() { throw new Error("Managed SSH cannot open a separate login."); },
    async runOnce(spec, limit, timeout) {
      check();
      if (!binding.identity) {
        const identity = await channel.identity();
        check();
        const meta = readMeta(intent.taskId);
        if (!meta?.remote?.managed || meta.status !== "running" || meta.stopRequestedAt ||
            meta.remote.managed.executionId !== binding.executionId) throw new Error("SSH task is no longer active.");
        binding.identity = meta.remote.managed.identity = identity;
        writeMeta(meta);
      }
      if (!spec.command) throw new Error("Missing remote command.");
      const result = await channel.run(binding.identity, spec.command, limit, timeout);
      if (!current() || result.exitCode === 255 || (result.exitCode === null && !result.timedOut)) {
        throw new Error("SSH operation outcome unknown.");
      }
      return result;
    },
  });
  task.metadata.remote.managed = binding;
  return Object.assign(task, { retainConnection: channel.retain });
}