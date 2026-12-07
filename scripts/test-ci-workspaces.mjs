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

// Keep the longer workspaces away from the slow Subagents partition on shard 2.
const fiveWayAssignments = new Map([
  ["packages/pi-better-background-tasks", 3],
  ["packages/pi-better-sandbox", 5],
  ["packages/sandbox-diagnostics", 5],
]);

export function runWorkspaceTests(root, args = []) {
  const shard = parseShard(args);
  for (const [position, workspace] of selectWorkspaces(root).entries()) {
    const splitSuite = shard && workspace === "packages/pi-better-subagents";
    if (shard && !splitSuite) {
      const assigned = shard.total === 5 ? fiveWayAssignments.get(workspace) : undefined;
      const index = assigned ?? position % shard.total + 1;
      if (index !== shard.index) continue;
    }
    const args = ["run", splitSuite ? "test:shard" : "test", "--workspace", workspace];
    if (splitSuite) args.push("--", `--test-shard=${shard.index}/${shard.total}`, "tests/*.test.mjs");
    const result = spawnSync("npm", args, { cwd: root, stdio: "inherit" });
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
