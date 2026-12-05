import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { EXECUTION_MODES, EXECUTION_OVERRIDES, canFallbackToDirect, managedStartupFailure, resolveRuntimeMode, type RuntimeFailure } from "./runtime-mode.ts";
import { readRuntimeModes, writeRuntimeMode } from "./runtime-mode-settings.ts";
import * as bundled from "../pi-better-harness/extensions/shared-runtime-mode-settings.ts";
import * as background from "../pi-better-background-tasks/src/shared-runtime-mode-settings.ts";
import { subagentRuntimeMode, setConfigPathForTests, writeExecutionMode } from "../pi-better-subagents/config.ts";

test("persisted execution modes resolve consistently through deployed component readers", t => {
  const agentDir = mkdtempSync(join(tmpdir(), "runtime-modes-"));
  const seams = { agentDir: () => agentDir };
  const path = join(agentDir, "settings.json");
  setConfigPathForTests(path);
  t.after(() => { setConfigPathForTests(undefined); rmSync(agentDir, { recursive: true, force: true }); });

  assert.deepEqual(readRuntimeModes(seams), {
    global: "auto", subagents: resolveRuntimeMode(undefined, undefined), backgroundTasks: resolveRuntimeMode(undefined, undefined),
  });
  for (const global of [undefined, null, "invalid", ...EXECUTION_MODES]) {
    for (const override of [undefined, null, "invalid", ...EXECUTION_OVERRIDES]) {
      writeFileSync(path, JSON.stringify({ piBetterHarness: { runtime: { executionMode: global },
        subagents: { executionMode: override }, backgroundTasks: { executionMode: override } } }));
      const overrideValid = EXECUTION_MODES.some(mode => mode === override);
      const globalValid = EXECUTION_MODES.some(mode => mode === global);
      const expected = { requestedMode: overrideValid ? override : "inherit", effectiveMode: overrideValid ? override : globalValid ? global : "auto",
        source: overrideValid ? "component" : globalValid ? "global" : "default" };
      assert.deepEqual(subagentRuntimeMode(), expected);
      assert.deepEqual(bundled.readRuntimeModes(seams).subagents, expected);
      assert.deepEqual(background.readRuntimeModes(seams).backgroundTasks, expected);
    }
  }

  mkdirSync(join(agentDir, "extensions"));
  const legacy = join(agentDir, "extensions", "pi-better-subagents-config.json");
  writeFileSync(legacy, '{"executionMode":"auto","maxConcurrent":7}');
  const original = '{"theme":"dark","piBetterHarness":{"runtime":{"executionMode":"direct"}}}';
  writeFileSync(path, original);
  const auto = { requestedMode: "auto", effectiveMode: "auto", source: "component" };
  assert.deepEqual(subagentRuntimeMode(), auto);
  assert.deepEqual(bundled.readRuntimeModes(seams).subagents, auto);
  assert.equal(readFileSync(path, "utf8"), original, "read-back leaves existing settings alone");
  writeExecutionMode("inherit");
  assert.deepEqual(subagentRuntimeMode(), { requestedMode: "inherit", effectiveMode: "direct", source: "global" });
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), {
    theme: "dark", piBetterHarness: { runtime: { executionMode: "direct" }, subagents: { executionMode: "inherit", maxConcurrent: 7 } },
  });
  writeRuntimeMode("backgroundTasks", "auto", seams);
  assert.deepEqual(background.readRuntimeModes(seams).backgroundTasks, auto);
  writeRuntimeMode("subagents", "auto", seams);
  assert.deepEqual(subagentRuntimeMode(), auto);
  assert.throws(() => writeRuntimeMode("runtime", "inherit", seams), /Invalid runtime/);
});

test("Auto fallback requires infrastructure failure, no admission, and independent Direct preflight", () => {
  const managedFailure: RuntimeFailure = { reason: "infrastructure-unavailable", stage: "runtime-directory-selection",
    message: "The corporate profile denies executable-cache writes (EACCES)", admission: "not-submitted" };
  const eligible = { mode: "auto", managedFailure, supportsDirect: true, directPreflight: "passed", cancelled: false } as const;
  assert.equal(canFallbackToDirect(eligible), true);
  assert.equal(canFallbackToDirect({ ...eligible, managedFailure: { ...managedFailure, admission: "confirmed-not-admitted" } }), true);
  for (const reason of ["policy-refused", "unsafe-trust-boundary", "cancelled", "unsupported-capability", "outcome-unknown"] as const) {
    assert.equal(canFallbackToDirect({ ...eligible, managedFailure: { ...managedFailure, reason } }), false, reason);
  }
  for (const admission of ["unknown", "partial", "admitted"] as const) {
    assert.equal(canFallbackToDirect({ ...eligible, managedFailure: { ...managedFailure, admission } }), false, admission);
  }
  for (const mode of ["managed", "direct"] as const) assert.equal(canFallbackToDirect({ ...eligible, mode }), false);
  for (const directPreflight of ["denied", "untested"] as const) assert.equal(canFallbackToDirect({ ...eligible, directPreflight }), false);
  assert.equal(canFallbackToDirect({ ...eligible, supportsDirect: false }), false);
  assert.equal(canFallbackToDirect({ ...eligible, cancelled: true }), false);
});

test("a truncated legacy Subagents file leaves modern Direct settings in force", t => {
  const agentDir = mkdtempSync(join(tmpdir(), "runtime-legacy-invalid-"));
  const seams = { agentDir: () => agentDir };
  const path = join(agentDir, "settings.json");
  setConfigPathForTests(path);
  t.after(() => { setConfigPathForTests(undefined); rmSync(agentDir, { recursive: true, force: true }); });
  mkdirSync(join(agentDir, "extensions"));
  const legacy = join(agentDir, "extensions", "pi-better-subagents-config.json");
  writeFileSync(legacy, "{");
  writeFileSync(path, '{"piBetterHarness":{"runtime":{"executionMode":"direct"},"backgroundTasks":{"executionMode":"direct"}}}');

  const inherited = { requestedMode: "inherit", effectiveMode: "direct", source: "global" };
  const explicit = { requestedMode: "direct", effectiveMode: "direct", source: "component" };
  assert.deepEqual(subagentRuntimeMode(), inherited);
  assert.deepEqual(background.readRuntimeModes(seams).backgroundTasks, explicit);
  assert.deepEqual(bundled.readRuntimeModes(seams), { global: "direct", subagents: inherited, backgroundTasks: explicit });
  writeRuntimeMode("backgroundTasks", "managed", seams);
  assert.equal(readRuntimeModes(seams).backgroundTasks.effectiveMode, "managed");
  assert.throws(() => writeExecutionMode("auto"), SyntaxError);
  assert.equal(readFileSync(legacy, "utf8"), "{");
});

test("startup evidence preserves the canonical #1044 phase and rejects untyped permission errors", () => {
  const typed = Object.assign(new Error("The executable cache refused access"), {
    code: "MANAGED_STARTUP_UNAVAILABLE", phase: "runtime-cache-root",
  });
  assert.deepEqual(managedStartupFailure(typed), { reason: "infrastructure-unavailable", stage: "runtime-cache-root",
    admission: "not-submitted", message: typed.message });
  for (const message of ["EACCES", "runtime-unavailable: invalid registration", "permission: unsafe runtime state", "sandbox policy refused",
    "runtime-unavailable: Error: permission: no usable Windows runtime root", "runtime-unavailable: Error: permission: Windows refused to start the verified runtime"]) {
    assert.equal(managedStartupFailure(new Error(message)), undefined);
  }
});
