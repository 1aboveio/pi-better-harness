import "./sync-operation-coordinator.mjs";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { writeFileAtomically } from "./atomic-write.mjs";

const root = resolve(import.meta.dirname, "..");
const logUtilsSource = resolve(root, "packages/log-utils/index.ts");
const navigatorSource = resolve(root, "packages/navigator/index.ts");
const renderSchedulerSource = resolve(root, "packages/render-scheduler/index.ts");
const stallDetectorSource = resolve(root, "packages/stall-detector/index.ts");
const failureObservationsSource = resolve(root, "packages/failure-observations/index.ts");
const permissionBlockerSource = resolve(root, "packages/failure-observations/permission-blocker.ts");
const callbackBatcherSource = resolve(root, "packages/callback-batcher/index.ts");
const harnessSettingsSource = resolve(root, "packages/harness-settings/index.ts");
const harnessShortcutSource = resolve(root, "packages/harness-settings/shortcut.ts");
const harnessShortcutTargets = [
  "packages/pi-better-goal/src/shared-harness-shortcut.ts",
  "packages/pi-better-harness/extensions/shared-harness-shortcut.ts",
];
const executionPolicySource = resolve(root, "packages/pi-better-harness/extensions/execution-policy.ts");
const executionPolicyTargets = [
  "packages/pi-better-subagents/shared-execution-policy.ts",
  "packages/pi-better-background-tasks/src/shared-execution-policy.ts",
];
const worktreeContextSource = resolve(root, "packages/pi-better-harness/extensions/worktree-context.ts");
const worktreeContextTargets = [
  "packages/pi-better-subagents/shared-worktree-context.ts",
];
const sandboxDiagnosticsSource = resolve(root, "packages/sandbox-diagnostics/index.ts");
const sandboxDiagnosticsTargets = [
  "packages/pi-better-sandbox/shared-sandbox-diagnostics.ts",
  "packages/pi-better-subagents/shared-sandbox-diagnostics.ts",
  "packages/pi-better-background-tasks/src/shared-sandbox-diagnostics.ts",
];
const harnessSettingsTargets = [
  "packages/callback-batcher/shared-harness-settings.ts",
  "packages/pi-better-subagents/shared-harness-settings.ts",
  "packages/pi-better-background-tasks/src/shared-harness-settings.ts",
  "packages/pi-better-goal/src/shared-harness-settings.ts",
  "packages/pi-better-sandbox/shared-harness-settings.ts",
  "packages/pi-better-harness/extensions/shared-harness-settings.ts",
  "packages/navigator/shared-harness-settings.ts",
];
const banner = "// Generated from packages/log-utils/index.ts. Do not edit directly.\n";
const logUtilsTargets = [
  resolve(root, "packages/pi-better-background-tasks/src/shared-log-utils.ts"),
  resolve(root, "packages/pi-better-subagents/shared-log-utils.ts"),
];
const navigatorTargets = [
  resolve(root, "packages/pi-better-background-tasks/src/shared-navigator.ts"),
  resolve(root, "packages/pi-better-subagents/shared-navigator.ts"),
];
const navigatorPanelTargets = [
  "packages/navigator/shared-navigator-panels.ts",
  "packages/pi-better-background-tasks/src/shared-navigator-panels.ts",
  "packages/pi-better-subagents/shared-navigator-panels.ts",
  "packages/pi-better-goal/src/shared-navigator-panels.ts",
  "packages/pi-better-harness/extensions/shared-navigator-panels.ts",
];
const renderSchedulerTargets = [
  resolve(root, "packages/navigator/shared-render-scheduler.ts"),
  resolve(root, "packages/pi-better-background-tasks/src/shared-render-scheduler.ts"),
  resolve(root, "packages/pi-better-subagents/shared-render-scheduler.ts"),
  resolve(root, "packages/pi-better-goal/src/shared-render-scheduler.ts"),
];
const stallDetectorTargets = [
  resolve(root, "packages/pi-better-background-tasks/src/shared-stall-detector.ts"),
  resolve(root, "packages/pi-better-subagents/shared-stall-detector.ts"),
  resolve(root, "packages/pi-better-goal/src/shared-stall-detector.ts"),
];
const failureObservationsTargets = [
  resolve(root, "packages/pi-better-background-tasks/src/shared-failure-observations.ts"),
  resolve(root, "packages/pi-better-subagents/shared-failure-observations.ts"),
];
const callbackBatcherTargets = [
  resolve(root, "packages/pi-better-background-tasks/src/shared-callback-batcher.ts"),
  resolve(root, "packages/pi-better-subagents/shared-callback-batcher.ts"),
];
const logUtilsContent = `${banner}${readFileSync(logUtilsSource, "utf8")}`;
const permissionBlockerTargets = [
  resolve(root, "packages/pi-better-subagents/shared-permission-blocker.ts"),
  resolve(root, "packages/pi-better-sandbox/shared-permission-blocker.ts"),
  resolve(root, "packages/pi-better-background-tasks/src/shared-permission-blocker.ts"),
  resolve(root, "packages/pi-better-goal/src/shared-permission-blocker.ts"),
];
const navigatorContent = readFileSync(navigatorSource, "utf8");
const renderSchedulerContent = `// Generated from packages/render-scheduler/index.ts. Do not edit directly.\n${readFileSync(renderSchedulerSource, "utf8")}`;
const stallDetectorContent = `// Generated from packages/stall-detector/index.ts. Do not edit directly.\n${readFileSync(stallDetectorSource, "utf8")}`;
const callbackBatcherContent = `// Generated from packages/callback-batcher/index.ts. Do not edit directly.\n${readFileSync(callbackBatcherSource, "utf8")}`;

