import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readSupervisorSettings, setSupervisorEnabled, setSupervisorScenario } from "../extensions/settings/supervisor.ts";
import { readHarnessSettings, updateHarnessSetting } from "../extensions/shared-harness-settings.ts";

test("Supervisor settings preserve other selections and agent-directory settings", t => {
  const dir = mkdtempSync(join(tmpdir(), "pi-supervisor-"));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  const seams = { agentDir: () => dir };
  assert.deepEqual(readSupervisorSettings(seams), {enabled:false, scenarios:[]});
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
  assert.equal(readHarnessSettings(seams).unrelated, "retained");
});
