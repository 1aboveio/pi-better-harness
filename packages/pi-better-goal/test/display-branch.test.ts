import assert from "node:assert/strict";
import test from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { createBranchProjection } from "../src/display-branch.js";

for (const index of ["intact", "missing parent", "wrong entry", "cycle", "replaced anchor"] as const) {
  test(`display rebuilds from the active branch with ${index}`, t => {
    const manager = SessionManager.inMemory();
    const append = (content: string) => manager.appendMessage({ role: "user", content, timestamp: 1 });
    const root = append("root");
    const anchor = append("anchor");
    const display = createBranchProjection<string[]>((entries, previous = []) => [...previous, ...entries.map(e => e.id)]);
    assert.deepEqual(display.read(manager), [root, anchor]);

    if (index === "intact" || index === "wrong entry") manager.branch(root);
    const leaf = append("current branch");
    const readEntry = manager.getEntry.bind(manager);
    const lookup = t.mock.method(manager, "getEntry", (id: string) => {
      if (index === "missing parent" && id === anchor) return undefined;
      if (index === "wrong entry" && id === root) return readEntry(anchor);
      if (index === "cycle" && id === leaf) return { ...readEntry(leaf)!, parentId: leaf };
      if (index === "replaced anchor" && id === anchor) return { ...readEntry(anchor)! };
      return readEntry(id);
    });
    const expected = index === "intact" || index === "wrong entry" ? [root, leaf] : [root, anchor, leaf];
    const history = t.mock.method(manager, "getBranch");
    assert.deepEqual(display.read(manager), expected);
    assert.equal(history.mock.callCount(), 1);

    lookup.mock.restore();
    const next = append("after recovery");
    assert.deepEqual(display.read(manager), [...expected, next]);
    const reads = history.mock.callCount();
    assert.deepEqual(display.read(manager), [...expected, next]);
    assert.equal(history.mock.callCount(), reads);
  });
}
