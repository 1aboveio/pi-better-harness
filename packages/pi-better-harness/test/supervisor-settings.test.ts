import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readSupervisorSettings, setSupervisorEnabled, setSupervisorGate, setSupervisorScenario, setSupervisorScope } from "../extensions/settings/supervisor.ts";
import { readHarnessSettings, updateHarnessSetting } from "../extensions/shared-harness-settings.ts";

test("Supervisor settings preserve other selections and agent-directory settings", t => {
  const dir = mkdtempSync(join(tmpdir(), "pi-supervisor-"));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  const seams = { agentDir: () => dir };
  const initial = readSupervisorSettings(seams);
  assert.equal(initial.enabled, false);
  assert.deepEqual(initial.scenarios, []);
  assert.equal(initial.scope, "all");
  assert.equal(initial.gate.mode, "Auto");
  assert.deepEqual(readHarnessSettings(seams), {});
  updateHarnessSetting("supervisorMode", () => ({enabled:false, scenarios:["unrecognized-saved-scenario"]}), seams);
  updateHarnessSetting("unrelated", () => "retained", seams);
  const selected = setSupervisorScenario("stall-diagnosis", true, seams);
  assert.deepEqual(selected.scenarios, ["unrecognized-saved-scenario", "stall-diagnosis"]);
  assert.equal(selected.enabled, false);
  assert.equal(setSupervisorScenario("stall-diagnosis", true, seams).revision, selected.revision);
  const enabled = setSupervisorEnabled(true, seams);
  assert.notEqual(enabled.revision, selected.revision);
  assert.deepEqual(readSupervisorSettings(seams), enabled);
  const gate = {mode:"Decision", classifier:"openrouter/openai/decision", cooldownSeconds:0, conditions:["tool-error"]};
  const updated = setSupervisorGate(gate, seams);
  assert.notEqual(updated.revision, enabled.revision);
  assert.deepEqual(updated.scenarios, enabled.scenarios);
  assert.deepEqual(readSupervisorSettings(seams).gate, gate);
  assert.equal(setSupervisorGate(gate, seams).revision, updated.revision);
  assert.throws(() => setSupervisorGate({...gate, cooldownSeconds:-1}, seams), /cooldown/);
  assert.deepEqual(readSupervisorSettings(seams), updated);
  assert.equal(readHarnessSettings(seams).unrelated, "retained");
});

test("Supervisor session selection persists and changes the settings revision only when it changes", t => {
  const dir = mkdtempSync(join(tmpdir(), "pi-supervisor-scope-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const seams = { agentDir: () => dir };
  updateHarnessSetting("supervisorMode", () => ({ enabled: true, scenarios: ["stall-diagnosis"], revision: "legacy" }), seams);
  assert.equal(readSupervisorSettings(seams).scope, "all");

  const selected = setSupervisorScope("selected", ["session-b", "session-a", "session-b"], seams);
  assert.notEqual(selected.revision, "legacy");
  assert.equal(setSupervisorScope("selected", ["session-a", "session-b"], seams).revision, selected.revision);
  assert.deepEqual(setSupervisorScenario("scope-review", true, seams).sessionIds, ["session-a", "session-b"]);

  const empty = setSupervisorScope("selected", [], seams);
  assert.deepEqual(readSupervisorSettings(seams), empty);
  assert.notEqual(empty.revision, selected.revision);
  assert.throws(() => setSupervisorScope("selected", [""], seams), /Invalid Supervisor session selection/);
  assert.deepEqual(readSupervisorSettings(seams).sessionIds, []);
});
