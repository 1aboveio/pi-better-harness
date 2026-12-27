import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
import type { CommandResult, CommandSpec, RemoteRunner, ResolvedSshIdentity, SshConnectionParams } from "./shared-ssh-core/index.js";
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
  automaticLogin?: (identity: ResolvedSshIdentity) => {
    existingId?: string;
    open(): Promise<string>;
  } | undefined;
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
  }
  const effectiveParams = params.session_id === undefined ? applyActiveProfile(params, dependencies.activeProfile) : params;
  const timeoutMs = resolveTimeoutMs(effectiveParams.timeout);
  const remoteCommand = wrapRemoteBashCommand({
    command: effectiveParams.command, workdir: effectiveParams.workdir, env: effectiveParams.env,
  });
  const run = (spec: CommandSpec) => dependencies.runner.runOnce(spec, REMOTE_CAPTURE_BYTES, timeoutMs, signal);
  const managed = async (session: string | (() => Promise<string>)) => {
    if (!dependencies.runManaged) throw new Error("Managed SSH sessions are unavailable.");
    if (/[\p{Cc}\p{Cf}]/u.test(remoteCommand.replaceAll("\n", "").replaceAll("\t", ""))) {
      throw new Error("Managed SSH commands cannot contain hidden control characters.");
    }
    signal?.throwIfAborted();
    const id = typeof session === "string" ? session : await session();
    signal?.throwIfAborted();
    const { target, result } = await dependencies.runManaged(id, remoteCommand, run);
    return formatRemoteResult(result, {
      session_id: id, target, mux: { state: "up", reused: typeof session === "string" }, workdir: effectiveParams.workdir,
    }, signal);
  };
  if (params.session_id !== undefined) return managed(params.session_id);

  const ssh = resolveRemoteBashConnection(effectiveParams);
  const resolved = resolveSshCommand({ command: remoteCommand, ssh });
  const login = (dependencies.platform ?? process.platform) !== "win32" && dependencies.runManaged
    ? dependencies.automaticLogin?.(resolved.identity) : undefined;
  if (login?.existingId) return managed(login.existingId);
  const mux = dependencies.muxRegistry
    ? dependencies.muxRegistry.controllerFor(resolved, dependencies.sessionScope)
    : createSshMuxController({
      ...resolved,
      runner: dependencies.runner,
      sessionScope: dependencies.sessionScope,
      ...(dependencies.platform !== undefined ? { platform: dependencies.platform } : {}),
      ...(dependencies.controlPathRoot ? { controlPathRoot: dependencies.controlPathRoot } : {}),
    });
  signal?.throwIfAborted();
  let muxState;
  try {
    muxState = await mux.ensure(login ? spec => openWithPromptDetection(spec, dependencies.runner, signal) : undefined);
  } catch (error) {
    if (!(error instanceof LoginInputRequired) || !login) throw error;
    signal?.throwIfAborted();
    return managed(login.open);
  }
  signal?.throwIfAborted();
  const commandResult = await run(mux.withMux(resolved.commandSpec));
  return formatRemoteResult(commandResult, {
    target: resolved.identity.target,
    mux: { state: muxState.state, reused: muxState.reused },
    workdir: effectiveParams.workdir,
  }, signal);
}

class LoginInputRequired extends Error {}

// OpenSSH can submit an empty password if askpass just exits unsuccessfully.
// Stop the requesting SSH process while it is still waiting on the pipe.
// This helper is private to the command-free master launch (including jumps).
const detectPrompt = `#!/bin/bash -p
[ "$SSH_ASKPASS_PROMPT" = none ] && exit 0
[ "$PPID" -gt 1 ] || exit 1
: > "$0.request"
kill -TERM "$PPID"
exit 1
`;

async function openWithPromptDetection(spec: CommandSpec, runner: RemoteRunner, signal?: AbortSignal) {
  const directory = mkdtempSync(join(tmpdir(), "pi-ssh-askpass-"));
  const helper = join(directory, "askpass");
  try {
    writeFileSync(helper, detectPrompt, { mode: 0o700 });
    const argv = spec.argv?.slice();
    if (!argv || argv[1] !== "-o" || argv[2] !== "BatchMode=yes") throw new Error("Unexpected SSH master arguments.");
    argv.splice(1, 2); // Let OpenSSH honor the user's configured BatchMode.
    const result = await runner.runOnce({
      ...spec, argv, env: { ...spec.env, SSH_ASKPASS: helper, SSH_ASKPASS_REQUIRE: "force" },
    }, undefined, undefined, signal);
    signal?.throwIfAborted();
    if (result.exitCode !== 0 && existsSync(`${helper}.request`)) throw new LoginInputRequired();
    return result;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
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
