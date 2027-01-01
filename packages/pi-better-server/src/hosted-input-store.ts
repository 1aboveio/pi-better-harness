import { closeSync, openSync } from "node:fs";
import { createRequire } from "node:module";
import type { DatabaseSync, StatementSync } from "node:sqlite";
import type { RpcResponse } from "@earendil-works/pi-coding-agent";

interface InputRow {
  payload: string;
  response: string | null;
}

/** One ledger per daemon directory, independent of the bounded session event log. */
export class HostedInputStore {
  private readonly path: string;
  private connection?: { db: DatabaseSync; lookup: StatementSync; insert: StatementSync; complete: StatementSync };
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
      `);
      return this.connection = {
        db,
        lookup: db.prepare("SELECT payload, response FROM hosted_inputs WHERE session_id = ? AND message_id = ?"),
        insert: db.prepare("INSERT INTO hosted_inputs (session_id, message_id, target, payload) VALUES (?, ?, ?, ?)"),
        complete: db.prepare("UPDATE hosted_inputs SET response = ? WHERE session_id = ? AND message_id = ?"),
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
}
