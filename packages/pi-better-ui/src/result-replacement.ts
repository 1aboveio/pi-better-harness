import type { ResultTarget } from "./result-server.ts";
import type { JsxAction, ResultTable } from "./view.ts";

export type CompiledResult = { code: string; reset: boolean; actions?: JsxAction[] };
export type Replacement = { jsx: CompiledResult; title: string; table?: ResultTable };
export type ReplacementFrame = ResultTarget & (
  { kind: "prepare-ui"; updateId: string; jsx: CompiledResult; table: ResultTable; rows: readonly number[] | null; cleared: boolean } |
  { kind: "commit-ui" | "abort-ui"; updateId: string }
);

export function retainRows(previous: ResultTable, table: ResultTable, rows: readonly number[] | null, selectable: boolean) {
  if (rows === null) return { rows, cleared: false };
  if (!selectable || JSON.stringify(previous.columns) !== JSON.stringify(table.columns)) return { rows: null, cleared: true };
  if (previous.rows === table.rows) return { rows, cleared: false };
  const unique = new Map<string, number>();
  table.rows.forEach((row, index) => {
    const key = JSON.stringify(row);
    unique.set(key, unique.has(key) ? -1 : index);
  });
  const retained = rows.map(row => unique.get(JSON.stringify(previous.rows[row])) ?? -1);
  if (retained.includes(-1) || new Set(retained).size !== retained.length) return { rows: null, cleared: true };
  return { rows: Object.freeze(retained.sort((a, b) => a - b)), cleared: false };
}
