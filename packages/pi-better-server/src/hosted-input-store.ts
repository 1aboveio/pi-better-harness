import { closeSync, openSync } from "node:fs";
import { createRequire } from "node:module";
import type { DatabaseSync, StatementSync } from "node:sqlite";
import type { RpcResponse } from "@earendil-works/pi-coding-agent";
import type { CancellationReceipt } from "./protocol.ts";

interface InputRow {
  payload: string;
  response: string | null;
}

/** One ledger per daemon directory, independent of the bounded session event log. */
export class HostedInputStore {
  private readonly path: string;
  private connection?: { db: DatabaseSync; lookup: StatementSync; insert: StatementSync; complete: StatementSync;
    lookupCancellation: StatementSync; claimCancellation: StatementSync; completeCancellation: StatementSync };
  private closed = false;

  constructor(path: string) { this.path = path; }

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
        CREATE TABLE IF NOT EXISTS hosted_cancellations (
          session_id TEXT NOT NULL,
          operation_id TEXT NOT NULL,
          action TEXT NOT NULL,
          expected_run_id TEXT NOT NULL,
          receipt TEXT,
          PRIMARY KEY (session_id, operation_id)
        ) WITHOUT ROWID;
      `);
      return this.connection = {
        db,
        lookup: db.prepare("SELECT payload, response FROM hosted_inputs WHERE session_id = ? AND message_id = ?"),
        insert: db.prepare("INSERT INTO hosted_inputs (session_id, message_id, target, payload) VALUES (?, ?, ?, ?)"),
        complete: db.prepare("UPDATE hosted_inputs SET response = ? WHERE session_id = ? AND message_id = ?"),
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

  /** Commit the acceptance and in-flight marker together, before crossing into Pi. */
  claim(sessionId: string, messageId: string, target: string, payload: string): void {
    this.open().insert.run(sessionId, messageId, target, payload);
  }

  complete(sessionId: string, messageId: string, { id: _rpcId, ...response }: RpcResponse): void {
    const { changes } = this.open().complete.run(JSON.stringify(response), sessionId, messageId);
    if (changes !== 1) throw new Error("Hosted input claim is missing");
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
