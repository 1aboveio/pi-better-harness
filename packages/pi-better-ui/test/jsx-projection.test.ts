import assert from "node:assert/strict";
import test from "node:test";
import type { Frame, ViewNode } from "../src/jsx/protocol.ts";
import { createProjection } from "../src/jsx/validate.ts";

const node = (id: number, tag: string, children: number[] = [], props: ViewNode["props"] = {}): ViewNode =>
  ({ id, tag, children, props, events: [] });
const apply = (projection: ReturnType<typeof createProjection>, frame: Partial<Frame>) =>
  projection.apply(JSON.stringify({ changed: [], removed: [], inspected: 0, ...frame }));

test("generated toggle buttons project only Boolean aria-pressed values", () => {
  const view = createProjection();
  apply(view, { roots: [1], changed: [node(1, "button", [], { "aria-pressed": false })] });
  apply(view, { changed: [node(1, "button", [], { "aria-pressed": true })] });
  assert.equal(view.node(1)?.props["aria-pressed"], true);
  assert.throws(() => apply(createProjection(), { roots: [1], changed: [node(1, "button", [], { "aria-pressed": "true" })] }), /invalid-patch/);
  assert.throws(() => apply(createProjection(), { roots: [1], changed: [node(1, "div", [], { "aria-pressed": true })] }), /invalid-patch/);
});

test("a graphic and its mapped selection reject unsupported props atomically", () => {
  const view = createProjection();
  const svg = node(1, "svg", [], { width: 100, height: 100, "aria-label": "Readings" });
  const button = node(2, "button", [3], { "data-pi-row": 0 });
  const text = { ...node(3, "#"), text: "Select reading" };
  const roots = [1, 2];
  assert.throws(() => apply(view, { roots, changed: [{ ...svg, props: { ...svg.props, role: "img" } }, button, text] }), /invalid-patch/);
  assert.throws(() => apply(view, { roots, changed: [svg, { ...button, props: { ...button.props, type: "button" } }, text] }), /invalid-patch/);
  assert.equal(view.node(2), undefined);
  apply(view, { roots, changed: [svg, button, text] });
  assert.deepEqual(view.node(2), button);
});

test("patches reject orphaning, double-parenting and disconnected cycles without mutating the live tree", () => {
  const view = createProjection();
  const original = [node(1, "main", [2, 3]), node(2, "section", [4]), node(3, "section"), node(4, "div", [5]), node(5, "p")];
  apply(view, { roots: [1], changed: original });
  assert.throws(() => apply(view, { changed: [node(2, "section")] }), /invalid-patch/);
  assert.throws(() => apply(view, { changed: [node(3, "section", [4])] }), /invalid-patch/);
  assert.throws(() => apply(view, { roots: [], changed: [node(5, "p", [1])] }), /invalid-patch|limit/);
  assert.deepEqual(view.node(2), original[1]);
  assert.deepEqual(view.node(3), original[2]);
  assert.deepEqual(view.node(5), original[4]);
  const moved = apply(view, { changed: [node(2, "section"), node(3, "section", [4])] });
  assert.equal(moved.hostInspected, 4, "validate both edited parents and the moved subtree");
  assert.deepEqual(view.node(3)?.children, [4]);
  assert.equal(apply(view, { changed: [node(1, "main", [3, 2])] }).hostInspected, 1);
  apply(view, { changed: [node(3, "section")], removed: [4, 5] });
  assert.equal(view.node(4), undefined);
  assert.equal(view.node(5), undefined);
});

test("changed marker definitions must satisfy untouched references within the existing scope", () => {
  const view = createProjection();
  apply(view, { roots: [1, 5], changed: [node(1, "svg", [2, 4]), node(2, "defs", [3]), node(3, "marker", [], { id: "tip" }),
    node(4, "line", [], { markerEnd: "url(#tip)" }), node(5, "svg", [6]), node(6, "defs")] });
  assert.throws(() => apply(view, { changed: [node(3, "marker", [], { id: "new" })] }), /invalid-patch/);
  assert.throws(() => apply(view, { changed: [node(2, "defs"), node(6, "defs", [3])] }), /invalid-patch/);
  const rename = apply(view, { changed: [node(3, "marker", [], { id: "new" }), node(4, "line", [], { markerEnd: "url(#new)" })] });
  assert.equal(rename.hostInspected, 2);
  apply(view, { changed: [node(2, "defs"), node(4, "line")], removed: [3] });
  assert.equal(view.node(3), undefined);
});
