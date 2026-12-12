import { getAgentDir, VERSION, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { startSharedEmbeddedBackground } from "../../src/runtime/embedded.ts";
import { withSupervisorRecipientWriter } from "../../src/runtime/supervisor-recipient.ts";
// @ts-expect-error Generated admission identity implementation.
import { readAdmissionStartToken, readProcessStartTokenFresh } from "../../src/runtime/domain/background-service/process-identity.domain.mjs";

// Capture only fixture database transaction metadata, including a peer still holding the lock.
function traceAdmission(files: string, name: string) {
  const database = join(files, "agent", "embedded-shared-background-v1", "shared-background.sqlite");
  const path = join(files, `${name}.admission-sqlite.jsonl`);
  const exec = DatabaseSync.prototype.exec;
  const held = new WeakMap<DatabaseSync, { acquiredAt: number; operation: string }>();
  let remaining = 40;
  DatabaseSync.prototype.exec = function (sql) {
    if (remaining <= 0 || !["BEGIN IMMEDIATE", "COMMIT", "ROLLBACK"].includes(sql) || this.location() !== database) {
      return exec.call(this, sql);
    }
    const transaction = held.get(this);
    const operation = transaction?.operation ?? new Error().stack?.match(
      /\bat (BackgroundRequests\.\w+|openStore|registerOperation|setParentCallbackPending|publishSupervisedResult|handoffResultSupervisions)\b/,
    )?.[1] ?? "coordinator transaction";
    const startedAt = performance.timeOrigin + performance.now();
    const trace = (result: string, sqliteCode?: number) => {
      remaining--;
      const at = performance.timeOrigin + performance.now();
      try {
        appendFileSync(path, JSON.stringify({ pid: process.pid, operation, phase: sql, result, sqliteCode, at,
          elapsedMs: at - startedAt, ...(transaction && { heldMs: at - transaction.acquiredAt }) }) + "\n", { mode: 0o600 });
      } catch { /* Fixture diagnostics cannot replace the transaction result. */ }
      return at;
    };
    try { exec.call(this, sql); }
    catch (error) {
      const sqlite = error as { code?: string; errcode?: number };
      trace(sqlite.code ?? "error", sqlite.errcode);
      throw error;
    }
    const at = trace("ok");
    if (sql === "BEGIN IMMEDIATE") held.set(this, { acquiredAt: at, operation });
    else held.delete(this);
  };
  return () => { DatabaseSync.prototype.exec = exec; };
}

export default function (pi: ExtensionAPI) {
  pi.on("session_start", async (_event, ctx) => {
    const files = process.env.SHARED_BACKGROUND_FIXTURE!;
    const name = process.env.SHARED_BACKGROUND_PARTICIPANT!;
    const callbacks = process.env.SHARED_BACKGROUND_CALLBACKS === "1";
    const stopTrace = callbacks ? traceAdmission(files, name) : () => {};
    const write = (stage: string, value: unknown) => {
      const path = join(files, `${name}.${stage}.json`);
      writeFileSync(`${path}.tmp`, JSON.stringify(value));
      renameSync(`${path}.tmp`, path);
    };
    const wait = async (file: string) => {
      const deadline = Date.now() + 12000;
      while (!existsSync(join(files, file))) {
        if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${file}`);
        await delay(10);
      }
    };
    let host: Awaited<ReturnType<typeof startSharedEmbeddedBackground>> | undefined;
    let phase = "startup";
    let operation: { taskId: string; operationId: string } | undefined;
    let receipt: { taskId: string; operationId: string } | undefined;
    try {
      const fault = process.env.SHARED_BACKGROUND_FAULT;
      if (process.env.SHARED_BACKGROUND_WAIT_FOR_START === "1") await wait("start-second");
      host = await startSharedEmbeddedBackground(getAgentDir(), { log: message => console.error(message), onStage: stage => {
        if (stage !== fault) return;
        write("fault", stage);
        process.kill(process.pid, "SIGKILL");
      }, currentSupervisorReview: process.env.SHARED_BACKGROUND_CALLBACKS === "1"
        ? () => ({ outcomeRevision: "fixture-outcome", evidenceRevision: "fixture-evidence" }) : undefined });
      const hello = await host.client.ready;
      const owner = { kind: "parent-session", workspace: ctx.cwd, sessionId: "cooperating-session" };
      const scope = { background: true, cwd: ctx.cwd, sessionId: owner.sessionId };
      const directory = join(host.root, "background-tool-admission");
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      const command = `const fs = require('node:fs'); fs.appendFileSync(process.argv[1], process.pid + '\\n');
        const timer = setInterval(() => { if (fs.existsSync(process.argv[2])) { clearInterval(timer); console.log('shared fixture complete'); } }, 10);`;
      const params = { shell: false, argv: [process.execPath, "-e", command, join(files, "executions"), join(files, "finish")], callback: callbacks, timeout_seconds: 15 };
      const request = async (key: string, tool: string, params: unknown, parametersDigest?: string, sessionId = owner.sessionId) => {
        const id = randomUUID(), secret = randomBytes(32).toString("hex"), path = join(directory, `${id}.json`);
        writeFileSync(path, JSON.stringify({ version: 2, id, secretHash: createHash("sha256").update(secret).digest("hex"),
          instanceId: hello.instanceId, key, tool, params, parametersDigest, owner: { ...owner, sessionId },
          branchIds: [], projectTrusted: ctx.isProjectTrusted(), pid: process.pid, start: readAdmissionStartToken(process.pid) }), { flag: "wx", mode: 0o600 });
        try { return await host!.client.request("runtime_background_tool", { authority: { id, secret } }); }
        finally { rmSync(path, { force: true }); }
      };
      const invoke = (stop?: string) => stop
        ? request("same-stop", "bg_task", { id: stop, action: "stop", request_id: "embedded-cancel" }, "55d174475db6a833691f0e0d55de87970a760c167ceb5cc5b8be9ff9a5338e77")
        : request("same-request", "bg_task_spawn", params, "749d1a800ac365c2b920433e293545df74e81598323c4fcb31cc8c9681e168f8");
      if (process.env.SHARED_BACKGROUND_WAIT_FOR_START !== "1") await host.client.get(scope);
      const unrelated = callbacks && name === "second" ? 16 : 0;
      for (let index = 0; index < unrelated; index++) await host.client.get({ ...scope, sessionId: `unrelated-${index}` });
      const initialMetrics = await host.client.request("runtime_get_metrics");
      write("ready", { pid: process.pid, hostPid: host.pid, instance: hello.instanceId, root: host.root, pi: VERSION, node: process.version,
        unrelated, initialQueries: initialMetrics.queryCount });
      await wait(process.env.SHARED_BACKGROUND_RACE ?? "race");
      phase = "admission";
      const started = performance.now();
      const admission = await invoke();
      write("admission", { result: admission, ms: performance.now() - started });
      if (fault === "after-stop-file") {
        await wait("stop");
        write("stop", await invoke(admission.details!.id));
      }
      await wait("inspect");
      stopTrace();
      phase = "terminal-receipt";
      if (admission.details?.operationId) operation = { taskId: admission.details.id, operationId: admission.details.operationId };
      const expected = await invoke();
      const id = expected.details?.id;
      if (expected.details?.operationId) receipt = { taskId: id, operationId: expected.details.operationId };
      phase = "terminal-snapshot";
      let terminal;
      const deadline = Date.now() + 10000;
      while (id && Date.now() < deadline) {
        const response = await host.client.get({ ...scope, id, detail: true });
        terminal = response.rows.find((row: any) => row.meta.id === id && row.meta.terminal)?.meta;
        if (terminal) break;
        await delay(50);
      }
      phase = "terminal-metrics";
      const metrics = await host.client.request("runtime_get_metrics");
      const stop = terminal && process.env.SHARED_BACKGROUND_RECOVER_STOP ? await invoke(id) : undefined;
      write("result", { expected, terminal, stop, queryCount: metrics.queryCount, sqlite: metrics.sqlite, indexConnections: metrics.indexConnections, mutations: host.mutationMetrics() });
      if (callbacks) {
        assert.ok(receipt, "both peers know the exact terminal operation ID");
        const expectBusy = async (stage: string, call: () => Promise<unknown>) => {
          const started = performance.now();
          await assert.rejects(call, { message: "StoreError: Another process is writing to the operation coordinator store. Retry after it commits." });
          write(stage, { elapsedMs: performance.now() - started });
        };
        phase = "terminal-notification";
        await wait("notify");
        const foreign = await request("foreign-poll", "__background_poll", {}, undefined, "unrelated-0");
        phase = "terminal-notification-claim";
        await expectBusy("notification-busy", () => request("contended-poll", "__background_poll", {}));
        await wait("notify-unlocked");
        const delivery = await request("poll", "__background_poll", {});
        write("notification-claim", { count: delivery.deliveries.length });
        phase = "terminal-notification-receipt";
        const token = delivery.deliveries[0]?.token;
        if (token) {
          await wait("notify-receipt");
          await expectBusy("receipt-busy", () => request("contended-receipt", "__background_receipt", { token, delivered: true }));
        }
        await wait("receipt-unlocked");
        const ack = await request("receipt", "__background_receipt", { token: token ?? receipt.operationId, delivered: true });
        phase = "terminal-notification-replay";
        const repeated = await request("repeat-poll", "__background_poll", {});
        write("notification", { foreign, delivery, ack, repeated });
        phase = "steering";
        const dir = join(host.root, "catalog-host-admission");
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        const id = randomUUID(), secret = randomBytes(32).toString("hex"), branchId = "steering-branch";
        const authority = { id, secret, generation: "fixture", cwd: ctx.cwd, branchId, sessionId: owner.sessionId };
        writeFileSync(join(dir, `${id}.json`), JSON.stringify({ ...authority, secret: undefined,
          version: 1, serverInstance: hello.instanceId, secretHash: createHash("sha256").update(secret).digest("hex"),
          pid: process.pid, pidStartTime: readProcessStartTokenFresh(process.pid), overlayDigest: "0".repeat(64), projectTrusted: true,
        }), { mode: 0o600, flag: "wx" });
        const recipient = (action: string, fields = {}) => host!.client.request("runtime_supervisor_recipient", { action, ...fields });
        await host.client.request("runtime_bind_catalog_host", { authority });
        // Attach in order so the second writer replaces an established first writer.
        // Both peers still race their delivery claims after the shared steer signal.
        if (name === "second") await wait("first.recipient.json");
        const { writerId } = await recipient("attach", { authority, writerFence: true });
        write("recipient", { writerId });
        await wait("steer");
        const { reviews: [{ delivery: approved }] } = await recipient("list");
        const ref = { reviewId: approved.id, deliveryId: approved.deliveryId };
        const claim = await recipient("claim", ref);
        if (claim.status === "claimed") {
          const entryId = withSupervisorRecipientWriter(host.root, owner, writerId, () => {
            const entryId = randomUUID();
            writeFileSync(join(files, "steering-entry.json"), JSON.stringify({ entryId, text: approved.approvedText }), { flag: "wx" });
            return entryId;
          });
          if (entryId) await recipient("receipt", { ...ref, entryId, deliveredAt: Date.now() });
        }
        write("steering", claim);
      }
      await wait("exit");
      if (process.env.SHARED_BACKGROUND_VERIFY_RETIREMENT === "1") {
        phase = "adapter-retirement";
        const deadline = Date.now() + 7500;
        while (host.capabilityActivity().background.state === "active" && Date.now() < deadline) await delay(50);
        const activity = host.capabilityActivity().background.state;
        const mutations = host.mutationMetrics();
        write("retired", { activity, mutations, reopened: await invoke() });
      }
    } catch (error) { write("failure", { phase, operation, receipt, error: String((error as Error).stack ?? error).slice(0, 2048) }); }
    finally {
      stopTrace();
      try { await host?.stop(); write("closed", true); }
      catch (error) { write("cleanup", String(error)); }
      ctx.shutdown();
    }
  });
}
