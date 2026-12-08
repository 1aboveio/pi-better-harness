#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { parseManagedStartupArgs, resolveAgent, type ServerAgent } from "./cli-args.ts";
import { absolutePath, launcherRuntime, registeredRuntime } from "./startup/runtime.ts";
import { validateDaemonOwnerIdentity } from "./daemon-owner.ts";

const log = (message: string): void => void process.stderr.write(`[pi-better-server] ${message}\n`);

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  let agent: ServerAgent;
  try { agent = resolveAgent(argv, process.env.PI_SERVER_AGENT); }
  catch (error) {
    log(error instanceof Error ? error.message : String(error));
    process.exitCode = 2;
    return;
  }
  // A launcher describes its own runtime; direct Pi CLI users share the per-user registration.
  const runtime = (): ReturnType<typeof launcherRuntime> => process.env.PI_SERVER_LAUNCHER || process.env.PI_SERVER_COMMAND
    ? launcherRuntime() : registeredRuntime() ?? launcherRuntime();
  if (argv[0] === "runtime") {
    if (agent !== "pi") throw new Error("Runtime discovery supports Pi only");
    process.stdout.write(`${JSON.stringify(runtime())}\n`);
    return;
  }
  if (agent === "pi") {
    const selected = runtime();
    process.env.PI_CODING_AGENT_DIR ||= selected.agentDir;
    process.env.PI_SERVER_DIR ||= selected.defaultServerDir;
  }
  if (["ensure", "activate", "activation-worker"].includes(argv[0] ?? "")) {
    if (agent !== "pi") throw new Error("Server ensure supports Pi only; start the Codex daemon explicitly");
    const values = parseManagedStartupArgs(argv.slice(1));
    const controller = new AbortController();
    const stop = (): void => controller.abort();
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
    try {
      const manifest = values["desired-runtime"] ?? values.runtime;
      if (argv[0] !== "ensure" && !manifest) throw new Error("--runtime is required");
      if (manifest) {
        const { readStagedRuntime } = await import("./startup/artifact.ts");
        const { activateStagedRuntime, runActivationWorker } = await import("./startup/activation.ts");
        const request = {
          runtime: readStagedRuntime(absolutePath(manifest, "runtime manifest")),
          serverDir: absolutePath(values["server-dir"] ?? process.env.PI_SERVER_DIR, "serverDir"),
          agentDir: absolutePath(values["agent-dir"] ?? process.env.PI_CODING_AGENT_DIR, "agentDir"),
          operationId: values["operation-id"] ?? randomUUID(), signal: controller.signal,
          timeoutMs: values["timeout-ms"] === undefined ? undefined : Number(values["timeout-ms"]),
        };
        const outcome = argv[0] === "activation-worker"
          ? await runActivationWorker(request, undefined, values["install-reservation"])
          : await activateStagedRuntime({ ...request, installed: argv[0] === "activate" && values.installed });
        process.stdout.write(`${JSON.stringify(argv[0] === "ensure" && outcome.status === "ready" ? outcome.readiness : outcome)}\n`);
        return;
      }
      const { ensureDaemon } = await import("./startup/ensure.ts");
      const record = await ensureDaemon({
        serverDir: absolutePath(values["server-dir"] ?? process.env.PI_SERVER_DIR, "serverDir"),
        agentDir: absolutePath(process.env.PI_CODING_AGENT_DIR, "agentDir"),
        timeoutMs: values["timeout-ms"] === undefined ? undefined : Number(values["timeout-ms"]),
        piVersion: values["pi-version"],
        protocolVersion: values["protocol-version"] === undefined ? undefined : Number(values["protocol-version"]),
        requiredCapabilities: values["require-capability"],
        signal: controller.signal,
      });
      process.stdout.write(`${JSON.stringify(record)}\n`);
    } finally {
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
    }
    return;
  }

  const serverDir = process.env.PI_SERVER_DIR ? { serverDir: process.env.PI_SERVER_DIR } : {};
  if (agent === "pi" && !process.env.PI_SERVER_GUARDED_CHILD) {
    const { runtimeRoot } = await import("./runtime/root.ts");
    const root = runtimeRoot(process.env.PI_CODING_AGENT_DIR!, process.env.PI_SERVER_DIR!);
    if (process.platform === "win32") {
      const { checkWindowsContents } = await import("./runtime/windows-directory.ts");
      checkWindowsContents(root.serverDir);
    }
    const { runGuardian } = await import("./runtime/guardian.ts");
    const rebind = process.env.PI_SERVER_GUARDIAN_REBIND ? JSON.parse(process.env.PI_SERVER_GUARDIAN_REBIND) : undefined;
    if (rebind) {
      validateDaemonOwnerIdentity(rebind);
    } else {
      const { checkStartupAdmission, startupIntentFromEnv } = await import("./startup/admission.ts");
      const { readOwnBuild } = await import("./startup/artifact.ts");
      checkStartupAdmission({ canonicalServerDir: root.serverDir, agentDir: root.agentDir,
        build: readOwnBuild(), intent: startupIntentFromEnv(process.env) });
    }
    await runGuardian(root.serverDir, rebind);
    return;
  }
  let shutdownBudget: ReturnType<typeof setTimeout> | undefined;
  const daemon = agent === "codex"
    ? await (await import("./codex/daemon.ts")).startCodexDaemon({ ...serverDir, log })
    : await (await import("./server.ts")).startDaemon({ ...serverDir, log, guarded: true, onDraining: () => {
      shutdownBudget ??= setTimeout(() => { log("runtime-unavailable: shutdown exceeded 5000ms; writer state remains unverified"); process.exit(1); }, 5000);
      shutdownBudget.unref();
    } });
  if ("closed" in daemon) {
    const { inspectDaemonOwner } = await import("./daemon-owner.ts");
    const owner = inspectDaemonOwner(daemon.serverDir);
    const token = owner.status === "live" ? owner.owner.token : undefined;
    const { maintainGuardian } = await import("./runtime/guardian.ts");
    const stopRecovery = owner.status === "live" ? maintainGuardian(daemon.serverDir, owner.owner) : () => undefined;
    if (process.connected) process.send?.({ type: "runtime-ready", token }, () => undefined);
    void daemon.closed.then(() => {
      if (shutdownBudget) clearTimeout(shutdownBudget);
      stopRecovery();
      if (process.connected) process.send?.({ type: "runtime-clean-stop", token }, () => process.disconnect?.());
    });
  }

  let stopping = false;
  const shutdown = (): void => {
    if (stopping) return;
    stopping = true;
    void daemon.stop().catch(error => {
      log(`shutdown failed: ${String(error)}`);
      process.exitCode = 1;
    });
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

await main().catch((error) => {
  log(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
