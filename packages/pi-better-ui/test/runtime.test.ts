import assert from "node:assert/strict";
import { test } from "node:test";
import type { TerminalInputHandler } from "@earendil-works/pi-coding-agent";
import { KeybindingsManager, TUI_KEYBINDINGS, visibleWidth } from "@earendil-works/pi-tui";
import { Interaction } from "../src/interaction.ts";
import { capabilities } from "../src/capabilities.ts";
import { guardRepeatedConfirmation, terminalView } from "../src/terminal.ts";
import { copyResult, project, summary, type Completion } from "../src/view.ts";

const meta = { view: "view-one", source: "fixture", readAt: "2026-01-01T00:00:00.000Z" };
const definition = { ref: "current", title: "Options", path: [], key: "id", columns: [{ field: "label", label: "Name" }], fields: "options", details: ["notes"] };
const rows = [
  { id: 7, label: "東京\x1b]52;c;clipboard\x07", options: ["value", "date"], notes: "First\x1b[2J detail", unused: "do not disclose" },
  { id: "7", label: "Alternate", options: ["other"] },
];

test("confirmation ownership survives terminal reports and ends on release and a fresh press", () => {
  const listeners = new Set<TerminalInputHandler>();
  const ui = { onTerminalInput(listener: TerminalInputHandler) {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  } };
  const consumed = (data: string) => [...listeners].some(listener => listener(data)?.consume === true);
  const keys = new KeybindingsManager(TUI_KEYBINDINGS);
  const enter = "\x1b[13;1:1u";
  const repeat = "\x1b[13;1:2u";
  const release = "\x1b[13;1:3u";
  guardRepeatedConfirmation(ui, keys, enter);

  for (const report of ["\x1b[?1;2c", "\x1b[20;40R", "\x1b[I"]) assert.equal(consumed(report), false);
  assert.equal(consumed(enter), true);
  assert.equal(consumed("\x1b[200~draft edit\x1b[201~"), false);
  assert.equal(consumed(repeat), true);
  assert.equal(consumed(release), false);
  assert.equal(consumed(enter), false);
  assert.equal(listeners.size, 0);
  assert.equal(consumed(repeat), false);

  guardRepeatedConfirmation(ui, keys, enter);
  assert.equal(consumed("\x1b[9;1:3u"), false);
  assert.equal(consumed(repeat), true, "a different key-up leaves Enter owned by the dialog");
  assert.equal(consumed(release), false);
  assert.equal(consumed(enter), false, "a fresh press after matching key-up submits the untouched draft");
  assert.equal(listeners.size, 0);

  const dispose = guardRepeatedConfirmation(ui, keys, enter);
  assert.ok(dispose);
  dispose();
  assert.equal(consumed(repeat), false);
});

test("capture prefers the structured result, rejects errors and split text, and owns its bounded copy", () => {
  const structuredContent = { items: [{ value: "center" }] };
  const captured = copyResult({ structuredContent, content: [{ type: "text", text: "truncated" }] });
  structuredContent.items[0].value = "updated";
  assert.deepEqual(captured, { items: [{ value: "center" }] });
  assert.deepEqual(copyResult({ content: [{ type: "text", text: '[{"id":1}]' }] }), [{ id: 1 }]);
  assert.throws(() => copyResult({ isError: true, structuredContent }), /available MCP result/);
  assert.throws(() => copyResult({ content: [{ type: "text", text: "[" }, { type: "text", text: "]" }] }), /one complete/);
  assert.throws(() => copyResult({ content: [{ type: "text", text: "[omitted" }] }), /not complete JSON/);
  assert.throws(() => copyResult({ structuredContent: { text: "字".repeat(350000) } }), /exceeds 1 MiB/);
});

test("projection validates own paths, typed identifiers, options and limits without exposing undeclared data", () => {
  const view = project({ ...definition, includeKeys: [7] }, rows, meta);
  assert.deepEqual(view.rows, [{ key: 7, cells: ["東京"], details: ["First detail"], fields: ["value", "date"] }]);
  assert.throws(() => project({ ...definition, path: ["__proto__"] }, rows, meta), /Invalid path/);
  assert.throws(() => project({ ...definition, path: ["items"] }, Object.create({ items: rows }), meta), /resolve to an array/);
  assert.throws(() => project({ ...definition, includeKeys: [8] }, rows, meta), /outside/);
  assert.throws(() => project({ ...definition, command: "arbitrary" }, rows, meta), /Invalid view/);
  assert.throws(() => project(definition, [rows[0], rows[0]], meta), /unique/);
  assert.throws(() => project(definition, [{ ...rows[0], options: ["edited\x1b[2J"] }], meta), /safe strings/);
  assert.throws(() => project(definition, Array.from({ length: 2001 }, (_, id) => ({ id })), meta), /2,000 rows/);
  const empty = project({ ...definition, key: undefined }, [], meta);
  assert.equal(empty.selectable, false);
  assert.match(summary(empty), /No rows.*\nInteractive selection is unavailable/);
});

