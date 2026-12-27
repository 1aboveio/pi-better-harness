import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { readHarnessSettings, updateHarnessSetting } from "../extensions/shared-harness-settings.ts";
import {
  readAutoMode, setAutoMode, setAutoModeForScope, setAutoModePreferences,
} from "../extensions/user-proxy/settings.ts";

function settingsFixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "pi-auto-mode-"));
  const original = process.env.PI_CODING_AGENT_DIR;
  const agentDir = join(root, "agent");
  process.env.PI_CODING_AGENT_DIR = agentDir;
  t.after(() => {
    if (original === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = original;
    rmSync(root, { recursive: true, force: true });
  });
  const workspace = join(root, "workspace");
  const siblingWorkspace = join(root, "other-workspace");
  for (const path of [agentDir, workspace, siblingWorkspace]) mkdirSync(path);
  const session = (id: string, cwd = workspace) => ({ cwd, sessionManager: { getSessionId: () => id } }) as ExtensionContext;
  return { root, agentDir, workspace, siblingWorkspace, session };
}

test("Autopilot starts Off and resolves explicit session, workspace, and agent-directory selections", t => {
  const { root, agentDir, siblingWorkspace, session } = settingsFixture(t);
  const current = session("current");
  const sibling = session("sibling");
  const elsewhere = session("elsewhere", siblingWorkspace);
  assert.equal(readAutoMode(current).mode, "off");
  assert.equal(readAutoMode(current).scope, "default");
  assert.deepEqual(readHarnessSettings(), {});

  updateHarnessSetting("unrelated", () => "keep");
  setAutoMode(current, "off");
  assert.equal(readAutoMode(session("current")).mode, "off");
  assert.equal(readAutoMode(current).scope, "session");
  assert.equal(readAutoMode(sibling).mode, "off");
  const explicitOff = readAutoMode(current);

  setAutoModeForScope(current, "workspace", "auto");
  assert.deepEqual(readAutoMode(current), explicitOff);
  assert.equal(readAutoMode(sibling).mode, "auto");
  assert.equal(readAutoMode(sibling).scope, "workspace");
  assert.equal(readAutoMode(elsewhere).mode, "off");
  const workspaceAuto = readAutoMode(sibling);

  setAutoModeForScope(current, "all", "auto");
  assert.deepEqual(readAutoMode(sibling), workspaceAuto);
  assert.equal(readAutoMode(elsewhere).mode, "auto");
  assert.equal(readAutoMode(elsewhere).scope, "all");
  setAutoMode(sibling, "off");
  assert.equal(readAutoMode(sibling).mode, "off");
  setAutoModeForScope(sibling, "session", "inherit");
  assert.equal(readAutoMode(sibling).mode, "auto");
  assert.notEqual(readAutoMode(sibling).revision, workspaceAuto.revision, "restoring inheritance must invalidate the earlier attempt");
  assert.equal(readHarnessSettings().unrelated, "keep");

  process.env.PI_CODING_AGENT_DIR = join(root, "other-agent");
  mkdirSync(process.env.PI_CODING_AGENT_DIR);
  assert.equal(readAutoMode(elsewhere).mode, "off");
  process.env.PI_CODING_AGENT_DIR = agentDir;
  assert.equal(readAutoMode(elsewhere).mode, "auto");
});

test("retired Shadow selections stay Off even under an enabled parent", t => {
  const { agentDir, workspace, session } = settingsFixture(t);
  const current = session("current");
  const legacy = { mode: "shadow", revision: "previous" };
  const enabled = { mode: "auto", revision: "enabled" };
  for (const scopes of [
    { all: legacy },
    { all: enabled, [`workspace:${realpathSync(workspace)}`]: legacy },
    { all: enabled, "session:current": legacy },
  ]) {
    updateHarnessSetting("autoMode", () => ({ [realpathSync(agentDir)]: { scopes } }));
    assert.equal(readAutoMode(current).mode, "off");
    setAutoMode(current, "auto");
    assert.equal(readAutoMode(current).mode, "auto");
  }
});

test("a live Off from another process invalidates the pending revision and re-enabling cannot restore it", t => {
  const { workspace, session } = settingsFixture(t);
  const current = session("current");
  setAutoMode(current, "auto");
  const pending = readAutoMode(current);
  setAutoMode(current, "auto");
  assert.deepEqual(readAutoMode(current), pending);

  const settingsUrl = new URL("../extensions/user-proxy/settings.ts", import.meta.url).href;
  execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", `
    import { setAutoMode } from ${JSON.stringify(settingsUrl)};
    setAutoMode({ cwd: ${JSON.stringify(workspace)}, sessionManager: { getSessionId: () => "current" } }, "off");
  `]);
  const disabled = readAutoMode(current);
  assert.equal(disabled.mode, "off");
  assert.notEqual(disabled.revision, pending.revision);
  setAutoMode(current, "auto");
  assert.equal(readAutoMode(current).mode, "auto");
  assert.notEqual(readAutoMode(current).revision, pending.revision);
});

test("changing preferences invalidates the effective revision without changing the mode", t => {
  const { session } = settingsFixture(t);
  const current = session("current");
  setAutoMode(current, "auto");
  const pending = readAutoMode(current);
  const text = "Prefer the smallest reversible change.\nEscalate changes to deadlines.";
  setAutoModePreferences(text);
  const updated = readAutoMode(current);
  assert.equal(updated.mode, "auto");
  assert.equal(updated.preferences, text);
  assert.notEqual(updated.revision, pending.revision);
  setAutoModePreferences(text);
  assert.deepEqual(readAutoMode(current), updated);
});

test("an invalid scoped selection fails closed even when a wider selection enables Auto", t => {
  const { agentDir, session } = settingsFixture(t);
  const current = session("current");
  setAutoModeForScope(current, "all", "auto");
  updateHarnessSetting("autoMode", value => {
    const profile = (value as Record<string, { scopes: Record<string, unknown> }>)[realpathSync(agentDir)]!;
    profile.scopes["session:current"] = { mode: "auto" };
    return value;
  });
  assert.equal(readAutoMode(current).mode, "off");
  assert.equal(readAutoMode(session("other")).mode, "auto");
});
