import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { DaemonClient } from "../client.ts";
import { inspectDaemonOwner, ownerIdentityVerified, sameOwner, type DaemonOwnerIdentity } from "../daemon-owner.ts";
import { socketPathFor } from "../paths.ts";
import { validateHello } from "../startup/ensure.ts";
import { readRuntimeRegistration } from "./root.ts";

function verifiedOwner(serverDir: string, lockName?: string): DaemonOwnerIdentity {
  const found = inspectDaemonOwner(serverDir, lockName);
  if (found.status !== "live" || !ownerIdentityVerified(found.owner)) {
    throw new Error(`Could not verify the live ${lockName === "guardian-owner" ? "guardian" : "server"} at ${serverDir} (${found.status}).`);
  }
  return found.owner;
}

export async function restartLocalServer(options: { agentDir: string; serverDir?: string }): Promise<void> {
  const agentDir = realpathSync(options.agentDir);
  const registered = lstatSync(join(agentDir, "server-registration-v1.json"), { throwIfNoEntry: false })
    ? readRuntimeRegistration(agentDir) : undefined;
  const explicit = options.serverDir === undefined ? undefined : realpathSync(options.serverDir);
  if (explicit && registered && explicit !== registered.serverDir) {
    throw new Error(`Configured server directory ${explicit} differs from the registered directory ${registered.serverDir}.`);
  }
  const serverDir = explicit ?? registered?.serverDir ?? join(agentDir, "server");
  const previous = verifiedOwner(serverDir);
  if (previous.pid === process.pid) throw new Error("Run /harness-server in a local Pi session outside the server.");
  const guardian = verifiedOwner(serverDir, "guardian-owner");
  const socketPath = socketPathFor(serverDir);
  const requestSignal = AbortSignal.timeout(5_000);
  const client = await DaemonClient.connect(socketPath, { signal: requestSignal });
  const cancelRequest = () => client.close();
  requestSignal.addEventListener("abort", cancelRequest, { once: true });
  let operationId: string;
  let buildId: string;
  try {
    validateHello(client.server, { requiredCapabilities: ["runtime-restart-v1"] });
    const hello = client.server;
    const build = hello.build?.contentId ?? hello.buildId;
    if (!build || hello.agentDir !== agentDir || hello.instanceId !== previous.token) {
      throw new Error(`The listener at ${socketPath} does not match the verified server owner.`);
    }
    buildId = build;
    const reply = await client.call({ type: "runtime_restart", instanceId: previous.token });
    if (typeof reply.data?.operationId !== "string") throw new Error("Server did not acknowledge the restart operation.");
    operationId = reply.data.operationId;
  } catch (error) {
    if (requestSignal.aborted) throw new Error(`Timed out waiting for restart acknowledgement at ${socketPath}. Check ${join(serverDir, "daemon.log")}.`);
    throw error;
  } finally {
    requestSignal.removeEventListener("abort", cancelRequest);
    client.close();
  }

  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (!sameOwner(verifiedOwner(serverDir, "guardian-owner"), guardian)) {
      throw new Error(`The guardian changed during restart. Check ${join(serverDir, "daemon.log")}.`);
    }
    const next = inspectDaemonOwner(serverDir);
    if (next.status === "live" && next.owner.token !== previous.token) {
      let replacement: DaemonClient | undefined;
      try {
        replacement = await DaemonClient.connect(socketPath, { signal: AbortSignal.timeout(Math.max(1, Math.min(500, deadline - Date.now()))) });
      } catch (error) {
        if (!["ENOENT", "ECONNREFUSED"].includes((error as NodeJS.ErrnoException).code ?? "")
          && !(error instanceof Error && error.name === "AbortError")) throw error;
      }
      if (replacement) {
        try {
          validateHello(replacement.server, { requiredCapabilities: ["runtime-restart-v1"] });
          const hello = replacement.server;
          const checkpoint = JSON.parse(readFileSync(join(serverDir, "clean-stop.json"), "utf8"));
          if (hello.agentDir !== agentDir || hello.instanceId !== next.owner.token || !sameOwner(verifiedOwner(serverDir), next.owner)
            || (hello.build?.contentId ?? hello.buildId) !== buildId || checkpoint?.reason !== "clean-stop"
            || checkpoint.pid !== previous.pid || checkpoint.token !== previous.token || checkpoint.restartOperationId !== operationId) {
            throw new Error(`The replacement at ${socketPath} did not match the requested restart.`);
          }
          return;
        } finally { replacement.close(); }
      }
    }
    await delay(100);
  }
  throw new Error(`The replacement did not become ready at ${socketPath}. Check ${join(serverDir, "daemon.log")}.`);
}
