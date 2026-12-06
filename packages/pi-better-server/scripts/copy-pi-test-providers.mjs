import { cpSync, mkdirSync, symlinkSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

const [root, prefix] = process.argv.slice(2);
if (!root || !prefix) throw new Error("Usage: copy-pi-test-providers.mjs <workspace> <prefix>");
for (const name of ["pi-better-subagents", "pi-better-background-tasks", "pi-better-sandbox", "operation-coordinator", "pi-better-goal", "pi-better-harness"]) {
  cpSync(join(root, "packages", name), join(prefix, "packages", name), {
    recursive: true, filter: path => !["node_modules", ".work", ".pi-compat"].includes(basename(path)),
  });
}
// Server's delivery-drift fixture also exercises the real Harness operator action.
const harnessModules = join(prefix, "packages/pi-better-harness/node_modules");
mkdirSync(harnessModules, { recursive: true });
for (const name of ["pi-better-background-tasks", "pi-better-server"]) {
  const provider = resolve(prefix, "packages", name);
  symlinkSync(provider, join(harnessModules, name), "junction");
}
for (const file of ["package.json", "extensions/settings/supervisor.ts", "extensions/shared-harness-settings.ts"]) {
  const target = join(prefix, "packages/pi-better-harness", file);
  mkdirSync(dirname(target), { recursive: true });
  cpSync(join(root, "packages/pi-better-harness", file), target);
}
