import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
  truncateTail,
} from "@earendil-works/pi-coding-agent";
import type { TruncationResult } from "@earendil-works/pi-coding-agent";
import {
  createSshMuxController,
  resolveSshCommand,
  wrapRemoteBashCommand,
} from "./shared-ssh-core/index.js";
import type { CommandResult, CommandSpec, RemoteRunner, SshConnectionParams } from "./shared-ssh-core/index.js";
import type { SshMuxRegistry } from "./mux-registry.js";

const MAX_TIMEOUT_MS = 2_147_483_647;
const REMOTE_CAPTURE_BYTES = DEFAULT_MAX_BYTES * 2;

export interface RemoteBashParams {
  command: string;
  session_id?: string;
  host?: string;
  workdir?: string;
  timeout?: number;
  env?: Record<string, string>;
  user?: string;
  port?: number;
  identity_file?: string;
  jump?: string;
  options?: Record<string, string>;
}

export type RunManagedCommand = (
  id: string,
  command: string,
  run: (spec: CommandSpec) => Promise<CommandResult>,
) => Promise<{ target: string; result: CommandResult }>;

export interface RemoteBashDependencies {
  runManaged?: RunManagedCommand;
  runner: RemoteRunner;
  sessionScope: string;
  controlPathRoot?: string;
  platform?: NodeJS.Platform;
  muxRegistry?: Pick<SshMuxRegistry, "controllerFor">;
  activeProfile?: {
    host: string;
    workdir?: string;
    env?: Record<string, string>;
  };
}

export interface RemoteBashResult {
  session_id?: string;
  output: string;
  exitCode: number | undefined;
  cancelled: boolean;
  timedOut: boolean;
  truncated: boolean;
  target: string;
  workdir?: string;
  mux: {
    state: "up" | "down";
    reused: boolean;
  };
  truncation?: TruncationResult;
  fullOutputPath?: string;
}

export async function executeRemoteBash(
  params: RemoteBashParams,
  dependencies: RemoteBashDependencies,
  signal?: AbortSignal,
): Promise<RemoteBashResult> {
  if (params.session_id !== undefined) {
    if (typeof params.session_id !== "string" || !params.session_id.trim()) throw new Error("remote_bash requires a non-empty session_id.");
    for (const key of ["host", "user", "port", "identity_file", "jump", "options"] as const) {
      if (params[key] !== undefined) throw new Error(`remote_bash cannot combine session_id with ${key}.`);
    }
    if (!dependencies.runManaged) throw new Error("Managed SSH sessions are unavailable.");
    const timeoutMs = resolveTimeoutMs(params.timeout);
    const command = wrapRemoteBashCommand({ command: params.command, workdir: params.workdir, env: params.env });
    if (/[\p{Cc}\p{Cf}]/u.test(command.replaceAll("\n", "").replaceAll("\t", ""))) {
      throw new Error("Managed SSH commands cannot contain hidden control characters.");
    }
    const { target, result } = await dependencies.runManaged(params.session_id, command,
      spec => dependencies.runner.runOnce(spec, REMOTE_CAPTURE_BYTES, timeoutMs, signal));
    return formatRemoteResult(result, {
      session_id: params.session_id, target, mux: { state: "up", reused: true }, workdir: params.workdir,
    }, signal);
  }

  const effectiveParams = applyActiveProfile(params, dependencies.activeProfile);
  const ssh = resolveRemoteBashConnection(effectiveParams);
  const timeoutMs = resolveTimeoutMs(effectiveParams.timeout);
  const remoteCommand = wrapRemoteBashCommand({
    command: effectiveParams.command,
    workdir: effectiveParams.workdir,
    env: effectiveParams.env,
  });
  const resolved = resolveSshCommand({ command: remoteCommand, ssh });
  const mux = dependencies.muxRegistry
    ? dependencies.muxRegistry.controllerFor(resolved, dependencies.sessionScope)
    : createSshMuxController({
      ...resolved,
      runner: dependencies.runner,
      sessionScope: dependencies.sessionScope,
      ...(dependencies.platform !== undefined ? { platform: dependencies.platform } : {}),
      ...(dependencies.controlPathRoot ? { controlPathRoot: dependencies.controlPathRoot } : {}),
    });
  const muxState = await mux.ensure();
  const commandResult = await dependencies.runner.runOnce(
    mux.withMux(resolved.commandSpec),
    REMOTE_CAPTURE_BYTES,
    timeoutMs,
    signal,
  );
  return formatRemoteResult(commandResult, {
    target: resolved.identity.target,
    mux: { state: muxState.state, reused: muxState.reused },
    workdir: effectiveParams.workdir,
  }, signal);
}

