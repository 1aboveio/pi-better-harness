import { Type, type Static, type TSchema } from "typebox";

export const MAX_SNAPSHOT_BYTES = 1024 * 1024;
const MAX_ROWS = 2000;
const MAX_FIELDS = 64;
const MAX_TOKEN = 128;
const MAX_CELL = 512;
export const MAX_ANSWER_BYTES = 16 * 1024;

const strict = { additionalProperties: false };
const token = Type.String({ minLength: 1, maxLength: MAX_TOKEN });
const key = Type.Union([token, Type.Integer({ minimum: Number.MIN_SAFE_INTEGER, maximum: Number.MAX_SAFE_INTEGER })]);
export const bindSchema = Type.Object({ name: token }, strict);
export const bindResultSchema = Type.Object({ ref: token }, strict);
export const resultContextSchema = Type.Object({
  mode: Type.Union([Type.Literal("inspect"), Type.Literal("update")]),
}, strict);
const publicCell = Type.Union([Type.String({ maxLength: MAX_CELL }), Type.Number(), Type.Boolean(), Type.Null()]);
export const RESULT_PAGE_INTENT = "result-page";
export const resultPageIntentSchema = Type.Literal(RESULT_PAGE_INTENT, {
  description: "Set only when the current user turn explicitly requests interactive display as its own output. Understand the request in context. Translation or quoted instructions, discussion of an existing UI, text-only requests, negation, and previous turns do not request a new page.",
});
// Strict provider schemas can require all keys. Null represents omission on either branch.
const optional = <T extends TSchema>(schema: T) => Type.Optional(Type.Union([schema, Type.Null()]));
export const renderSchema = Type.Object({
  ref: optional(token),
  title: token,
  path: optional(Type.Array(token, { maxItems: 16 })),
  key: optional(token),
  columns: optional(Type.Array(Type.Object({ field: token, label: token }, strict), { minItems: 1, maxItems: 12 })),
  details: optional(Type.Array(token, { maxItems: 12 })),
  fields: optional(token),
  includeKeys: optional(Type.Array(key, { maxItems: MAX_ROWS, description: "Omit to show all rows. Include only known keys to show a subset. An empty array shows no rows." })),
  intent: optional(resultPageIntentSchema),
  publicQuestion: optional(Type.String({ minLength: 1, maxLength: 512,
    description: "With title, intent and publicTable, ask the user to choose one public row now. Omit for an optional result after the complete answer." })),
  publicTable: optional(Type.Object({
    columns: Type.Array(token, { minItems: 1, maxItems: 12 }),
    rows: Type.Array(Type.Array(publicCell, { minItems: 1, maxItems: 12 }), { maxItems: MAX_ROWS }),
  }, { ...strict, description: "Public table, or the optional static fallback and public data for JSX. Use with title and intent." })),
  // The compiler checks the byte limit before starting a worker so a valid table can still reach the fallback.
  jsx: optional(Type.String({ description: "One JSX module of at most 64 KiB with a default React component for a local interactive result. Use with title and intent. Omit for native selection or a fixed page." })),
  dataRef: optional(Type.String({ minLength: 1, maxLength: MAX_TOKEN, description: "Only for a new JSX page: an opaque result-data reference returned by a trusted read tool on this turn. Pi supplies its separate approved data control." })),
  actions: optional(Type.Array(Type.Union([Type.Literal("reset"), Type.Literal("select"), Type.Literal("explain"), Type.Literal("answer"), Type.Literal("update")]), {
    maxItems: 5, uniqueItems: true, description: "Registered JSX actions. Use select with numeric data-pi-row buttons and a public table. Pi actions require an explicit gesture on host controls.",
  })),
}, strict);

export function usesResultPage(input: Record<string, unknown>): boolean {
  return input.publicTable != null || input.intent != null || input.jsx != null || input.actions != null || input.dataRef != null;
}