test("catalog drops empty columns and details after narrowing, keeping values aligned for selection", () => {
  const columns = ["time", "label", "capabilities", "enabled", "count"].map(field => ({ field, label: field }));
  const input = { ...definition, columns, details: ["time", "notes"], includeKeys: [1, 2] };
  const view = project(input, [
    { id: 1, label: "Orders", time: { unit: "day" }, capabilities: [], enabled: false, count: 0, options: ["net"] },
    { id: 2, label: "Unknown", time: null, capabilities: [" ", ""], enabled: "\x1b[2J", notes: ["one", "two"] },
    { id: 3, time: "yesterday", capabilities: ["list"] },
  ], meta);
  const completed: Completion[] = [];
  const interaction = new Interaction(view, () => true, result => completed.push(result), () => {});
  const claim = interaction.claim(meta.view, "web");
  assert.ok(claim.ok);
  assert.deepEqual(claim.present.columns.map(c => c.field), ["label", "enabled", "count"]);
  assert.deepEqual(claim.present.details, ["notes"]);
  assert.deepEqual(claim.present.rows, [
    { key: 1, cells: ["Orders", "false", "0"], details: ["–"], fields: ["net"] },
    { key: 2, cells: ["Unknown", "–", "–"], details: ["one, two"], fields: [] },
  ]);
  assert.match(summary(view), /label: Orders \| enabled: false \| count: 0/);
  assert.ok(interaction.answer("web", { view: meta.view, epoch: claim.present.epoch, action: "continue", ids: [1], fields: ["net"] }).ok);
  assert.deepEqual(completed, [{ view: meta.view, action: "continue", ids: [1], fields: ["net"] }]);
});

test("read-only results retain populated details when every declared column is empty", () => {
  const view = project({ ...definition, key: undefined, details: ["empty", "available", "balance"] },
    [{ label: null, available: false, balance: 0, private: "hidden" }, { label: "", balance: 5 }], meta);
  assert.equal(view.selectable, false);
  assert.deepEqual(view.columns.map(column => column.field), ["available", "balance"]);
  assert.deepEqual(view.rows.map(row => row.cells), [["false", "0"], ["–", "5"]]);
  assert.deepEqual(view.details, []);
  assert.deepEqual(view.rows.map(row => row.details), [[], []]);
  assert.match(summary(view), /available: false \| balance: 0/);
});

test("no displayable columns uses only a declared key or requests a corrected projection", () => {
  const data = [{ id: 0, label: { nested: "private" }, other: "private" }];
  const view = project(definition, data, meta);
  assert.deepEqual(view.columns, [{ field: "id", label: "id" }]);
  assert.deepEqual(view.rows, [{ key: 0, cells: ["0"], details: [], fields: [] }]);
  assert.throws(() => project({ ...definition, key: undefined }, data, meta), /No displayable columns/);
});

test("a shortened Pi tool ID survives discovery, grouping, fallback and selection", () => {
  const namespace = "mcp__regional_inventory_reporting_and_reconciliation_catalog_service";
  const name = "mcp__regional_inventory_reporting_and_reconciliation_ca_51e031c8";
  const tool = { name, namespace: { name: namespace }, description: "List inventory",
    sourceInfo: { path: "builtin:mcp", source: "builtin", scope: "temporary", origin: "top-level" },
    parameters: { type: "object", properties: {} }, exposure: "direct" } as const;
  const registry = { getAllTools: () => [tool], getActiveTools: () => [name] };
  for (const catalogStatus of ["not_read", "empty", "denied", "unavailable"] as const) {
    const groups = catalogStatus === "not_read" ? [] : [{ label: "Inventory", tools: [name] }];
    const { projection, available } = capabilities(registry, { namespace, catalogStatus, groups }, meta.view);
    assert.deepEqual(projection.rows.map(row => row.cells), [[...groups.map(group => group.label), name, "List inventory"]]);
    const completed: Completion[] = [];
    const view = new Interaction(projection, available, answer => completed.push(answer), () => {});
    assert.ok(view.submit(name, []).ok);
    assert.deepEqual(completed, [{ view: meta.view, action: "continue", ids: [name], fields: [] }]);
  }
});

