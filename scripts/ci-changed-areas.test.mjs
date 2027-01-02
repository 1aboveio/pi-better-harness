/**
 * Guards the conditional-CI mapping: a path that no area claims, or a shared
 * file, must select every lane rather than silently reducing coverage.
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import { AREA_NAMES, selectAreas } from "./ci-changed-areas.mjs";

const selected = (files) => AREA_NAMES.filter((name) => selectAreas(files)[name]);

test("official model prompt Markdown is executable input", () => {
  assert.ok(selectAreas(["packages/pi-better-harness/lib/codex-models/texts/digest.md"]).workspace);
  assert.ok(selectAreas(["packages/pi-better-harness/lib/codex-models/texts/digest.md"]).extensions);
});

test("prompt templates and instruction modules select the workspace checks", () => {
  for (const path of [
    ".pi/prompts/review.md",
    ".pi/extensions/prompt-provider.ts",
    "packages/pi-better-harness/extensions/harness-instructions/modules/engineering.md",
    "packages/pi-better-harness/lib/prompt-revisions.mjs",
  ]) assert.deepEqual(selected([path]), ["workspace"], path);
  assert.deepEqual(selected(["docs/prompts/example.md"]), AREA_NAMES);
});

test("prose and local state select no lane", () => {
  assert.deepEqual(selected(["README.md", "docs/adr/0001-example.md", ".pi/settings.json"]), []);
});

test("no changed files selects no lane", () => {
  assert.deepEqual(selectAreas([]), Object.fromEntries(AREA_NAMES.map((n) => [n, false])));
});

test("an ordinary package edit selects only the workspace lane", () => {
  assert.deepEqual(selected(["packages/pi-better-read-aloud/src/index.ts"]), ["workspace"]);
});

test("real OpenSSH checks follow the login implementation, test and loopback fixtures", () => {
  for (const path of [
    "packages/pi-better-ssh/src/login-server.ts",
    "packages/pi-better-ssh/src/master-guard.mjs",
    "packages/pi-better-ssh/test/real-master.mjs",
    "packages/pi-better-harness/extensions/ssh/index.ts",
    "packages/ssh-core/index.ts",
    "scripts/sync-shared-ssh-core.mjs",
    "packages/pi-better-server/test/support/installed-embedded-ssh.mjs",
    "packages/pi-better-server/test/support/installed-embedded-tui.mjs",
  ]) assert.equal(selectAreas([path]).ssh, true, path);
  assert.equal(selectAreas(["packages/pi-better-ssh/README.md", "packages/pi-better-server/src/cli.ts"]).ssh, false);
});

test("the standalone UI runtime, skill and packaged fixture select Pi compatibility", () => {
  for (const path of ["src/index.ts", "src/interaction.ts", "skills/ui-gen/SKILL.md", "prompts/ui-gen.md",
    "test/fixtures/domain/SKILL.md", "test/installed.py"]) {
    assert.deepEqual(selected([`packages/pi-better-ui/${path}`]), ["workspace", "extensions"], path);
  }
});

test("local selection sockets, bundle, styles and browser fixture select workspace CI", () => {
  for (const path of ["lib/local-selection.mjs", "lib/local-session-console.mjs", "lib/local-session-terminal.mjs",
    "lib/local-session-ui.mjs", "lib/session-chat.css", "lib/build-session-chat.mjs", "web/session-chat.jsx",
    "web/interactive-selection.jsx", "web/ui/selection-controls.jsx", "test/interactive-selection.browser.py",
    "test/local-session-console.test.mjs", "test/navigator-hosts.test.mjs"]) {
    assert.equal(selectAreas([`packages/pi-better-harness/${path}`]).workspace, true, path);
  }
  assert.equal(selectAreas(["packages/pi-better-ui/test/fixtures/driver.ts"]).workspace, true);
});

test("Navigator sources, hosts, and providers each select workspace CI", () => {
  for (const path of [
    "packages/navigator/index.ts",
    "packages/navigator/panels.ts",
    "packages/harness-settings/runtime-profile.ts",
    "packages/pi-better-server/src/runtime/embedded.ts",
    "packages/pi-better-server/src/runtime/work-client.mjs",
    "packages/pi-better-subagents/direct-owner.ts",
    "packages/pi-better-subagents/index.ts",
    "packages/pi-better-subagents/navigator-logs.ts",
    "packages/pi-better-subagents/work-observation.ts",
    "packages/pi-better-background-tasks/src/navigator-provider.ts",
    "packages/pi-better-goal/src/index.ts",
    "packages/pi-better-harness/extensions/task-context/index.ts",
    "packages/pi-better-harness/test/navigator-hosts.test.mjs",
  ]) assert.equal(selectAreas([path]).workspace, true, path);
});

test("a sandbox edit exercises sandbox and installed Windows policy checks", () => {
  assert.deepEqual(selected(["packages/pi-better-sandbox/src/index.ts"]).sort(), [
    "resources",
    "sandbox",
    "windows",
    "workspace",
  ]);
});

test("a background-task edit adds sandbox, windows, extensions and installed generation checks", () => {
  assert.deepEqual(selected(["packages/pi-better-background-tasks/src/task.ts"]).sort(), [
    "extensions",
    "resources",
    "sandbox",
    "server",
    "windows",
    "workspace",
  ]);
});

test("installed generation checks follow the generation entry and archive inputs", () => {
  for (const path of [
    "packages/pi-better-harness/extensions/runtime-generation/generation.ts",
    "packages/pi-better-server/test/support/run-installed-generation-update.mjs",
    "scripts/runtime-publication.mjs",
    "scripts/runtime-generation.mjs",
    "scripts/runtime-sync-lock.mjs",
    "scripts/sync-runtime-client.mjs",
  ]) assert.equal(selectAreas([path]).server, true, path);
});

test("the Server host-compatibility shard is selected by each catalog launch path and shared inputs", () => {
  for (const path of [
    "packages/pi-better-subagents/direct-owner.ts",
    "packages/pi-better-server/src/runtime/embedded.ts",
    "packages/pi-better-server/src/handshake.ts",
    "packages/pi-better-subagents/managed-launch-host.ts",
    "packages/pi-better-server/src/runtime/domain/subagents/managed-launch-host.domain.mjs",
    "packages/pi-better-harness/extensions/subagents/index.ts",
    "packages/pi-better-subagents/foreground-model-view.ts",
    "packages/pi-better-subagents/extensions.mjs",
    "packages/pi-better-subagents/child-dependencies.mjs",
    "packages/pi-better-model-router/src/index.ts",
    "packages/harness-settings/runtime-profile.ts",
    "packages/navigator/index.ts",
    "scripts/sync-runtime-domain.mjs",
    "scripts/sync-runtime-client.mjs",
    "scripts/sync-shared-log-utils.mjs",
    "packages/pi-better-server/test/foreground-catalog-launch.test.ts",
    "packages/pi-better-server/test/support/foreground-catalog-sdk.mjs",
    "packages/pi-better-server/test/support/subagent-offline-model.ts",
  ]) assert.equal(selectAreas([path]).server, true, path);
});

test("the focused hosted executor check follows the daemon, foreground profiles, and SDK probes", () => {
  for (const path of [
    "packages/pi-better-server/src/server.ts",
    "packages/pi-better-server/src/hosted-executor-selection.ts",
    "packages/pi-better-server/src/native-hosted-executor.ts",
    "packages/pi-better-server/src/durable-hosted-executor.ts",
    "packages/pi-better-server/src/runtime/embedded.ts",
    "packages/pi-better-subagents/shared-runtime-profile.ts",
    "packages/harness-settings/runtime-profile.ts",
    "packages/pi-better-server/test/hosted-executor-selection.test.ts",
    "packages/pi-better-server/test/durable-host-selection.acceptance.ts",
    "packages/pi-better-server/test/durable-hosted.acceptance.ts",
    "packages/pi-better-server/test/durable-tool-authority.acceptance.mjs",
    "packages/pi-better-server/test/fixtures/agent/extensions/fake.ts",
    "scripts/isolate-registry.mjs",
    "package-lock.json",
  ]) assert.equal(selectAreas([path]).server, true, path);
});

test("extension source checks select the relevant native runners", () => {
  for (const path of ["default-extension-policy.ts", "extension-paths.mjs", "tests/default-extension-policy.test.mjs", "tests/extension-paths.test.mjs"]) {
    const areas = selectAreas([`packages/pi-better-subagents/${path}`]);
    assert.ok(areas.sandbox && areas.windows, path);
  }
  for (const path of ["packages/pi-better-subagents/linux-private-group.ts", "packages/pi-better-server/test/foreground-catalog-launch.test.ts",
    "packages/pi-better-server/test/support/foreground-catalog-sdk.mjs"]) assert.equal(selectAreas([path]).sandbox, true, path);
  for (const path of ["packages/pi-better-server/src/runtime/windows-directory.ts", "packages/pi-better-server/test/windows-extension-source.test.ts"]) {
    assert.equal(selectAreas([path]).windows, true, path);
  }
});

test("Windows checks follow their packages, shared sources and generation scripts", () => {
  for (const path of [
    "packages/ssh-core/src/index.ts",
    "packages/pi-better-ssh/src/native-windows.test.ts",
    "packages/operation-coordinator/src/validate.ts",
    "packages/pi-better-subagents/index.ts",
    "packages/pi-better-subagents/spawn.ts",
    "packages/pi-better-subagents/child-runtime.mjs",
    "packages/pi-better-harness/extensions/subagents/index.ts",
    "packages/pi-better-server/src/runtime/domain/subagents/spawn.domain.mjs",
    "packages/pi-better-server/src/runtime/guardian.ts",
    "packages/pi-better-harness/extensions/background-tasks/index.ts",
    "packages/pi-better-harness/extensions/runtime-generation/generation.ts",
    "scripts/npm-pack-result.mjs",
    "scripts/sync-runtime-domain.mjs",
    "packages/sandbox-core/index.ts",
    "packages/pi-better-sandbox/test/extension.test.ts",
    "packages/task-sandbox/exec.ts",
    "packages/pi-better-server/scripts/private-runtime/format.ts",
    "packages/pi-better-server/src/startup/artifact.ts",
    "packages/pi-better-server/src/startup/install.ts",
    "packages/pi-better-server/src/startup/stage-local.ts",
    "packages/pi-better-server/src/startup/managed-types.ts",
    "packages/pi-better-server/test/windows-runtime-directory.test.ts",
    "packages/pi-better-server/test/support/windows-fixture-acl.ts",
    "packages/pi-better-server/test/startup-install.test.ts",
    "packages/pi-better-server/test/node-options.test.ts",
    "packages/harness-settings/runtime-mode.ts",
    "packages/harness-settings/runtime-mode-settings.ts",
    "packages/harness-settings/runtime-profile.ts",
    "packages/pi-better-harness/extensions/supervisor/recipient.ts",
    "scripts/fixtures/startup-runtime-profile.mjs",
    "packages/harness-settings/runtime-fallback-state.ts",
    "packages/pi-better-harness/extensions/settings/runtime-modes.ts",
    "scripts/fixtures/direct-background-tools.mjs",
    "scripts/smoke-direct-subagents.mjs",
    "scripts/verify-windows-product.mjs",
    "scripts/verify-windows-runtime-user.ps1",
    "scripts/sync-runtime-domain.mjs",
    "packages/pi-better-server/src/runtime/client.ts",
    "packages/pi-better-server/src/runtime/status-cli.ts",
    "scripts/fixtures/direct-background-tools.mjs",
    "scripts/smoke-direct-subagents.mjs",
    "scripts/verify-windows-product.mjs",
    "packages/pi-better-server/test/support/subagent-offline-model.ts",
    "scripts/sync-operation-coordinator.mjs",
    "scripts/sync-runtime-client.mjs",
    "scripts/sync-runtime-client.test.mjs",
    "scripts/runtime-sync-lock.mjs",
    "scripts/runtime-publication.mjs",
    "scripts/runtime-generation.mjs",
    "scripts/atomic-write.mjs",
    "scripts/sync-shared-sandbox-core.mjs",
    "scripts/sync-task-sandbox.mjs",
    "scripts/sync-shared-ssh-core.mjs",
    "scripts/fixtures/windows-auto-subagents.mjs",
    "scripts/fixtures/windows-public-tools.mjs",
    "scripts/fixtures/windows-corporate-capture.cs",
    "scripts/fixtures/windows-corporate-export.ps1",
    "scripts/fixtures/windows-corporate-timeline.mjs",
    "scripts/fixtures/windows-runtime-generation.mjs",
    "scripts/fixtures/build-windows-installed-packs.ps1",
    "scripts/windows-runtime-generation-install.test.mjs",
    "packages/pi-better-server/test/installed-embedded-stages.test.ts",
    "packages/pi-better-server/test/support/installed-embedded-stages.mjs",
    "scripts/verify-windows-runtime-user.ps1",
  ]) assert.equal(selectAreas([path]).windows, true, path);

  for (const path of [
    "packages/pi-better-server/src/remote/context.ts", "CONTRIBUTING.md",
    "scripts/smoke-subagent-bootstrap.mjs",
    "scripts/fixtures/subagent-console.ps1",
    "scripts/fixtures/subagent-console.mjs",
    "scripts/verify-windows-managed-artifact.mjs",
    "scripts/verify-windows-runtime-service.mjs",
    "scripts/verify-windows-vm.ps1",
  ]) {
    assert.equal(selectAreas([path]).windows, false, path);
  }
});

test("Runtime Doctor changes select the existing native and POSIX checks", () => {
  for (const path of [
    "packages/pi-better-harness/bin/pi-better-doctor.mjs",
    "packages/pi-better-harness/lib/runtime-doctor.mjs",
    "packages/pi-better-harness/test/runtime-doctor-cli.test.ts",
    "packages/pi-better-server/src/runtime/doctor.ts",
    "packages/pi-better-server/src/runtime/doctor-probe.ts",
    "packages/pi-better-server/test/runtime-doctor.test.ts",
    "packages/harness-settings/runtime-mode.ts",
  ]) {
    const areas = selectAreas([path]);
    assert.equal(areas.windows, true, path);
    assert.equal(areas.resources, true, path);
  }
  const extension = selectAreas(["packages/pi-better-harness/extensions/runtime-doctor/index.ts"]);
  assert.equal(extension.windows, true);
  assert.equal(extension.extensions, true);
  assert.equal(selectAreas(["scripts/verify-windows-product.mjs"]).windows, true);
  assert.equal(selectAreas(["scripts/fixtures/windows-doctor-policy.mjs"]).windows, true);
  assert.equal(selectAreas(["scripts/fixtures/windows-doctor-policy.installed.mjs"]).windows, true);
});

test("resource measurements follow their runtime, fixtures and packaging inputs", () => {
  for (const path of [
    "packages/pi-better-server/src/runtime/work-client.mjs",
    "packages/pi-better-server/test/runtime-standalone.test.ts",
    "packages/pi-better-server/test/support/subagent-offline-model.ts",
    "packages/pi-better-server/scripts/measure-full-runtime/probe.mjs",
    "scripts/runtime-sync-lock.mjs",
    "scripts/runtime-publication.mjs",
    "scripts/runtime-generation.mjs",
    "scripts/sync-runtime-client.test.mjs",
    "scripts/sync-runtime-client.mjs",
  ]) assert.equal(selectAreas([path]).resources, true, path);
  for (const path of [
    "packages/pi-better-server/test/work-budget.test.ts",
    "packages/pi-better-model-router/src/index.ts",
  ]) {
    const areas = selectAreas([path]);
    assert.equal(areas.server, true, path);
    assert.equal(areas.resources, false, path);
  }
});

test("the lockfile selects every lane", () => {
  assert.deepEqual(selected(["package-lock.json"]), [...AREA_NAMES]);
});

test("this workflow selects every lane", () => {
  assert.deepEqual(selected([".github/workflows/ci.yml"]), [...AREA_NAMES]);
});

test("editing a catalog role selects the workspace catalog check", () => {
  assert.ok(selected(["packages/pi-better-subagents/roles/role.developer.md"]).includes("workspace"));
});

test("a path no area claims selects every lane", () => {
  assert.deepEqual(selected(["vitest.shared.config.ts"]), [...AREA_NAMES]);
});

test("a workspace manifest selects every lane", () => {
  assert.deepEqual(selected(["packages/pi-better-ssh/package.json"]), [...AREA_NAMES]);
});

test("a shared test driver selects every lane", () => {
  assert.deepEqual(selected(["scripts/isolate-registry.mjs"]), [...AREA_NAMES]);
});

test("the sandbox manifest is treated as sandbox code", () => {
  assert.deepEqual(selected(["docs/tests/sandbox-compatibility.smoke.manifest.json"]), ["sandbox"]);
});

test("sandbox contract and acceptance inputs select the sandbox checks", () => {
  for (const path of [
    "docs/adr/0027-sandbox-tools-and-permissions.md",
    "scripts/sandbox-permissions.tui.e2e.test.mjs",
    "packages/pi-better-server/test/support/subagent-offline-model.ts",
    "packages/pi-better-server/test/support/subagent-launch-sdk.mjs",
    "packages/pi-better-server/test/runtime-subagent-park-fixture.ts",
    "packages/pi-better-server/test/runtime-subagent-park-resume.test.ts",
    "packages/pi-better-server/test/runtime-subagent-supervision.test.ts",
    "packages/pi-better-server/test/runtime-subagent-supervisor-tools.test.ts",
    "packages/pi-better-server/test/support/supervision-launch-host.ts",
    "packages/pi-better-server/test/daemon-owner.test.ts",
    "packages/pi-better-server/test/runtime-cancellation.test.ts",
    "packages/pi-better-server/test/runtime-lifecycle.test.ts",
    "packages/pi-better-server/test/runtime-result-supervision.test.ts",
    "packages/pi-better-subagents/tests/continuation.test.mjs",
  ]) assert.ok(selected([path]).includes("sandbox"), path);
});