export function omitNullRenderOptions(input: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(input).filter(([key, value]) =>
    value !== null || key === "title" || !Object.hasOwn(renderSchema.properties, key)));
}

export type ResultTable = { title: string; columns: string[]; rows: string[][] };
export type JsxAction = NonNullable<Static<typeof renderSchema>["actions"]>[number];

export function jsxPage(input: Record<string, unknown>) {
  if (!properties(input, ["title", "intent", "jsx", "publicTable", "actions"]) ||
      !safeToken(input.title) || typeof input.jsx !== "string") throw new Error("Supply only title, intent, JSX, optional public table and registered local actions.");
  const actions = (input.actions ?? []) as JsxAction[];
  if (!Array.isArray(actions) || actions.length > 5 || new Set(actions).size !== actions.length ||
      actions.some(action => !["reset", "select", "explain", "answer", "update"].includes(action))) {
    throw new Error("Use only registered JSX actions.");
  }
  const table = input.publicTable === undefined ? undefined :
    JSON.parse(publicTable({ title: input.title, intent: input.intent, publicTable: input.publicTable })) as ResultTable;
  return { title: input.title, source: input.jsx, table, actions };
}

export function publicQuestion(value: unknown, table: ResultTable, view: string): Projection {
  if (typeof value !== "string" || !value.trim() || value.length > 512 || plain(value) !== value || !table.rows.length) {
    throw new Error("Supply a plain question of at most 512 characters and at least one public row.");
  }
  return { view, title: value, source: "Public result", readAt: new Date().toISOString(), selectable: true,
    columns: table.columns.map((label, field) => ({ field: String(field), label })), details: [],
    rows: table.rows.map((cells, key) => ({ key, cells, details: [], fields: [] })) };
}

export function publicTable(input: unknown): string {
  if (!record(input) || !properties(input, ["title", "publicTable", "intent"]) || !safeToken(input.title) ||
      !record(input.publicTable) || !properties(input.publicTable, ["columns", "rows"])) {
    throw new Error("Supply only title, intent, and a public table.");
  }
  const { columns, rows } = input.publicTable;
  if (!list(columns, 12, safeToken) || !columns.length || !Array.isArray(rows) || rows.length > MAX_ROWS) {
    throw new Error("Use 1–12 column labels and at most 2,000 rows.");
  }
  const cells: string[][] = [];
  for (const row of rows) {
    if (!Array.isArray(row) || row.length !== columns.length) throw new Error("Each row must match the table columns.");
    cells.push(row.map((value: unknown) => {
      if (value === null) return "";
      if (typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value))) return String(value);
      if (typeof value === "string" && value.length <= MAX_CELL) return plain(value);
      throw new Error("Use only short text, finite numbers, booleans or null in cells.");
    }));
  }
  const body = JSON.stringify({ title: input.title, columns, rows: cells } satisfies ResultTable);
  if (Buffer.byteLength(body) > 512 * 1024) throw new Error("The public table exceeds 512 KiB.");
  return body;
}

export type RowKey = string | number;
export type Row = { key?: RowKey; cells: string[]; details: string[]; fields: string[] };
export type Projection = {
  view: string;
  title: string;
  source: string;
  readAt: string;
  columns: { field: string; label: string }[];
  details: string[];
  selectable: boolean;
  rows: Row[];
};
export type Selection = { view: string; action: "continue"; ids: [RowKey]; fields: string[] };
export type Completion = Selection | { cancelled: true };

export function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function safeProperty(value: unknown): value is string {
  return safeToken(value) && value !== "__proto__" && value !== "prototype" && value !== "constructor";
}

// Strip terminal control strings and bidirectional overrides before display. Keep ZWJ for grapheme shaping.
export function plain(value: string): string {
  return value.replace(/(?:\x1b\]|\x9d)[^\x07\x1b\x9c]*(?:\x07|\x1b\\|\x9c|$)/g, "")
    .replace(/(?:\x1b[P^_X]|[\x90\x98\x9e\x9f])[^\x1b\x9c]*(?:\x1b\\|\x9c|$)/g, "")
    .replace(/(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]/g, "")
    .replace(/[\r\n\t\u2028\u2029]/g, " ")
    .replace(/[\x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "");
}

