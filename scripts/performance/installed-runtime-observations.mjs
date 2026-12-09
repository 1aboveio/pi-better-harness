import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export function selectedRecipientFences(directory, workspace, selected) {
  const fences = [];
  for (const { id: sessionId } of selected) {
    // Both installed backends commit this fence when accepting the recipient attachment.
    const key = createHash("sha256").update(JSON.stringify([workspace, sessionId])).digest("hex");
    const path = join(directory, `recipient-${key}.sqlite`);
    let db;
    try {
      db = new DatabaseSync(path, { readOnly: true });
      if (!db.prepare("SELECT id FROM writer").get()?.id) return;
      fences.push({ sessionId, path });
    } catch (error) {
      if ([5, 6, 14].includes(error.errcode & 0xff) || /no such table: writer/.test(error.message)) return;
      throw error;
    } finally { db?.close(); }
  }
  return fences;
}

// Measure reads of review payloads. A cursor-only query cannot satisfy this check.
export function recipientReviewRead(statement, sql) {
  if (!/\bjson_extract\s*\(\s*(?:\w+\.)?owner_json\s*,\s*'\$\.sessionId'\s*\)\s*=\s*\?/i.test(sql)) return;
  const columns = statement.columns();
  if (!columns.some(column => column.table === "supervisor_review_deliveries" && column.column === "approved_text")) return;
  return /\b(?:\w+\.)?id\s*=\s*\?/i.test(sql) ? "targetedReviewRead" : "fullReviewList";
}

export function observedCompletions(tasks, batches) {
  const expected = new Map();
  for (const { id, operationId } of tasks) {
    assert.ok(typeof operationId === "string" && operationId, `Missing durable operation ID for ${id}`);
    const eventId = `background-terminal:${operationId}`;
    assert.ok(!expected.has(eventId), `Duplicate admitted operation ${operationId}`);
    expected.set(eventId, id);
  }
  const seen = new Set();
  for (const { message } of batches) {
    const ids = message.details?.completionEventIds;
    assert.ok(Array.isArray(ids) && ids.length, "Owner callback batch is missing durable completion event IDs");
    for (const eventId of ids) {
      assert.ok(expected.has(eventId), `Unexpected owner completion event ${eventId}`);
      assert.ok(!seen.has(eventId), `Duplicate completion event ${eventId} for task ${expected.get(eventId)}`);
      seen.add(eventId);
    }
  }
  return seen.size === expected.size;
}
