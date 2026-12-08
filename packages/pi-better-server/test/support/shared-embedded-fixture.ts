import { getAgentDir, VERSION, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { startSharedEmbeddedBackground } from "../../src/runtime/embedded.ts";
// @ts-expect-error Generated admission identity implementation.
import { readAdmissionStartToken } from "../../src/runtime/domain/background-service/process-identity.domain.mjs";

export default function (pi: ExtensionAPI) {
  pi.on("session_start", async (_event, ctx) => {
    const files = process.env.SHARED_BACKGROUND_FIXTURE!;
    const name = process.env.SHARED_BACKGROUND_PARTICIPANT!;
    const write = (stage: string, value: unknown) => writeFileSync(join(files, `${name}.${stage}.json`), JSON.stringify(value));
    const wait = async (file: string) => {
      const deadline = Date.now() + 12000;
      while (!existsSync(join(files, file))) {
        if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${file}`);
        await delay(10);
      }
    };
    let host: ReturnType<typeof startSharedEmbeddedBackground> | undefined;
    try {
      host = startSharedEmbeddedBackground(getAgentDir(), message => console.error(message));
      const hello = await host.client.ready;
      const owner = { kind: "parent-session", workspace: ctx.cwd, sessionId: "cooperating-session" };
      const scope = { background: true, cwd: ctx.cwd, sessionId: owner.sessionId };
      const directory = join(host.root, "background-tool-admission");
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      const command = `const fs = require('node:fs'); fs.appendFileSync(process.argv[1], process.pid + '\\n');
        const timer = setInterval(() => { if (fs.existsSync(process.argv[2])) { clearInterval(timer); console.log('shared fixture complete'); } }, 10);`;
      const params = { shell: false, argv: [process.execPath, "-e", command, join(files, "executions"), join(files, "finish")], callback: false, timeout_seconds: 15 };
      const invoke = async () => {
        const id = randomUUID(), secret = randomBytes(32).toString("hex"), path = join(directory, `${id}.json`);
        writeFileSync(path, JSON.stringify({ version: 2, id, secretHash: createHash("sha256").update(secret).digest("hex"),
          instanceId: hello.instanceId, key: "same-request", tool: "bg_task_spawn", params,
          parametersDigest: "749d1a800ac365c2b920433e293545df74e81598323c4fcb31cc8c9681e168f8", owner,
          branchIds: [], projectTrusted: ctx.isProjectTrusted(), pid: process.pid, start: readAdmissionStartToken(process.pid) }), { flag: "wx", mode: 0o600 });
        try { return await host!.client.request("runtime_background_tool", { authority: { id, secret } }); }
        finally { rmSync(path, { force: true }); }
      };
      await host.client.get(scope);
      write("ready", { pid: process.pid, hostPid: host.pid, instance: hello.instanceId, root: host.root, pi: VERSION, node: process.version });
      await wait("race");
      const started = performance.now();
      write("admission", { result: await invoke(), ms: performance.now() - started });
      await wait("inspect");
      const expected = await invoke();
      const id = expected.details?.id;
      let terminal;
      const deadline = Date.now() + 10000;
      while (id && Date.now() < deadline) {
        const response = await host.client.get({ ...scope, id, detail: true });
        terminal = response.rows.find((row: any) => row.meta.id === id && row.meta.terminal)?.meta;
        if (terminal) break;
        await delay(50);
      }
      const metrics = await host.client.request("runtime_get_metrics");
      write("result", { expected, terminal, queryCount: metrics.queryCount, sqlite: metrics.sqlite, indexConnections: metrics.indexConnections, mutations: host.mutationMetrics() });
      await wait("exit");
    } catch (error) { write("failure", String((error as Error).stack ?? error)); }
    finally {
      try { await host?.stop(); write("closed", true); }
      catch (error) { write("cleanup", String(error)); }
      ctx.shutdown();
    }
  });
}