// Standalone Pi packages expose the same menu without depending on the Harness bundle.
for (const directory of ["pi-better-background-tasks/src", "pi-better-subagents", "pi-better-sandbox", "pi-better-goal/src", "pi-better-server/src", "pi-better-read-aloud/src"]) {
  for (const name of ["commands", "menu", "registry", "page", "copy"]) {
    const source = `packages/pi-better-harness/extensions/settings/${name}.ts`;
    const code = readFileSync(resolve(root, source), "utf8")
      .replace(/"\.\/(menu|registry|page|copy)\.ts"/g, '"./shared-harness-$1.ts"');
    writeFileAtomically(resolve(root, "packages", directory, `shared-harness-${name}.ts`), `// Generated from ${source}. Do not edit directly.\n${code}`);
  }
}

for (const target of executionPolicyTargets) {
  writeFileAtomically(resolve(root, target), `// Generated from packages/pi-better-harness/extensions/execution-policy.ts. Do not edit directly.\n${readFileSync(executionPolicySource, "utf8")}`);
}

for (const target of worktreeContextTargets) {
  writeFileAtomically(resolve(root, target), `// Generated from packages/pi-better-harness/extensions/worktree-context.ts. Do not edit directly.\n${readFileSync(worktreeContextSource, "utf8")}`);
}

for (const target of harnessSettingsTargets) {
  writeFileAtomically(resolve(root, target), `// Generated from packages/harness-settings/index.ts. Do not edit directly.\n${readFileSync(harnessSettingsSource, "utf8")}`);
}

for (const target of harnessShortcutTargets) {
  const code = readFileSync(harnessShortcutSource, "utf8").replaceAll('"./index.ts"', '"./shared-harness-settings.ts"');
  writeFileAtomically(resolve(root, target), `// Generated from packages/harness-settings/shortcut.ts. Do not edit directly.\n${code}`);
}

for (const directory of ["pi-better-subagents", "pi-better-background-tasks/src", "pi-better-harness/extensions"]) {
  const names = ["runtime-mode", "runtime-mode-settings", "runtime-profile"];
  if (directory !== "pi-better-harness/extensions") names.push("runtime-fallback-state");
  for (const name of names) {
    const source = `packages/harness-settings/${name}.ts`;
    const code = readFileSync(resolve(root, source), "utf8")
      .replace('"./index.ts"', '"./shared-harness-settings.ts"')
      .replace('"./runtime-mode.ts"', '"./shared-runtime-mode.ts"')
      .replace('"../pi-better-server/src/runtime/windows-native.ts"', '"./shared-windows-native.mjs"');
    writeFileAtomically(resolve(root, "packages", directory, `shared-${name}.ts`), `// Generated from ${source}. Do not edit directly.\n${code}`);
  }
}

for (const target of sandboxDiagnosticsTargets) {
  const content = readFileSync(sandboxDiagnosticsSource, "utf8")
    .replaceAll('"../harness-settings/index.ts"', '"./shared-harness-settings.ts"')
    .replaceAll('"../failure-observations/permission-blocker.ts"', '"./shared-permission-blocker.ts"');
  writeFileAtomically(resolve(root, target), `// Generated from packages/sandbox-diagnostics/index.ts. Do not edit directly.\n${content}`);
}

for (const target of logUtilsTargets) {
  writeFileAtomically(target, logUtilsContent);
}

for (const target of navigatorTargets) {
  writeFileAtomically(target, navigatorContent);
}

for (const target of navigatorPanelTargets) {
  writeFileAtomically(resolve(root, target), `// Generated from packages/navigator/panels.ts. Do not edit directly.\n${readFileSync(resolve(root, "packages/navigator/panels.ts"), "utf8")}`);
}

for (const target of renderSchedulerTargets) {
  writeFileAtomically(target, renderSchedulerContent);
}

for (const target of stallDetectorTargets) {
  writeFileAtomically(target, stallDetectorContent);
}

for (const target of failureObservationsTargets) {
  const source = readFileSync(failureObservationsSource, "utf8").replaceAll('"./permission-blocker.ts"', '"./shared-permission-blocker.ts"');
  writeFileAtomically(target, `// Generated from packages/failure-observations/index.ts. Do not edit directly.\n${source}`);
}

for (const target of permissionBlockerTargets) {
  writeFileAtomically(target, `// Generated from packages/failure-observations/permission-blocker.ts. Do not edit directly.\n${readFileSync(permissionBlockerSource, "utf8")}`);
}

for (const target of callbackBatcherTargets) {
  writeFileAtomically(target, callbackBatcherContent);
}