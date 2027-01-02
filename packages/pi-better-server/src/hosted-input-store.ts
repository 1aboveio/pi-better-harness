import { closeSync, openSync } from "node:fs";
import { createRequire } from "node:module";
import type { DatabaseSync, StatementSync } from "node:sqlite";
import type { RpcResponse } from "@earendil-works/pi-coding-agent";
import { hasHostedInputDeliveryEvidence, receivedHostedInput, type CancellationReceipt, type HostedInputReceipt, type HostedInputRecovery } from "./protocol.ts";

interface InputRow {
  payload: string;
  response: string | null;
  state: DispatchState | null;
  reason: string | null;
}

type DispatchState = "pending" | "attempted" | "withdrawn" | "invalidated";
export interface PendingHostedInput {
  messageId: string;
  target: string;
  payload: string;
  superseded: number;
}

type ReceiptStages = Pick<HostedInputReceipt, "handedToPi" | "history" | "modelRequest">;
export type HostedInputStage = keyof ReceiptStages;
export type HostedInputEvidence<S extends HostedInputStage> = Extract<ReceiptStages[S], { status: "confirmed" }>;

const withdrawnRecovery = { status: "withdrawn", reason: "Hosted input was withdrawn" } as const;

/** One ledger per daemon directory, independent of the bounded session event log. */
export class HostedInputStore {
  private readonly path: string;
  private readonly recoveryChanged?: (sessionId: string, messageId: string, recovery: HostedInputRecovery | null) => void;
  private connection?: { db: DatabaseSync; lookup: StatementSync; insert: StatementSync; complete: StatementSync;
    receipt: StatementSync; sessionReceipts: StatementSync; recordEvidence: StatementSync;
    accept: StatementSync; attempt: StatementSync;
    pending: StatementSync; invalidate: StatementSync; withdraw: StatementSync; withdrawOne: StatementSync;
    lookupCancellation: StatementSync; claimCancellation: StatementSync; completeCancellation: StatementSync };
  private closed = false;

  constructor(path: string, recoveryChanged?: (sessionId: string, messageId: string, recovery: HostedInputRecovery | null) => void) {
    this.path = path;
    this.recoveryChanged = recoveryChanged;
  }