test("capabilities group only advertised MCP tools and recheck visibility before accepting a selection", () => {
  const namespace = "mcp__demo";
  const tool = { name: "mcp__demo__list", namespace: { name: namespace }, description: "List orders\x1b[2J",
    sourceInfo: { path: "builtin:mcp", source: "builtin", scope: "temporary", origin: "top-level" },
    parameters: { type: "object", properties: {} }, exposure: "deferred" } as const;
  let reads = 0;
  const active = ["mcp__demo__get"];
  const registry = { getActiveTools: () => active, getAllTools: () => {
    reads++;
    return [tool, { ...tool, name: active[0] ?? "mcp__demo__get", exposure: "direct" as const },
      { ...tool, name: "mcp__demo__hide", exposure: "hidden" as const },
      { ...tool, name: "mcp__demo__inactive", exposure: "direct" as const },
      { ...tool, name: "mcp__demo__spoof", sourceInfo: { ...tool.sourceInfo, path: "other" } },
      { ...tool, name: "mcp__demo__extra__list", namespace: { name: "mcp__demo__extra" } }];
  } };
  const { projection, available } = capabilities(registry, { namespace, catalogStatus: "not_read", groups: [{ label: "订单", tools: ["list"] }] }, meta.view);
  assert.equal(projection.rows.length, 2);
  assert.deepEqual(projection.rows.find(row => row.key === tool.name)?.cells, ["订单", "list", "List orders"]);
  const completed: Completion[] = [];
  const interaction = new Interaction(projection, available, result => completed.push(result), () => {});
  const component = terminalView(interaction, { fg: (_color: unknown, text: string) => text } as any,
    new KeybindingsManager(TUI_KEYBINDINGS), () => {}, () => 30);
  component.handleInput("订单");
  for (let i = 0; i < 60; i++) assert.match(component.render(90).join("\n"), /Search \(1\/2\)/);
  assert.equal(reads, 1);
  const claim = interaction.claim(meta.view, "client");
  assert.ok(claim.ok);
  assert.deepEqual(claim.present.rows.map(row => row.key).sort(), ["mcp__demo__get", tool.name]);
  active.pop();
  assert.equal(interaction.answer("client", { view: meta.view, epoch: claim.present.epoch, action: "continue", ids: ["mcp__demo__get"], fields: [] }).ok, false);
  assert.deepEqual(completed, [{ cancelled: true }]);
  assert.throws(() => capabilities(registry, { namespace, catalogStatus: "empty", groups: [{ label: "A", tools: ["hide"] }] }, meta.view), /describeNamespace/);
});

test("a claim projects allowed data once, releases its epoch and accepts one typed answer", () => {
  const completed: Completion[] = [];
  const view = new Interaction(project({ ...definition, includeKeys: [7] }, rows, meta), () => true, answer => completed.push(answer), () => {});
  view.state.query = "東京";
  assert.deepEqual(view.availability(), { version: "pi-ui/1", view: "view-one", status: "available" });
  const old = view.claim("view-one", "first");
  assert.ok(old.ok);
  assert.equal(old.present.initial.query, "東京");
  assert.deepEqual(old.present.rows.map(row => row.key), [7]);
  assert.doesNotMatch(JSON.stringify(old.present), /unused|do not disclose|"ref"/);
  old.present.initial.query = "edited in presenter";
  assert.equal(view.claim("view-one", "competing").ok, false);
  assert.equal(view.release("view-one", old.present.epoch, "competing"), false);
  assert.equal(view.release("view-one", old.present.epoch, "first"), true);
  const claim = view.claim("view-one", "first");
  assert.ok(claim.ok);
  assert.equal(claim.present.initial.query, "東京");
  assert.notEqual(old.present.epoch, claim.present.epoch);
  const answer = { view: "view-one", epoch: claim.present.epoch, action: "continue", ids: [7], fields: ["date"] };
  assert.equal(view.answer("first", { ...answer, epoch: old.present.epoch }).ok, false);
  assert.equal(view.answer("other", answer).ok, false);
  assert.equal(view.answer("first", { ...answer, ids: ["7"] }).ok, false);
  assert.equal(view.answer("first", { ...answer, fields: ["other"] }).ok, false);
  assert.equal(view.answer("first", { ...answer, action: "cancel" }).ok, false);
  assert.equal(view.answer("first", answer).ok, true);
  assert.equal(view.answer("first", answer).ok, false);
  view.cancel();
  assert.deepEqual(completed, [{ view: "view-one", action: "continue", ids: [7], fields: ["date"] }]);
});

