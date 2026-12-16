import { spawn as nodeSpawn } from "node:child_process";
import { closeSync, mkdtempSync, openSync, rmSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES } from "@earendil-works/pi-coding-agent";
import type {
  CommandOutputCapture,
  CommandResult,
  CommandSpec,
  RemoteRunner,
  SpawnedProcess,
} from "./shared-ssh-core/index.js";

const DEFAULT_CAPTURE_BYTES = DEFAULT_MAX_BYTES * 2;

export function createProcessRemoteRunner({ retainFullOutput = true } = {}): RemoteRunner {
  return {
    spawn(): SpawnedProcess {
      throw new Error("pi-better-ssh does not support detached remote processes; use bg_task_spawn with structured ssh");
    },
    runOnce: (spec, maxBufferBytes, timeoutMs, signal) =>
      runProcessOnce(spec, maxBufferBytes, timeoutMs, signal, retainFullOutput),
  };
}

function runProcessOnce(
  spec: CommandSpec,
  maxBufferBytes = DEFAULT_CAPTURE_BYTES,
  timeoutMs?: number,
  signal?: AbortSignal,
  retainFullOutput = true,
): Promise<CommandResult> {
  const argv = validateCommandSpec(spec);
  const startedAt = Date.now();
  const child = nodeSpawn(argv[0]!, argv.slice(1), {
    cwd: spec.cwd,
    env: { ...process.env, ...spec.env },
    shell: false,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  const retainedBytes = retainFullOutput ? Math.max(DEFAULT_CAPTURE_BYTES, Math.floor(maxBufferBytes)) : maxBufferBytes;
  const combined = retainFullOutput ? new CommandOutputCaptureBuffer(retainedBytes) : undefined;
  const stdout = new TailBuffer(retainedBytes);
  const stderr = new TailBuffer(retainedBytes);
  let timedOut = false;
  let settled = false;

  child.stdout?.on("data", (chunk: Buffer) => {
    stdout.append(chunk);
    combined?.append(chunk);
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr.append(chunk);
    combined?.append(chunk);
  });

  return new Promise((resolve, reject) => {
    const stopSlave = (): void => {
      if (!settled) child.kill("SIGTERM");
    };
    const onAbort = (): void => stopSlave();
    const timeout = timeoutMs === undefined ? undefined : setTimeout(() => {
      timedOut = true;
      stopSlave();
    }, Math.max(1, timeoutMs));
    timeout?.unref();
    if (signal?.aborted) stopSlave();
    else signal?.addEventListener("abort", onAbort, { once: true });

    const finish = (): void => {
      settled = true;
      if (timeout) clearTimeout(timeout);
      signal?.removeEventListener("abort", onAbort);
    };
    child.on("error", (error) => {
      finish();
      combined?.discard();
      reject(error);
    });
    child.on("close", (exitCode, childSignal) => {
      finish();
      resolve({
        exitCode,
        signal: childSignal,
        stdout: stdout.text(),
        stderr: stderr.text(),
        startedAt,
        endedAt: Date.now(),
        ...(timedOut ? { timedOut: true } : {}),
        ...(combined ? { outputCapture: combined.finish() } : {}),
        ...(!combined && (stdout.discardedBytes || stderr.discardedBytes) ? {
          captureTruncated: true,
          stdoutDiscardedBytes: stdout.discardedBytes,
          stderrDiscardedBytes: stderr.discardedBytes,
        } : {}),
      });
    });
  });
}

function validateCommandSpec(spec: CommandSpec): string[] {
  if (spec.shell !== false || !spec.argv?.[0]) {
    throw new Error("pi-better-ssh runner requires a non-empty shell:false argv");
  }
  return spec.argv;
}

class TailBuffer {
  private chunks: Buffer[] = [];
  private bytes = 0;
  discardedBytes = 0;

  constructor(private readonly maxBytes: number) {}

  append(chunk: Buffer): void {
    this.chunks.push(Buffer.from(chunk));
    this.bytes += chunk.length;
    while (this.bytes > this.maxBytes && this.chunks.length) {
      const first = this.chunks[0]!;
      const drop = Math.min(first.length, this.bytes - this.maxBytes);
      if (drop === first.length) this.chunks.shift();
      else this.chunks[0] = first.subarray(drop);
      this.bytes -= drop;
      this.discardedBytes += drop;
    }
  }

  text(): string {
    return Buffer.concat(this.chunks).toString("utf8");
  }
}

class CommandOutputCaptureBuffer extends TailBuffer {
  private readonly directory = mkdtempSync(join(tmpdir(), "pi-remote-bash-"));
  private readonly path = join(this.directory, "output.log");
  private readonly fd = openSync(this.path, "w", 0o600);
  private totalBytes = 0;
  private newlineCount = 0;
  private closed = false;

  override append(chunk: Buffer): void {
    super.append(chunk);
    writeSync(this.fd, chunk);
    this.totalBytes += chunk.length;
    for (const byte of chunk) {
      if (byte === 0x0a) this.newlineCount += 1;
    }
  }

  finish(): CommandOutputCapture {
    this.close();
    const totalLines = this.newlineCount + 1;
    const truncated = this.totalBytes > DEFAULT_MAX_BYTES || totalLines > DEFAULT_MAX_LINES;
    if (!truncated) rmSync(this.directory, { recursive: true, force: true });
    return {
      output: this.text(),
      totalBytes: this.totalBytes,
      totalLines,
      ...(truncated ? { fullOutputPath: this.path } : {}),
    };
  }

  discard(): void {
    this.close();
    rmSync(this.directory, { recursive: true, force: true });
  }

  private close(): void {
    if (this.closed) return;
    this.closed = true;
    closeSync(this.fd);
  }
}
