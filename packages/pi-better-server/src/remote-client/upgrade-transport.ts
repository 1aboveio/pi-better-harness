import timers from "node:timers/promises";
import { VERSION as PI_VERSION } from "@earendil-works/pi-coding-agent";
import { DaemonClient, HandshakeError } from "../client.ts";
import { PROTOCOL_VERSION } from "../protocol.ts";
import { resolveTarget, type Target, type TargetOptions } from "../remote/target.ts";
import type { ReplacementRemoteTransport } from "./session.ts";

export const NATIVE_RECONNECT_CAPABILITIES = ["runtime-reconnect-v1"];

class BuildNotReadyError extends Error {}

function retryable(error: unknown): boolean {
  if (error instanceof HandshakeError) return false;
  if (error instanceof BuildNotReadyError) return true;
  if (!(error instanceof Error)) return false;
  const code = (error as NodeJS.ErrnoException).code;
  return ["ENOENT", "ECONNREFUSED", "ECONNRESET", "EPIPE", "ETIMEDOUT"].includes(code ?? "")
    || error.name === "TimeoutError" || /^(?:connection closed|Timeout|connection timed out)$/i.test(error.message);
}

/** Abort promptly even if an injected connector ignores cancellation; dispose any late result. */
function acquire<T>(pending: Promise<T>, signal: AbortSignal, dispose: (value: T) => void | Promise<void>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const abort = () => { signal.removeEventListener("abort", abort); reject(signal.reason); };
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    void pending.then(value => {
      signal.removeEventListener("abort", abort);
      if (signal.aborted) {
        // The caller may already have returned on cancellation.
        void Promise.resolve().then(() => dispose(value)).catch(() => undefined);
        reject(signal.reason);
      } else resolve(value);
    }, error => {
      signal.removeEventListener("abort", abort);
      reject(error);
    });
  });
}

/** Setup owns every provisional resource until the session adopts the replacement.
 * With an announced build, retry transport/hello until it is ready or the session disconnects.
 * Without one, preserve the one-shot setup contract for existing callers.
 */
export async function openUpgradeTransport(
  options: TargetOptions,
  dependencies: {
    resolveTarget: typeof resolveTarget;
    connectClient?: typeof DaemonClient.connect;
    /** Per-attempt timeout and initial retry delay for an announced replacement. */
    attemptTimeoutMs?: number;
    retryDelayMs?: number;
  },
  signal: AbortSignal,
  matchingBuildId?: string,
  previousInstanceId?: string,
): Promise<ReplacementRemoteTransport> {
  signal.throwIfAborted();
  let backoff = BigInt(dependencies.retryDelayMs ?? 250);
  for (;;) {
    signal.throwIfAborted();
    const attempt = matchingBuildId === undefined ? undefined : new AbortController();
    const setupSignal = attempt ? AbortSignal.any([signal, attempt.signal]) : signal;
    const timer = attempt && setTimeout(() => attempt.abort(new DOMException("Upgrade handshake timed out", "TimeoutError")), dependencies.attemptTimeoutMs ?? 30_000);
    let target: Target | undefined;
    let client: DaemonClient | undefined;
    try {
      setupSignal.throwIfAborted();
      target = await acquire(dependencies.resolveTarget({ ...options, ensureServer: false, signal: setupSignal }), setupSignal, target => target.close());
      setupSignal.throwIfAborted();
      client = await acquire((dependencies.connectClient ?? DaemonClient.connect)(target.socketPath, {
        signal: setupSignal, hello: { capabilities: [...NATIVE_RECONNECT_CAPABILITIES] },
      }), setupSignal, client => client.close());
      setupSignal.throwIfAborted();
      const hello = client.server;
      if (!hello?.capabilities?.includes("native-client-v1")) throw new Error("Upgrade replacement does not support the native remote client");
      const buildId = hello.build?.contentId ?? hello.buildId;
      if (matchingBuildId !== undefined && (buildId !== matchingBuildId || (previousInstanceId !== undefined && hello.instanceId === previousInstanceId))) {
        // Only a valid old hello is evidence that the successor is not ready yet.
        if (hello.piVersion !== PI_VERSION || hello.protocolVersion !== PROTOCOL_VERSION) throw new HandshakeError("Upgrade replacement has an incompatible SDK or protocol");
        if (!buildId || !hello.instanceId) throw new Error("Upgrade replacement has no build or instance identity");
        throw new BuildNotReadyError(`Waiting for the replacement instance of build ${matchingBuildId}`);
      }
      const owned = target;
      return { client, dispose: () => owned.close() };
    } catch (error) {
      client?.close();
      if (target) await acquire(target.close(), setupSignal, () => undefined).catch(() => undefined);
      signal.throwIfAborted();
      // ENOENT before a target exists means local setup (for example a missing ssh binary), not a missing daemon socket.
      if (!target && (error as NodeJS.ErrnoException)?.code === "ENOENT") throw error;
      if (matchingBuildId === undefined || (!attempt?.signal.aborted && !retryable(error))) throw error;
    } finally {
      clearTimeout(timer);
    }
    // Node converts oversized timer delays to 1 ms. Split long waits without shortening the backoff.
    const maxTimerMs = 2_147_483_647n;
    for (let remaining = backoff; remaining > 0n; remaining -= maxTimerMs) {
      await timers.setTimeout(Number(remaining < maxTimerMs ? remaining : maxTimerMs), undefined, { signal });
    }
    backoff *= 2n;
  }
}