test("revocation cancels a claim and an oversized web projection remains available in the terminal", () => {
  const completed: Completion[] = [];
  let authorized = true;
  const finish = (answer: Completion) => completed.push(answer);
  const view = new Interaction(project(definition, rows, meta), () => authorized, finish, () => {});
  const claim = view.claim("view-one", "client");
  assert.ok(claim.ok);
  authorized = false;
  assert.equal(view.answer("client", { view: "view-one", epoch: claim.present.epoch, action: "cancel" }).ok, false);
  assert.equal(view.availability(), null);
  assert.deepEqual(completed, [{ cancelled: true }]);

  const long = Array.from({ length: 800 }, (_, id) => ({ id, label: "字".repeat(300) }));
  const large = new Interaction(project(definition, long, meta), () => true, finish, () => {});
  const refusal = large.claim("view-one", "client");
  assert.deepEqual(refusal, { ok: false, reason: "View exceeds the web size limit. Continue in the terminal." });
  assert.equal(large.submit(799, []).ok, true);
});

test("a notification that replaces the claim cannot return the old projection", () => {
  let firstNotification = true;
  let replacement: ReturnType<Interaction["claim"]> | undefined;
  const view = new Interaction(project(definition, rows, meta), () => true, () => {}, () => {
    if (!view.claimed || !firstNotification) return;
    firstNotification = false;
    view.reclaim();
    replacement = view.claim("view-one", "replacement");
  });
  const stale = view.claim("view-one", "first");
  assert.equal(stale.ok, false);
  assert.equal("present" in stale, false);
  assert.ok(replacement?.ok);
  assert.equal(view.answer("replacement", {
    view: "view-one", epoch: replacement.present.epoch, action: "continue", ids: [7], fields: ["date"],
  }).ok, true);
});

test("Page Up wraps the sort and field cursors by a full eight-row page", () => {
  const data = [{ ...rows[0], options: ["value", "date", "state"] }];
  const columns = [{ field: "label", label: "Name" }, { field: "id", label: "ID" }, { field: "notes", label: "Notes" }];
  const view = new Interaction(project({ ...definition, columns }, data, meta), () => true, () => {}, () => {});
  const component = terminalView(view, { fg: (_color: unknown, text: string) => text } as any,
    new KeybindingsManager(TUI_KEYBINDINGS), () => {}, () => 40);
  const press = (...keys: string[]) => keys.forEach(key => component.handleInput(key));
  component.render(120);
  press("\t", " ", "\t", "\x1b[5~");
  assert.match(component.render(120).join("\n"), /> Sort: ID/);
  press("\t", "\t", "\x1b[5~", " ");
  assert.match(component.render(120).join("\n"), /> Fields: \[x\] date/);
  assert.deepEqual(view.state.fields, ["date"]);
});

test("keyboard search, sort, details, fields and redraw preserve the selected row", () => {
  const completed: Completion[] = [];
  let redraws = 0;
  let authorityChecks = 0;
  const view = new Interaction(project(definition, rows, meta), () => { authorityChecks++; return true; }, answer => completed.push(answer), () => {});
  const component = terminalView(view, { fg: (_color: unknown, text: string) => text } as any,
    new KeybindingsManager(TUI_KEYBINDINGS), () => { redraws++; }, () => 25);
  component.focused = true;
  const press = (...keys: string[]) => keys.forEach(key => component.handleInput(key));
  press("東京", "\t", " ", "\t", "\r", "\t", "\r", "\t", "\x1b[B", " ");
  assert.deepEqual(view.state.fields, ["date"]);
  assert.match(component.render(60).join("\n"), /First detail/);
  press("\t", "\t", "\x15", "Alternate", "\x1b[Z", "\r");
  assert.match(component.render(60).join("\n"), /Selection hidden/);
  assert.deepEqual(completed, []);
  press("\t", "\x15");
  const before = redraws;
  for (let i = 0; i < 60; i++) {
    component.invalidate();
    const width = i % 2 ? 40 : 100;
    const lines = component.render(width);
    assert.ok(lines.every(line => visibleWidth(line) <= width));
    assert.match(lines.join("\n"), /Selected: 7 \| date/);
  }
  assert.equal(redraws, before);
  assert.equal(authorityChecks, 0);
  press("\x1b[Z", "\r", "\r");
  assert.deepEqual(completed, [{ view: "view-one", action: "continue", ids: [7], fields: ["date"] }]);
  assert.equal(authorityChecks, 1);
});
