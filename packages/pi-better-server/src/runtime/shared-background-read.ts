import { setTimeout as delay } from "node:timers/promises";
import type { Store } from "../../../operation-coordinator/src/store.ts";
import type { WorkScope, WorkSnapshot } from "./read-model.ts";
import { executionOwnerAbsent, type ExecutionOwner, type SharedBackground } from "./shared-background.ts";
import { effectiveBackgroundPolicy } from "./background-policy.ts";
// @ts-expect-error Generated policy reader. Loading it does not acquire a settings lock.
import { readPermissionSettings } from "./domain/sandbox-policy/permission-settings.domain.mjs";
// @ts-expect-error Generated canonical Background authority.
import { backgroundDigest, backgroundParametersDigest, readBackgroundAuthority } from "./domain/background-service/managed-authority.domain.mjs";
// @ts-expect-error Generated canonical tool schema.
import { ListParams, isDefaultBackgroundList } from "./domain/background-service/list-schema.domain.mjs";

const listDigests = new Set([backgroundParametersDigest(ListParams), backgroundDigest(ListParams)]);
export const BACKGROUND_LIST_PROJECTION_CAPABILITY = "runtime-background-list-projection-v1";

export function sharedBackgroundRead(shared: SharedBackground, store: Store, command: Record<string, unknown>,
    observe: (scope: WorkScope) => Promise<WorkSnapshot>, stopping: () => boolean, delivering: () => boolean,
    deliveryOwner: ExecutionOwner | undefined, callbackCursors: Map<string, { after?: string }>): Promise<unknown> | undefined {
  if (Object.keys(command).some(key => key !== "id" && key !== "type" && key !== "authority" && key !== "projection")) throw new Error("unsupported Background request field");
  shared.verify();
  const record = readBackgroundAuthority(shared.root, shared.owner.instance, command.authority);
  const list = isDefaultBackgroundList(record.tool, record.params);
  const projected = command.projection === "background-list-v1";
  if (Object.hasOwn(command, "projection") && (!list || !projected)) throw new Error("unsupported Background list projection");
  if (!list && record.tool !== "__background_poll" && record.tool !== "__background_receipt") return;
  if (record.version !== 2 || record.owner.kind !== "parent-session" || record.pid !== shared.owner.pid || record.start !== shared.owner.start) {
    throw new Error("not_accepted: Embedded Background read requires the native parent session grant");
  }
  if (list && !listDigests.has(record.parametersDigest)) throw new Error("capability-mismatch: Background tool schema");
  const digest = backgroundDigest(record);
  const verify = () => {
    if (stopping()) throw new Error("Embedded runtime is stopping");
    shared.verify();
    if (backgroundDigest(readBackgroundAuthority(shared.root, shared.owner.instance, command.authority, false)) !== digest) {
      throw new Error("background-authority-changed");
    }
  };
  const scope = { background: true, cwd: record.owner.workspace, sessionId: record.owner.sessionId };
  if (list) return (async () => {
    const policy = () => backgroundDigest(effectiveBackgroundPolicy(record.policy,
      readPermissionSettings({ agentDir: () => shared.agentDir }).background, scope.cwd) ?? null);
    const capturedPolicy = policy();
    const deadline = performance.now() + 3000;
    for (;;) {
      verify();
      const snapshot = await observe({ ...scope, processId: record.pid });
      if (snapshot.status === "ready") {
        const projection = { rows: snapshot.rows, backgroundIndex: snapshot.backgroundIndex };
        // Only legacy clients need the server-side formatter. The negotiated
        // read stays on the cold path and is formatted by the foreground.
        // @ts-expect-error Generated canonical Background output formatter.
        const formatter = projected ? undefined : await import("./domain/background-service/output.domain.mjs");
        verify();
        if (policy() !== capturedPolicy) throw new Error("background-authority-changed");
        return formatter
          ? { content: [{ type: "text", text: formatter.formatObservedList({ origin: scope }, projection) }] }
          : { backgroundList: projection };
      }
      if (snapshot.status === "degraded" || performance.now() >= deadline) throw new Error(snapshot.reason ?? "Background activity is unverified");
      await delay(20);
    }
  })();
  async function writeNotification<T>(write: () => T): Promise<T> {
    const deadline = performance.now() + 1000;
    for (;;) {
      verify();
      if (!delivering()) throw new Error("not_accepted: Embedded delivery is fenced");
      try { return write(); }
      catch (error) {
        // Only a failed BEGIN IMMEDIATE leaves the claim safe to retry.
        if ((error as NodeJS.ErrnoException).code !== "store-busy" || stopping() || performance.now() >= deadline) throw error;
        await delay(25);
        if (stopping() || performance.now() >= deadline) throw error;
      }
    }
  }
  return (async () => {
    if (!deliveryOwner || !delivering()) throw new Error("not_accepted: Embedded delivery is fenced");
    if (record.tool === "__background_receipt") {
      const token = record.params?.token;
      return { receipted: typeof token === "string" && await writeNotification(() =>
        store.receiptSharedParentCallback(record.owner, token, deliveryOwner.instance, record.branchIds, record.params?.delivered === true)) };
    }
    const snapshot = await observe(scope);
    const branches = new Set(record.branchIds);
    const visibleRows = snapshot.rows.filter(({ meta }) => {
      const branch = meta.parentRecipient ? meta.parentRecipient.branchId : meta.owner?.branchId;
      return meta.durable && !meta.callbackPending && (!branch || branches.has(branch));
    });
    const key = backgroundDigest([scope.cwd, scope.sessionId, record.branchIds]);
    const { operations, more } = await writeNotification(() => {
      const cursor = callbackCursors.get(key) ?? {};
      const operations = store.claimSharedParentCallbacks(record.owner, record.branchIds, deliveryOwner.instance,
        { owner: deliveryOwner, absent: executionOwnerAbsent, cursor });
      callbackCursors.delete(key);
      if (cursor.after) {
        if (callbackCursors.size >= 128) callbackCursors.delete(callbackCursors.keys().next().value!);
        callbackCursors.set(key, cursor);
      }
      return { operations, more: Boolean(cursor.after) };
    });
    return { status: snapshot.status, revision: snapshot.scopeRevision,
      tasks: visibleRows.map(({ meta }) => meta),
      detailRevisions: Object.fromEntries(visibleRows.map(({ meta, sourceRevision }) => [meta.id, sourceRevision])),
      ...(more && { retryAfterMs: 50 }), deliveries: operations.map(operation => ({
      token: operation.operationId, receiptId: `background-terminal:${operation.operationId}`,
      notification: { operationId: operation.operationId, taskId: operation.taskId, status: operation.terminalOutcome,
        origin: { cwd: operation.owner.workspace, sessionId: operation.owner.sessionId }, branchId: operation.owner.branchId,
        outcome: operation.terminalOutcome, event: { summary: `Background task ${operation.taskId} ${operation.terminalOutcome}.` } },
    })) };
  })();
}
