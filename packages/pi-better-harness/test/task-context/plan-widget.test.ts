import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { stripVTControlCharacters } from "node:util";
import { visibleWidth } from "@earendil-works/pi-tui";
import { replacePlan } from "../../extensions/task-context/plan-state.js";
import { renderCompactPlan } from "../../extensions/task-context/plan-render.js";
import { createPlanWidget } from "../../extensions/task-context/plan-widget.js";
import { renderWorkflowFrame, type WorkflowFrame } from "../../extensions/task-context/workflow-view.js";

function useGhostty(t: TestContext) {
  const program = process.env.TERM_PROGRAM;
  process.env.TERM_PROGRAM = "ghostty";
  t.after(() => {
    if (program === undefined) delete process.env.TERM_PROGRAM;
    else process.env.TERM_PROGRAM = program;
  });
}

test("the Goal button changes pointer and highlight only at its visible edges on Ghostty", t => {
  useGhostty(t);
  const writes: string[] = [];
  const prefix = "\x1b[33mtodo\x1b[39m  1/2 complete   ";
  const label = "[Start Goal]";
  const width = visibleWidth(prefix + label);
  const button = { y: 0, left: visibleWidth(prefix), right: width };
  const widget = createPlanWidget(() => [prefix + label], () => false, () => false, () => {},
    (x, y) => y === 0 && x >= button.left && x < button.right ? () => assert.fail("hover must not start a Goal") : undefined,
    undefined, { terminal: { write: text => writes.push(text) } }, () => button);
  const move = (x: number) => widget.handleMouse({ type: "move", button: "none", x, y: 1, width });
  widget.render(width);
  assert.equal(move(button.left - 1), undefined);
  assert.equal(move(button.left)?.render, true);
  const hovered = widget.render(width)[1]!;
  assert.equal(stripVTControlCharacters(hovered), stripVTControlCharacters(prefix) + label);
  const highlight = /\x1b\[7m(.*?)\x1b\[27m/.exec(hovered);
  assert.equal(stripVTControlCharacters(highlight?.[1] ?? ""), label);
  assert.equal(move(button.right - 1)?.render, false);
  assert.equal(move(button.right)?.render, true);
  assert.equal(widget.render(width)[1], prefix + label);
  assert.deepEqual(writes, ["\x1b]22;pointer\x1b\\", "\x1b]22;default\x1b\\"]);
});

test("the workflow divider uses its drag bounds and releases the pointer outside the panel on Ghostty", t => {
  useGhostty(t);
  const writes: string[] = [];
  const resize = "\x1b]22;ew-resize\x1b\\";
  const reset = "\x1b]22;default\x1b\\";
  const dispatch = (_data: string) => false;
  const tui = { terminal: { write: (data: string) => writes.push(data) }, handleViewportInput: dispatch };
  let frame: WorkflowFrame;
  const widget = createPlanWidget(width => {
    const node = { ids: ["ship"], name: "ship", label: [{ color: "text", text: "Ship" }], parents: [] };
    frame = renderWorkflowFrame([], [node], ["Heading"], width, { fg: (_, text) => text }, false);
    return frame.lines;
  }, () => false, () => false, () => assert.fail("unexpected toggle"), undefined,
  { resizeAt: (x, y) => frame.resizeAt(x, y), save: () => assert.fail("unexpected save") }, tui);
  const width = 80;
  const lines = widget.render(width);
  const y = lines.findIndex(line => line.includes(" │ "));
  assert.ok(y > 1);
  const x = lines[y]!.indexOf("│");
  const move = { type: "move", button: "none", x, y, width };
  widget.handleMouse({ ...move, y: y - 1 });
  widget.handleMouse({ ...move, x: x - 2 });
  assert.deepEqual(writes, []);
  for (const dx of [-1, 0, 1]) {
    assert.deepEqual(widget.handleMouse({ ...move, x: x + dx }), { handled: true, render: false });
  }
  assert.deepEqual(writes, [resize]);
  tui.handleViewportInput("\x1b[<35;1;1M");
  assert.deepEqual(writes, [resize, reset]);
  assert.equal(tui.handleViewportInput, dispatch);
  widget.handleMouse(move);
  tui.handleViewportInput("\x1b[O");
  assert.equal(tui.handleViewportInput, dispatch);
  widget.handleMouse(move);
  widget.render(30);
  widget.handleMouse({ ...move, width: 30, x: 15 });
  assert.deepEqual(writes, [resize, reset, resize, reset, resize, reset]);
  widget.render(width);
  widget.handleMouse(move);
  widget.invalidate();
  assert.equal(writes.at(-1), reset);
});

test("plain left clicks unfold and fold the real plan render without capturing editor keys", () => {
  const plan = replacePlan(null, Array.from({ length: 9 }, (_, index) => ({ step: `Task ${index + 1}`, status: "pending" })), undefined, 100);
  let expanded = false;
  const widget = createPlanWidget((width, disclosure) => renderCompactPlan(plan, width, { fg: (_color, text) => text }, expanded, { disclosure }),
    () => true, () => expanded, () => { expanded = !expanded; });
  const click = { type: "click", button: "left", x: 3, y: 1, width: 100 };
  assert.equal(widget.render(100).filter((line) => line.includes("Task ")).length, 5);
  assert.equal(widget.handleInput, undefined);
  for (const event of [
    { ...click, type: "wheel" }, { ...click, type: "drag" },
    { ...click, button: "right" }, { ...click, shift: true }, { ...click, alt: true }, { ...click, ctrl: true },
    { ...click, y: 0 }, { ...click, y: 100 }, { ...click, x: -1 },
  ]) assert.equal(widget.handleMouse(event), undefined);
  assert.equal(expanded, false);
  assert.deepEqual(widget.handleMouse({ ...click, type: "press" }), { handled: true, render: false });
  assert.equal(expanded, false, "a press registers the click target but must not toggle");
  assert.deepEqual(widget.handleMouse(click), { handled: true, render: true });
  assert.equal(widget.render(100).filter((line) => line.includes("Task ")).length, 9);
  widget.handleMouse({ ...click, y: 5 });
  assert.equal(widget.render(100).filter((line) => line.includes("Task ")).length, 5);
  widget.invalidate();
  assert.equal(widget.handleMouse(click), undefined, "invalidated bounds cannot toggle an invisible widget");
});

test("the folded widget heads the section as todo and keeps the caret inside 80 columns", () => {
  const plan = replacePlan(null, Array.from({ length: 9 }, (_, index) => ({ step: `Task ${index + 1}`, status: "pending" })), undefined, 100);
  let expanded = false;
  const widget = createPlanWidget((width, disclosure) => renderCompactPlan(plan, width, { fg: (_color, text) => text }, expanded, { disclosure }),
    () => true, () => expanded, () => { expanded = !expanded; });
  const folded = widget.render(80);
  assert.equal(folded[0], "", "the section keeps its leading gap");
  assert.equal(folded[1], "todo \u25b8  0/9 complete", "the fold caret follows the heading in a stable position");
  assert.doesNotMatch(folded.join("\n"), /\bplan\b/i);
  assert.ok(folded.every((line) => visibleWidth(line) <= 80));
  widget.handleMouse({ type: "click", button: "left", x: 3, y: 1, width: 80 });
  assert.equal(widget.render(80)[1], "todo \u25be  0/9 complete");
});
