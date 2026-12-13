import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { harnessSettingsPath, updateHarnessSetting } from "./index.ts";
import { resolveHarnessShortcut } from "./shortcut.ts";

function fixture(t: { after(fn: () => void): void }) {
  const root = mkdtempSync(join(tmpdir(), "harness-shortcut-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { seams: { agentDir: () => root }, path: harnessSettingsPath({ agentDir: () => root }) };
}

test("resolveHarnessShortcut keeps the fallback, remaps, drops with off, and reports junk", t => {
  const f = fixture(t);
  assert.deepEqual(resolveHarnessShortcut("x", "alt+t", f.seams), { key: "alt+t" });
  updateHarnessSetting("x", () => "alt+space", f.seams);
  assert.deepEqual(resolveHarnessShortcut("x", "alt+t", f.seams), { key: "alt+space" });
  updateHarnessSetting("x", () => "ctrl+shift+pageup", f.seams);
  assert.deepEqual(resolveHarnessShortcut("x", "alt+t", f.seams), { key: "ctrl+shift+pageUp" });
  updateHarnessSetting("x", () => "off", f.seams);
  assert.deepEqual(resolveHarnessShortcut("x", "alt+t", f.seams), { key: undefined });
  updateHarnessSetting("x", () => 42, f.seams);
  assert.match(resolveHarnessShortcut("x", "alt+t", f.seams).error ?? "", /piBetterHarness\.x/);
  // pi-tui parses only ctrl/shift/alt/super; "meta+x" would match a bare "x".
  updateHarnessSetting("x", () => "meta+x", f.seams);
  assert.deepEqual(resolveHarnessShortcut("x", "alt+t", f.seams), { key: "alt+t", error: "Invalid piBetterHarness.x in global settings.json: expected \"off\" or one or more modifiers plus a key, e.g. \"alt+m\"." });
});