function safeToken(value: unknown): value is string {
  return typeof value === "string" && value.length <= MAX_TOKEN && value.trim() !== "" &&
    !/[\ud800-\udfff]/u.test(value) && plain(value) === value;
}

function rowKey(value: unknown): value is RowKey {
  return safeToken(value) || (typeof value === "number" && Number.isSafeInteger(value));
}

function own(value: unknown, field: string): unknown {
  return record(value) && Object.hasOwn(value, field) ? value[field] : undefined;
}

function list<T>(value: unknown, max: number, check: (item: unknown) => item is T): value is T[] {
  return Array.isArray(value) && value.length <= max && value.every(check);
}

function properties(value: Record<string, unknown>, allowed: string[]): boolean {
  return Object.keys(value).every(name => allowed.includes(name));
}

function column(value: unknown): value is Projection["columns"][number] {
  return record(value) && properties(value, ["field", "label"]) && safeProperty(own(value, "field")) &&
    typeof value.label === "string" && value.label.length <= MAX_TOKEN && plain(value.label).trim() !== "";
}

function scalar(value: unknown): value is string | number | boolean {
  return typeof value === "string" || typeof value === "number" || typeof value === "boolean";
}

function display(value: unknown): string {
  const clean = scalar(value) ? plain(String(value)).trim() : list(value, MAX_FIELDS, scalar)
    ? value.map(item => plain(String(item)).trim()).filter(Boolean).join(", ") : "";
  return clean.length > MAX_CELL ? `${clean.slice(0, MAX_CELL).replace(/[\ud800-\udbff]$/, "")}…` : clean;
}

// Decide once for the projected rows so searching and sorting never change column positions.
function populated<T>(headers: T[], rows: Row[], part: "cells" | "details"): T[] {
  if (!rows.length || !headers.length) return headers;
  const indices = headers.map((_, i) => i).filter(i => rows.some(row => row[part][i] !== ""));
  for (const row of rows) row[part] = indices.map(i => row[part][i] || "–");
  return indices.map(i => headers[i]);
}

export function copyResult(outer: unknown): unknown {
  if (!record(outer) || own(outer, "isError") === true) throw new Error("The source did not return an available MCP result.");
  let data = own(outer, "structuredContent");
  if (!Object.hasOwn(outer, "structuredContent")) {
    const blocks = own(outer, "content");
    const block = Array.isArray(blocks) && blocks.length === 1 ? blocks[0] : undefined;
    const text = own(block, "text");
    if (own(block, "type") !== "text" || typeof text !== "string") throw new Error("The source must return structured data or one complete JSON text block.");
    if (Buffer.byteLength(text) > MAX_SNAPSHOT_BYTES) throw new Error("Source exceeds 1 MiB. Ask the user to narrow the read.");
    try {
      data = JSON.parse(text);
    } catch {
      throw new Error("The source text is not complete JSON.");
    }
    if (!record(data) && !Array.isArray(data)) throw new Error("The source must return an object or array.");
    return data;
  }
  if (!record(data) && !Array.isArray(data)) throw new Error("The source must return an object or array.");
  const json = JSON.stringify(data);
  if (Buffer.byteLength(json) > MAX_SNAPSHOT_BYTES) throw new Error("Source exceeds 1 MiB. Ask the user to narrow the read.");
  return JSON.parse(json);
}

