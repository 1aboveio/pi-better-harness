import { getAgentDir, getPackageDir, VERSION, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import type { startSharedEmbeddedBackground } from "../../src/runtime/embedded.ts";
import { foregroundProfile } from "../../../pi-better-subagents/shared-runtime-profile.ts";
// @ts-expect-error Generated canonical Background admission identity implementation.
import { readAdmissionStartToken } from "../../src/runtime/domain/background-service/process-identity.domain.mjs";
// @ts-expect-error Generated canonical Subagent admission identity implementation.
import { processStartToken } from "../../src/runtime/domain/subagents/process-identity.mjs";

export default function (pi: ExtensionAPI) {
  pi.on("session_start", async (_event, ctx) => {
    const { SHARED_SUBAGENT_FIXTURE: directory, SHARED_SUBAGENT_HOST: name } = process.env;
    const file = (suffix: string) => join(directory!, `${name}.${suffix}.json`);
    const publish = (suffix: string, contents: string) => {
      const path = file(suffix);
      writeFileSync(`${path}.tmp`, contents);
      renameSync(`${path}.tmp`, path);
    };
    let host: Awaited<ReturnType<typeof startSharedEmbeddedBackground>> | undefined;
    const profile = foregroundProfile(getAgentDir(), "backgroundTasks", { client: new URL(import.meta.url), async verifyState() {} });
    const phases: Record<string, number> = { sessionStart: Math.round(process.uptime() * 1000) };
    const phase = (name: string) => {
      phases[name] = Math.round(process.uptime() * 1000);
      publish("startup", JSON.stringify(phases));
    };
    const subscriptions: Array<ReturnType<NonNullable<typeof host>["connect"]>> = [];
    let detachRecipient: (() => void) | undefined;
    const originalKill = process.kill;
    let measuredPid: number | undefined;
    let presenceChecks = 0;
    try {
      phase("sessionStart");
      const harness = process.env.SHARED_SUBAGENT_INSTALLED === "1"
        ? join(getAgentDir(), "npm/node_modules/pi-better-harness") : undefined;
      const generationApi = harness && await import(pathToFileURL(join(harness, "extensions/runtime-generation/generation.ts")).href);
      const generation = generationApi && generationApi.retainInstalledGeneration(getAgentDir(), harness);
      const legacySource = process.env.SHARED_SUBAGENT_SOURCE_TREE;
      const { startSharedEmbeddedBackground, stageSharedEmbeddedBackground } = await import(generation
        ? pathToFileURL(generationApi.resolveRetainedDependency(generation.root, "pi-better-server/src/runtime/embedded.ts")).href
        : legacySource ? pathToFileURL(join(legacySource, "packages/pi-better-server/src/runtime/embedded.ts")).href
          : "../../src/runtime/embedded.ts");
      phase("embeddedModule");
      const launchClient = generation
        ? pathToFileURL(generationApi.resolveRetainedDependency(generation.root, "pi-better-subagents/managed-launch-client.ts")).href
        : legacySource ? pathToFileURL(join(legacySource, "packages/pi-better-subagents/managed-launch-client.ts")).href
          : "../../../pi-better-subagents/managed-launch-client.ts";
      const options = { sharedSubagents: true,
        ordinarySubagents: process.env.SHARED_SUBAGENT_ORDINARY === "1", generationLease: generation?.leaseFd };
      host = await startSharedEmbeddedBackground(getAgentDir(), options);
      profile.offerEmbedded({ generation: "fixture-A", start: async () => host! });
      await profile.start();
      const hello = await host!.client.ready;
      phase("hello");
      const workspace = ctx.cwd, sessionId = ctx.sessionManager.getSessionId();
      const backgroundScope = { background: true, cwd: workspace, sessionId };
      const spawnBackground = async (key: string, params: unknown) => {
        const grants = join(host!.root, "background-tool-admission");
        mkdirSync(grants, { recursive: true, mode: 0o700 });
        const id = randomUUID(), secret = randomBytes(32).toString("hex"), path = join(grants, `${id}.json`);
        writeFileSync(path, JSON.stringify({ version: 2, id, secretHash: createHash("sha256").update(secret).digest("hex"),
          instanceId: hello.instanceId, key, tool: "bg_task_spawn", params,
          parametersDigest: "749d1a800ac365c2b920433e293545df74e81598323c4fcb31cc8c9681e168f8",
          owner: { kind: "parent-session", workspace, sessionId }, branchIds: ctx.sessionManager.getBranch().map(entry => entry.id),
          projectTrusted: ctx.isProjectTrusted(), pid: process.pid, start: readAdmissionStartToken(process.pid),
        }), { mode: 0o600, flag: "wx" });
        try { return await host!.client.request("runtime_background_tool", { authority: { id, secret } }); }
        finally { rmSync(path, { force: true }); }
      };
      publish("ready", JSON.stringify({ pid: host!.pid, root: host!.root, instance: host!.instanceId,
        backgroundStart: readAdmissionStartToken(process.pid),
        piPackageDir: getPackageDir(), piVersion: VERSION,
        sharedSubagentAuthority: hello.capabilities?.includes("runtime-shared-subagent-v1"), sharedSubagentRefusal: host?.sharedSubagentRefusal,
        version: host!.serverVersion, identity: host!.serverIdentity, sessionId: ctx.sessionManager.getSessionId(), branchId: ctx.sessionManager.getLeafId(), startupMs: phases }));
      for (let sequence = 1; ; sequence++) {
        const command = file(`request-${sequence}`);
        while (!existsSync(command)) await delay(10);
        const request = JSON.parse(readFileSync(command, "utf8"));
        if (request.tool === "quit") break;
        if (request.tool === "suspend") {
          publish(`reply-${sequence}`, JSON.stringify({ suspending: true }));
          // Pause the event loop between commands, outside any SQLite transaction.
          const wait = new Int32Array(new SharedArrayBuffer(4));
          const deadline = performance.now() + 20_000;
          while (!existsSync(file("resume"))) {
            if (performance.now() >= deadline) throw new Error("Timed out waiting to resume the inspection fixture");
            Atomics.wait(wait, 0, 0, 20);
          }
          publish("resumed", JSON.stringify({ resumed: true }));
          continue;
        }
        let result;
        try {
          if (request.tool === "handoff") {
            const switched = await profile.handoffEmbedded({ generation: "fixture-B",
              stage: () => stageSharedEmbeddedBackground(getAgentDir(), options), revalidate: async () => true });
            if (switched.status !== "switched") throw new Error(JSON.stringify(switched));
            result = { ...switched, control: profile.embeddedRoute("subagent", { taskId: request.params.id })?.instanceId };
          } else if (request.tool === "measure-writer") {
            measuredPid = request.pid;
            presenceChecks = 0;
            process.kill = (pid, signal) => {
              if (pid === measuredPid && signal === 0) presenceChecks++;
              return originalKill(pid, signal);
            };
            result = { measuredPid };
          } else if (request.tool === "metrics") {
            for (let index = subscriptions.length; index < request.sessions; index++) {
              const client = host!.connect(); subscriptions.push(client);
              await client.subscribe({ background: true, cwd: ctx.cwd, sessionId: `unrelated-${index}` });
            }
            result = { ...await host!.client.request("runtime_subagent_metrics"), ...(measuredPid !== undefined && { presenceChecks }) };
          } else if (request.tool === "launch-adapter-pressure") {
            const route = profile.embeddedRoute("subagent", { admission: true });
            if (!route) throw new Error("Pressure fixture needs a serving Embedded route");
            const client = route.connect();
            const senders = [route.connect(), route.connect()];
            try {
              const ready = await client.ready;
              await Promise.all(senders.map(sender => sender.ready));
              const grants = join(route.root, "subagent-launch-admission");
              mkdirSync(grants, { mode: 0o700, recursive: true });
              const start = processStartToken(process.pid);
              const branchIds = ctx.sessionManager.getBranch().map(entry => entry.id);
              const ownedFiles: string[] = [];
              const issue = (tool: string, params: object, requestClass: "launch" | "control") => {
                const id = randomUUID(), secret = randomBytes(32).toString("hex"), path = join(grants, `${id}.json`);
                writeFileSync(path, JSON.stringify({ version: 1, id, secretHash: createHash("sha256").update(secret).digest("hex"),
                  instanceId: ready.instanceId, owner: { workspace, sessionId, branchId: ctx.sessionManager.getLeafId() },
                  branchIds, pid: process.pid, start, key: id, tool, params }), { mode: 0o600, flag: "wx" });
                ownedFiles.push(path);
                return { authority: { id, secret }, ...(ready.capabilities?.includes("runtime-subagent-request-class-v1") && { requestClass }) };
              };
              try {
                const burst = async (tool: string) => {
                  const state = route.capabilityActivity?.()?.subagents?.state;
                  const launches = Array.from({ length: 64 }, () => issue("subagent_spawn", { allow_nested: true }, "launch"));
                  const control = issue(tool, { id: request.params.id }, "control");
                  let checks = 0;
                  process.kill = (pid, signal) => {
                    if (pid === process.pid && signal === 0) checks++;
                    return originalKill(pid, signal);
                  };
                  const pending = launches.map((grant, i) => senders[i % senders.length]!.request("runtime_launch_subagent", grant).catch(error => String(error)));
                  const response = await client.request("runtime_launch_subagent", control);
                  const checksAtControl = checks;
                  const replies = await Promise.all(pending);
                  return { state, response, checksAtControl, queueRefusals: replies.filter(reply => String(reply).includes("queue is full")).length };
                };
                const cold = await burst("subagent_result");
                const warm = await burst("subagent_stop");
                result = { cold, warm, metrics: await client.request("runtime_subagent_metrics") };
              } finally {
                process.kill = originalKill;
                for (const path of ownedFiles) rmSync(path, { force: true });
              }
            } finally { client.close(); senders.forEach(sender => sender.close()); }
          } else if (request.tool === "subagent-state") result = profile.embeddedRoute("subagent", { admission: true })?.capabilityActivity?.()?.subagents;
          else if (request.tool === "attach") {
            detachRecipient?.();
            detachRecipient = profile.attachEmbeddedSubagentRecipient({
              scope: () => ({ workspace, sessionId, branchIds: ctx.sessionManager.getBranch().map(entry => entry.id) }),
              activity(runs, complete) {
                publish("activity", JSON.stringify(runs));
                if (complete) publish("activity-host", JSON.stringify(profile.servingEmbedded()?.instanceId));
                return true;
              },
              reconcile() {},
              enqueue(event) { if (event.claim()) publish("notification", JSON.stringify({ ...event, at: Date.now() })); },
            });
            result = { attached: true };
          } else if (request.tool === "detach") {
            detachRecipient?.();
            detachRecipient = undefined;
            result = { detached: true };
          } else if (request.tool === "bg_task_spawn") result = await spawnBackground(request.key, request.params);
          else if (request.tool === "background_status") {
            const { rows } = await host!.client.get({ ...backgroundScope, id: request.params.id, detail: true });
            result = rows.find(row => row.meta.id === request.params.id)?.meta ?? null;
          } else {
            const { submitManagedLaunch } = await import(launchClient);
            const admission = request.tool.startsWith("subagent_spawn");
            const route = profile.embeddedRoute("subagent", { admission, taskId: admission ? undefined : request.params?.id });
            result = await submitManagedLaunch(pi, ctx, request.key, request.tool, request.params, undefined, undefined, route, request.ordinary === true);
          }
        } catch (error) { result = { error: String(error) }; }
        publish(`reply-${sequence}`, JSON.stringify(result));
      }
    } catch (error) { publish("failure", String((error as Error).stack)); }
    finally {
      process.kill = originalKill;
      detachRecipient?.();
      subscriptions.forEach(client => client.close());
      await profile.stopEmbedded();
      await host?.stop();
      ctx.shutdown();
    }
  });
}
