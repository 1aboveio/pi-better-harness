import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

function readPackage(path) {
  try {
    const value = JSON.parse(readFileSync(path, "utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("expected an object");
    return value;
  } catch (error) {
    throw new Error(`Cannot read package manifest ${path}: ${error.message}`);
  }
}

// Accept only literal relative paths and a single final '*' segment. New npm
// glob syntax must be implemented deliberately rather than silently omitted.
export function selectWorkspaces(root) {
  const manifest = readPackage(join(root, "package.json"));
  const patterns = Array.isArray(manifest.workspaces) ? manifest.workspaces : manifest.workspaces?.packages;
  if (!Array.isArray(patterns) || patterns.length === 0) throw new Error("No workspace patterns declared");

  const paths = new Set();
  for (const pattern of patterns) {
    if (typeof pattern !== "string" || !/^[\w.-]+(?:\/[\w.-]+)*(?:\/\*)?$/.test(pattern) ||
        pattern.split("/").some((part) => part === "." || part === "..")) {
      throw new Error(`Unsupported workspace pattern: ${String(pattern)}`);
    }
    if (pattern.endsWith("/*")) {
      const parent = pattern.slice(0, -2);
      for (const entry of readdirSync(join(root, parent), { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name, "en"))) {
        if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
        const path = `${parent}/${entry.name}`;
        if (existsSync(join(root, path, "package.json"))) paths.add(path);
      }
    } else {
      paths.add(pattern);
    }
  }

  const selected = [];
  let serverCount = 0;
  for (const path of paths) {
    const pkg = readPackage(join(root, path, "package.json"));
    if (pkg.name === "pi-better-server") {
      serverCount++;
    } else if (pkg.scripts && Object.hasOwn(pkg.scripts, "test")) {
      selected.push(path);
    }
  }
  if (serverCount !== 1) throw new Error(`Expected exactly one pi-better-server workspace; found ${serverCount}`);
  return selected;
}

function parseShard(args) {
  if (args.length === 0) return null;
  if (args.length === 2 && args[0] === "--shard" && args[1].trim() === args[1] && /^[1-9]\d*\/[1-9]\d*$/.test(args[1])) {
    const [index, total] = args[1].split("/").map(Number);
    if (Number.isSafeInteger(index) && Number.isSafeInteger(total) && index <= total) {
      return { index, total };
    }
  }
  throw new Error("Usage: node scripts/test-ci-workspaces.mjs [--shard INDEX/TOTAL] (safe positive integers, 1 <= INDEX <= TOTAL)");
}

// Keep longer suites apart while retaining the same workspace discovery.
const sixWayAssignments = new Map([
  ["packages/pi-better-background-tasks", 2],
  ["packages/pi-better-sandbox", 5],
  ["packages/sandbox-diagnostics", 6],
]);

// Run 49000430739 measured 83s for Background Tasks, 43s for Harness, and
// 99s for Operation Coordinator. Keep the historical runtime cache and both
// compatibility fixtures together in the workflow's workspaces-6 lane.
const ciAssignments = new Map([
  ["packages/stall-detector", 1],
  ["packages/failure-observations", 2],
  ["packages/pi-better-background-tasks", 2],
  ["packages/log-utils", 3],
  ["packages/pi-better-harness", 3],
  ["packages/render-scheduler", 3],
  ["packages/pi-better-goal", 5],
  ["packages/pi-better-model-router", 5],
  ["packages/pi-better-read-aloud", 5],
  ["packages/pi-better-sandbox", 5],
  ["packages/operation-coordinator", 6],
  ["packages/callback-batcher", 7],
  ["packages/harness-settings", 7],
  ["packages/navigator", 7],
  ["packages/pi-better-ssh", 7],
  ["packages/sandbox-core", 7],
  ["packages/sandbox-diagnostics", 7],
  ["packages/ssh-core", 7],
  ["packages/task-sandbox", 7],
]);

// In the same run, extension health (105s) and continuation (107s) each
// dominated a shard. Start them first and keep them off the large workspaces.
// The other measured long files start before the automatically distributed tail.
const subagentCiFiles = new Map([
  [1, ["extension_health_lifecycle", "metadata-lock", "git_clone_workspace_live"]],
  [2, ["catalog-real-pi.acceptance", "work_observation_recovery"]],
  [3, ["timing_lifecycle", "completion_delivery_once", "navigator_reload_extension_path"]],
  [4, ["continuation", "widget_flicker", "worker-waits-bridge"]],
  [5, ["task_runtime", "batch_spawn_end_to_end", "worker-waits-races", "navigator_close_extension_path"]],
  [7, ["assignment-outcomes", "work-runtime-fixture", "archive_history_budget", "catalog-lifecycle", "continuation-runtime", "review-runtime"]],
]);

export function selectSubagentCiFiles(workspaceRoot, lane) {
  const files = readdirSync(join(workspaceRoot, "tests")).filter(name => name.endsWith(".test.mjs")).sort();
  const preferred = subagentCiFiles.get(lane) ?? [];
  const pinned = new Set([...subagentCiFiles.values()].flat().map(name => `${name}.test.mjs`));
  // Leave headroom on the long-file lanes and the Background Tasks lane.
  const tailLanes = [1, 2, 3, 3, 4, 5, 5, 7, 7];
  const tail = files.filter(name => !pinned.has(name)).filter((_, index) => tailLanes[index % tailLanes.length] === lane);
  const available = new Set(files);
  return [...preferred.map(name => `${name}.test.mjs`).filter(name => available.has(name)), ...tail].map(name => `tests/${name}`);
}

export function runWorkspaceTests(root, args = []) {
  const shard = parseShard(args);
  const ci = shard?.total === 7;
  const assignments = ci ? ciAssignments : shard?.total === 6 ? sixWayAssignments : undefined;
  const flexLanes = [2, 3, 5, 7];
  for (const [position, workspace] of selectWorkspaces(root).entries()) {
    const splitSuite = shard && workspace === "packages/pi-better-subagents";
    if (shard && !splitSuite) {
      const fallback = ci ? flexLanes[position % flexLanes.length] : position % shard.total + 1;
      const index = assignments?.get(workspace) ?? fallback;
      if (index !== shard.index) continue;
    }
    const command = ["run", splitSuite ? "test:shard" : "test", "--workspace", workspace];
    if (splitSuite && ci) {
      const files = selectSubagentCiFiles(join(root, workspace), shard.index);
      if (!files.length) continue;
      command.push("--", "--test-concurrency=3", ...files);
    } else if (splitSuite) {
      command.push("--", `--test-shard=${shard.index}/${shard.total}`, "tests/*.test.mjs");
    }
    const result = spawnSync("npm", command, { cwd: root, stdio: "inherit" });
    if (result.error) throw result.error;
    if (result.signal) throw new Error(`Workspace ${workspace} terminated by ${result.signal}`);
    if (result.status !== 0) return result.status ?? 1;
  }
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    process.exitCode = runWorkspaceTests(process.cwd(), process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
