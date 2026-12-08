import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import type { startSharedEmbeddedBackground } from "../../src/runtime/embedded.ts";

export default function (pi: ExtensionAPI) {
  pi.on("session_start", async (_event, ctx) => {
    const { SHARED_SUBAGENT_FIXTURE: directory, SHARED_SUBAGENT_HOST: name } = process.env;
    const file = (suffix: string) => join(directory!, `${name}.${suffix}.json`);
    let host: Awaited<ReturnType<typeof startSharedEmbeddedBackground>> | undefined;
    const subscriptions: Array<ReturnType<NonNullable<typeof host>["connect"]>> = [];
    try {
      const harness = process.env.SHARED_SUBAGENT_INSTALLED === "1"
        ? join(getAgentDir(), "npm/node_modules/pi-better-harness") : undefined;
      let generation;
      if (harness) {
        const { retainInstalledGeneration } = await import(pathToFileURL(join(harness, "extensions/runtime-generation/generation.ts")).href);
        generation = retainInstalledGeneration(getAgentDir(), harness);
      }
      const { startSharedEmbeddedBackground } = await import(generation
        ? pathToFileURL(join(generation.root, "../pi-better-server/src/runtime/embedded.ts")).href
        : "../../src/runtime/embedded.ts");
      const launchClient = generation
        ? pathToFileURL(join(generation.root, "node_modules/pi-better-subagents/managed-launch-client.ts")).href
        : "../../../pi-better-subagents/managed-launch-client.ts";
      const { submitManagedLaunch } = await import(launchClient);
      host = await startSharedEmbeddedBackground(getAgentDir(), { sharedSubagents: true, generationLease: generation?.leaseFd });
      await host!.client.ready;
      writeFileSync(file("ready"), JSON.stringify({ pid: host!.pid, root: host!.root, instance: host!.instanceId,
        version: host!.serverVersion, identity: host!.serverIdentity, sessionId: ctx.sessionManager.getSessionId(), branchId: ctx.sessionManager.getLeafId() }));
      for (let sequence = 1; ; sequence++) {
        const command = file(`request-${sequence}`);
        while (!existsSync(command)) await delay(10);
        const request = JSON.parse(readFileSync(command, "utf8"));
        if (request.tool === "quit") break;
        let result;
        try {
          if (request.tool === "metrics") {
            for (let index = subscriptions.length; index < request.sessions; index++) {
              const client = host!.connect(); subscriptions.push(client);
              await client.subscribe({ background: true, cwd: ctx.cwd, sessionId: `unrelated-${index}` });
            }
            result = await host!.client.request("runtime_subagent_metrics");
          } else {
            result = await submitManagedLaunch(pi, ctx, request.key, request.tool, request.params, undefined, undefined, host!);
          }
        } catch (error) { result = { error: String(error) }; }
        writeFileSync(file(`reply-${sequence}`), JSON.stringify(result));
      }
    } catch (error) { writeFileSync(file("failure"), String((error as Error).stack)); }
    finally {
      subscriptions.forEach(client => client.close());
      await host?.stop();
      ctx.shutdown();
    }
  });
}
