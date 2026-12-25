import assert from "node:assert/strict";
import { test } from "node:test";
import type { TerminalInputHandler } from "@earendil-works/pi-coding-agent";
import { KeybindingsManager, TUI_KEYBINDINGS, visibleWidth } from "@earendil-works/pi-tui";
import { Interaction } from "../src/interaction.ts";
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
