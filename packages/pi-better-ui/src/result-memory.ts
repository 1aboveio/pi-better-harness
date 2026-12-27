import { limits } from "./jsx/limits.ts";
import type { ResultTable } from "./view.ts";

const KiB = 1024;
const MiB = 1024 * KiB;

// Admission estimates calibrated against installed Pi and Chrome. See JSX-RUNTIME.md.
export const RESULT_MEMORY_LIMIT = 6144 * MiB;
export const RESULT_SESSION_BYTES = 768 * MiB;
export const RESULT_WORKER_BYTES = 80 * MiB + limits.heapBytes;
export const RESULT_STAGING_BYTES = 16 * MiB;
export const RESULT_PAYLOAD_LIMIT = 512 * KiB;
export const RESULT_DATA_ROWS = 800;

export function publicationBytes(payloadBytes: number) {
  // The retained wire string, parsed object graph, and per-publication state.
  return 64 * KiB + 32 * payloadBytes;
}

export function tabBytes(table: ResultTable, payloadBytes: number, binding: boolean) {
  const rows = table.rows.length;
  // Initial generated views construct the same fallback DOM as fixed views.
  const cells = table.rows.reduce((count, row) => count + row.length, table.columns.length);
  const dom = (3 * rows + 15 * cells) * KiB;
  // Bound-data refresh can hold the previous and next authorized snapshots and both DOM trees.
  return 112 * MiB + dom + 8 * payloadBytes + (binding ? 256 * MiB : 0);
}

export function replacementBytes(table: ResultTable, payloadBytes: number) {
  // The replacement renders only bounded guest nodes but still carries a parsed public table.
  return RESULT_WORKER_BYTES + publicationBytes(payloadBytes) + table.rows.length * 128;
}