  private open() {
    if (this.closed) throw new Error("Hosted input store is closed");
    if (this.connection) return this.connection;
    const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
    closeSync(openSync(this.path, "a", 0o600));
    const db = new DatabaseSync(this.path);
    try {
      db.exec(`
        PRAGMA synchronous = FULL;
        CREATE TABLE IF NOT EXISTS hosted_inputs (
          session_id TEXT NOT NULL,
          message_id TEXT NOT NULL,
          target TEXT NOT NULL,
          payload TEXT NOT NULL,
          response TEXT,
          PRIMARY KEY (session_id, message_id)
        ) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS hosted_input_evidence (
          session_id TEXT NOT NULL,
          message_id TEXT NOT NULL,
          stage TEXT NOT NULL,
          evidence TEXT NOT NULL,
          PRIMARY KEY (session_id, message_id, stage),
          FOREIGN KEY (session_id, message_id) REFERENCES hosted_inputs (session_id, message_id)
        ) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS hosted_cancellations (
          session_id TEXT NOT NULL,
          operation_id TEXT NOT NULL,
          action TEXT NOT NULL,
          expected_run_id TEXT NOT NULL,
          receipt TEXT,
          PRIMARY KEY (session_id, operation_id)
        ) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS hosted_input_dispatch (
          sequence INTEGER PRIMARY KEY,
          session_id TEXT NOT NULL,
          message_id TEXT NOT NULL,
          state TEXT NOT NULL,
          reason TEXT,
          UNIQUE (session_id, message_id),
          FOREIGN KEY (session_id, message_id) REFERENCES hosted_inputs (session_id, message_id)
        );
        CREATE INDEX IF NOT EXISTS hosted_input_pending ON hosted_input_dispatch (session_id, sequence) WHERE state = 'pending';
        CREATE INDEX IF NOT EXISTS hosted_input_attempted ON hosted_input_dispatch (session_id, sequence) WHERE state = 'attempted';
      `);
      const receiptRows = `SELECT input.message_id, stage, evidence, state, reason, response FROM hosted_inputs AS input
        LEFT JOIN hosted_input_dispatch USING (session_id, message_id)
        LEFT JOIN hosted_input_evidence USING (session_id, message_id) WHERE input.session_id = ?`;
      return this.connection = {
        db,
        lookup: db.prepare(`SELECT payload, response, state, reason FROM hosted_inputs
          LEFT JOIN hosted_input_dispatch USING (session_id, message_id) WHERE session_id = ? AND message_id = ?`),
        insert: db.prepare("INSERT INTO hosted_inputs (session_id, message_id, target, payload) VALUES (?, ?, ?, ?)"),
        accept: db.prepare("INSERT INTO hosted_input_dispatch (session_id, message_id, state) VALUES (?, ?, 'pending')"),
        attempt: db.prepare(`UPDATE hosted_input_dispatch SET state = 'attempted'
          WHERE session_id = ? AND message_id = ? AND state = 'pending'`),
        pending: db.prepare(`SELECT dispatch.message_id AS messageId, target, payload, dispatch.sequence < COALESCE((
            SELECT MAX(sequence) FROM hosted_input_dispatch WHERE session_id = ? AND state = 'attempted'
          ), 0) AS superseded
          FROM hosted_input_dispatch AS dispatch JOIN hosted_inputs USING (session_id, message_id)
          WHERE dispatch.session_id = ? AND state = 'pending' ORDER BY dispatch.sequence`),
        invalidate: db.prepare(`UPDATE hosted_input_dispatch SET state = 'invalidated', reason = ?
          WHERE session_id = ? AND message_id = ? AND state = 'pending'`),
        withdrawOne: db.prepare(`UPDATE hosted_input_dispatch SET state = 'withdrawn', reason = ?
          WHERE session_id = ? AND message_id = ? AND state = 'pending'`),
        withdraw: db.prepare(`UPDATE hosted_input_dispatch SET state = 'withdrawn', reason = ?
          WHERE session_id = ? AND state = 'pending' AND (? IS NULL OR message_id IN (
            SELECT input.message_id FROM hosted_input_dispatch AS dispatch JOIN hosted_inputs AS input USING (session_id, message_id)
            WHERE dispatch.session_id = ? AND dispatch.state = 'pending'
              AND json_extract(input.target, '$.generation') = ? AND json_extract(input.target, '$.runId') = ?
          )) RETURNING message_id`),
        complete: db.prepare("UPDATE hosted_inputs SET response = ? WHERE session_id = ? AND message_id = ?"),
        receipt: db.prepare(`${receiptRows} AND input.message_id = ?`),
        sessionReceipts: db.prepare(receiptRows),
        recordEvidence: db.prepare(`INSERT INTO hosted_input_evidence (session_id, message_id, stage, evidence)
          VALUES (?, ?, ?, ?) ON CONFLICT (session_id, message_id, stage) DO NOTHING`),
        lookupCancellation: db.prepare("SELECT action, expected_run_id AS expectedRunId, receipt FROM hosted_cancellations WHERE session_id = ? AND operation_id = ?"),
        claimCancellation: db.prepare("INSERT INTO hosted_cancellations (session_id, operation_id, action, expected_run_id) VALUES (?, ?, ?, ?)"),
        completeCancellation: db.prepare("UPDATE hosted_cancellations SET receipt = ? WHERE session_id = ? AND operation_id = ? AND receipt IS NULL"),
      };
    } catch (error) {
      db.close();
      throw error;
    }
  }

  lookup(sessionId: string, messageId: string): InputRow | undefined {
    return this.open().lookup.get(sessionId, messageId) as InputRow | undefined;
  }

  /** A committed acceptance alone proves this input has never been dispatched. */
  claim(sessionId: string, messageId: string, target: string, payload: string): void {
    const { db, insert, accept } = this.open();
    db.exec("BEGIN");
    try {
      insert.run(sessionId, messageId, target, payload);
      accept.run(sessionId, messageId);
      db.exec("COMMIT");
    } catch (error) {
      if (db.isTransaction) db.exec("ROLLBACK");
      throw error;
    }
  }