export function project(input: unknown, data: unknown, meta: Pick<Projection, "view" | "source" | "readAt">): Projection {
  if (!record(input) || !properties(input, ["ref", "title", "path", "key", "columns", "details", "fields", "includeKeys"])) {
    throw new Error("Invalid view definition.");
  }
  const { title, path, key, columns, details = [], fields, includeKeys } = input;
  if (typeof title !== "string" || title.length > MAX_TOKEN || !plain(title).trim() || !list(path, 16, safeProperty) ||
      (key !== undefined && !safeProperty(key)) || !list(columns, 12, column) || columns.length === 0 ||
      !list(details, 12, safeProperty) || (fields !== undefined && !safeProperty(fields)) ||
      (includeKeys !== undefined && (key === undefined || !list(includeKeys, MAX_ROWS, rowKey))) ||
      new Set(columns.map(c => c.field)).size !== columns.length || new Set(details).size !== details.length) {
    throw new Error("Invalid path, columns, details, key or field options.");
  }
  const source = path.reduce(own, data);
  if (!Array.isArray(source)) throw new Error("The requested path must resolve to an array of objects.");
  const allowed = includeKeys === undefined ? undefined : new Set(includeKeys);
  if (allowed && allowed.size !== includeKeys?.length) throw new Error("Duplicate keys in includeKeys.");

  const seen = new Set<RowKey>();
  const rows: Row[] = [];
  for (const inputRow of source) {
    if (!record(inputRow)) throw new Error("The requested array must contain only objects.");
    let id: RowKey | undefined;
    if (key !== undefined) {
      const value = own(inputRow, key);
      if (!rowKey(value) || seen.has(value)) throw new Error("Row keys must be unique, safe strings or safe integers.");
      seen.add(value);
      id = value;
    }
    if (allowed && (id === undefined || !allowed.has(id))) continue;
    if (rows.length >= MAX_ROWS) throw new Error("View exceeds 2,000 rows. Narrow the view or the source read.");
    const options = fields === undefined ? undefined : own(inputRow, fields);
    if (options !== undefined && (!list(options, MAX_FIELDS, safeToken) || new Set(options).size !== options.length)) {
      throw new Error("Field options must be unique, safe strings.");
    }
    rows.push({ ...(id === undefined ? {} : { key: id }), cells: columns.map(c => display(own(inputRow, c.field))),
      details: details.map(field => display(own(inputRow, field))), fields: options ?? [] });
  }
  if (allowed && rows.length !== allowed.size) throw new Error("includeKeys contains a key outside the result.");
  const visible = populated(columns, rows, "cells");
  const visibleDetails = populated(details, rows, "details");
  if (!visible.length && key !== undefined) {
    visible.push({ field: key, label: key });
    for (const row of rows) row.cells = [String(row.key)];
  } else if (!visible.length) {
    if (!visibleDetails.length) throw new Error("No displayable columns. Choose scalar fields or short scalar lists from the same result.");
    for (const field of visibleDetails) visible.push({ field, label: field });
    for (const row of rows) {
      row.cells = row.details;
      row.details = [];
    }
    visibleDetails.length = 0;
  }
  return { ...meta, title: plain(title), columns: visible.map(({ field, label }) => ({ field, label: plain(label) })),
    details: visibleDetails, selectable: key !== undefined, rows };
}

export function summary(view: Projection): string {
  // Text mode deliberately discloses a small declared projection to the model.
  const lines = [`${view.title} | ${view.rows.length} rows`, `Source ${view.source} | Retrieved ${view.readAt}`];
  for (const row of view.rows.slice(0, 4)) {
    lines.push(view.columns.slice(0, 6).map(({ label }, i) => `${label.slice(0, 48)}: ${row.cells[i].slice(0, 64)}`).join(" | "));
    if (row.fields.length) lines.push(`Available fields: ${row.fields.slice(0, 8).map(field => field.slice(0, 48)).join(", ")}`);
  }
  if (!view.rows.length) lines.push("No rows.");
  if (view.rows.length > 4 || view.columns.length > 6) lines.push("This is a sample of the declared view.");
  lines.push("Interactive selection is unavailable. Explain the options and ask the user what to use.");
  return lines.join("\n");
}