function formatRemoteResult(
  commandResult: CommandResult,
  connection: Pick<RemoteBashResult, "session_id" | "target" | "mux" | "workdir">,
  signal?: AbortSignal,
): RemoteBashResult {
  const combinedOutput = commandResult.outputCapture?.output ?? `${commandResult.stdout}${commandResult.stderr}`;
  const retainedTruncation = truncateTail(combinedOutput, {
    maxLines: DEFAULT_MAX_LINES,
    maxBytes: DEFAULT_MAX_BYTES,
  });
  const truncation = commandResult.outputCapture
    ? {
      ...retainedTruncation,
      totalBytes: commandResult.outputCapture.totalBytes,
      totalLines: commandResult.outputCapture.totalLines,
    }
    : retainedTruncation;
  const cancelled = commandResult.timedOut === true || signal?.aborted === true;
  const fullOutputPath = truncation.truncated
    ? commandResult.outputCapture?.fullOutputPath ?? persistFullOutput(`${commandResult.stdout}${commandResult.stderr}`)
    : undefined;

  return {
    output: truncation.content,
    exitCode: cancelled ? undefined : commandResult.exitCode ?? undefined,
    cancelled,
    timedOut: commandResult.timedOut === true,
    truncated: truncation.truncated,
    ...connection,
    ...(truncation.truncated ? { truncation } : {}),
    ...(fullOutputPath ? { fullOutputPath } : {}),
  };
}

function applyActiveProfile(
  params: RemoteBashParams,
  profile: RemoteBashDependencies["activeProfile"],
): RemoteBashParams {
  if (!profile) return params;
  const env = profile.env || params.env
    ? { ...profile.env, ...params.env }
    : undefined;
  return {
    ...params,
    host: params.host ?? profile.host,
    workdir: params.workdir ?? profile.workdir,
    ...(env ? { env } : {}),
  };
}

export function resolveRemoteBashConnection(params: RemoteBashParams): SshConnectionParams {
  const rawHost = params.host?.trim();
  if (!rawHost) {
    throw new Error("remote_bash requires host (an SSH Host alias or user@host); no active SSH profile is available");
  }
  if (/\s/.test(rawHost)) {
    throw new Error("remote_bash host must not contain whitespace");
  }

  const separator = rawHost.lastIndexOf("@");
  const embeddedUser = separator > 0 ? rawHost.slice(0, separator) : undefined;
  const host = separator > 0 ? rawHost.slice(separator + 1) : rawHost;
  if (!host || (separator === 0)) {
    throw new Error("remote_bash host must be an SSH Host alias or user@host");
  }
  if (embeddedUser && params.user && embeddedUser !== params.user) {
    throw new Error(`remote_bash user ${JSON.stringify(params.user)} conflicts with host user ${JSON.stringify(embeddedUser)}`);
  }

  return {
    host,
    ...(params.user || embeddedUser ? { user: params.user ?? embeddedUser } : {}),
    ...(params.port !== undefined ? { port: params.port } : {}),
    ...(params.identity_file !== undefined ? { identity_file: params.identity_file } : {}),
    ...(params.jump !== undefined ? { jump: params.jump } : {}),
    ...(params.options !== undefined ? { options: params.options } : {}),
  };
}

function resolveTimeoutMs(timeoutSeconds: number | undefined): number | undefined {
  if (timeoutSeconds === undefined) return undefined;
  if (!Number.isFinite(timeoutSeconds) || timeoutSeconds <= 0) {
    throw new Error("remote_bash timeout must be a positive finite number of seconds");
  }
  const timeoutMs = timeoutSeconds * 1000;
  if (timeoutMs > MAX_TIMEOUT_MS) {
    throw new Error(`remote_bash timeout must not exceed ${MAX_TIMEOUT_MS / 1000} seconds`);
  }
  return timeoutMs;
}

function persistFullOutput(output: string): string {
  const directory = mkdtempSync(join(tmpdir(), "pi-remote-bash-"));
  const path = join(directory, "output.log");
  writeFileSync(path, output, "utf8");
  return path;
}