  /** Commit before any SDK invocation. A crashed attempt is never replayed. */
  beginAttempt(sessionId: string, messageId: string): boolean {
    if (this.open().attempt.run(sessionId, messageId).changes !== 1) return false;
    this.recoveryChanged?.(sessionId, messageId, { status: "pending_verification" });
    return true;
  }

  pending(sessionId: string): PendingHostedInput[] {
    return this.open().pending.all(sessionId, sessionId) as unknown as PendingHostedInput[];
  }

  invalidate(sessionId: string, messageId: string, reason: string): void {
    if (this.open().invalidate.run(reason, sessionId, messageId).changes === 1) {
      this.recoveryChanged?.(sessionId, messageId, { status: "invalidated", reason });
    }
  }

  withdrawPending(sessionId: string, target?: { generation: string; runId: string }): void {
    // Drain RETURNING so the update has committed before publishing any of its IDs.
    const rows = this.open().withdraw.all(withdrawnRecovery.reason, sessionId, target?.generation ?? null, sessionId,
      target?.generation ?? null, target?.runId ?? null);
    for (const { message_id } of rows) this.recoveryChanged?.(sessionId, String(message_id), withdrawnRecovery);
  }

  withdrawOne(sessionId: string, messageId: string): void {
    if (this.open().withdrawOne.run(withdrawnRecovery.reason, sessionId, messageId).changes === 1) {
      this.recoveryChanged?.(sessionId, messageId, withdrawnRecovery);
    }
  }

  complete(sessionId: string, messageId: string, { id: _rpcId, ...response }: RpcResponse): void {
    const { changes } = this.open().complete.run(JSON.stringify(response), sessionId, messageId);
    if (changes !== 1) throw new Error("Hosted input claim is missing");
    this.recoveryChanged?.(sessionId, messageId, null);
  }

  receipt(sessionId: string, messageId: string): HostedInputReceipt | undefined {
    return this.readReceipts(this.open().receipt.iterate(sessionId, messageId)).get(messageId);
  }

  sessionReceipts(sessionId: string): HostedInputReceipt[] {
    return [...this.readReceipts(this.open().sessionReceipts.iterate(sessionId)).values()];
  }

  private readReceipts(rows: Iterable<Record<string, unknown>>): Map<string, HostedInputReceipt> {
    const receipts = new Map<string, HostedInputReceipt>();
    const unacknowledged = new Set<HostedInputReceipt>();
    for (const { message_id, stage, evidence, state, reason, response } of rows) {
      const messageId = String(message_id);
      let receipt = receipts.get(messageId);
      if (!receipt) {
        receipt = receivedHostedInput(messageId);
        receipts.set(messageId, receipt);
        if (state === "pending") receipt.recovery = { status: "pending" };
        else if (state === "withdrawn" || state === "invalidated") receipt.recovery = { status: state, reason: String(reason) };
        else if (response === null) unacknowledged.add(receipt);
      }
      if (stage === "handedToPi" || stage === "history" || stage === "modelRequest") {
        Object.assign(receipt, { [stage]: JSON.parse(String(evidence)) });
      }
    }
    for (const receipt of unacknowledged) {
      if (!hasHostedInputDeliveryEvidence(receipt)) {
        receipt.recovery = { status: "pending_verification" };
      }
    }
    return receipts;
  }

  recordEvidence<S extends HostedInputStage>(sessionId: string, messageId: string, stage: S, evidence: HostedInputEvidence<S>): boolean {
    return this.open().recordEvidence.run(sessionId, messageId, stage, JSON.stringify(evidence)).changes === 1;
  }

  close(): void {
    this.closed = true;
    this.connection?.db.close();
    this.connection = undefined;
  }

  lookupCancellation(sessionId: string, operationId: string) {
    return this.open().lookupCancellation.get(sessionId, operationId) as
      { action: string; expectedRunId: string; receipt: string | null } | undefined;
  }

  claimCancellation({ sessionId, operationId, action, expectedRunId }: CancellationReceipt): void {
    this.open().claimCancellation.run(sessionId, operationId, action, expectedRunId);
  }

  completeCancellation(receipt: CancellationReceipt): void {
    const { changes } = this.open().completeCancellation.run(JSON.stringify(receipt), receipt.sessionId, receipt.operationId);
    if (changes !== 1) throw new Error("Hosted cancellation claim is missing or already completed");
  }
}
