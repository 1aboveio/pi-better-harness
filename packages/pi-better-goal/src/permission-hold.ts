import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createHash } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { isPermissionBlocker, permissionBlockerKey, type PermissionBlocker } from "./shared-permission-blocker.js";
import { EXTENSION_NAME } from "./types.js";

/**
 * Permission failure reports are diagnostics. This ledger records observed
 * blockers so `/goal` and `get_goal` can show them; it never pauses a goal,
 * limits resume, suppresses continuation/wakes/audits, or grants permission.
 * Tool and sandbox enforcement remain the only authority.
 */
export const MAX_PERMISSION_BLOCKERS = 32;
export const MAX_PERMISSION_RECORDS = 128;

// Normalized source digests of the generation-aware Harness Subagent entries.
// The installed producer test checks this against the actual packed wrapper.
const RETAINED_SUBAGENT_WRAPPERS = new Set([
  "b73e4f9b25170b62cd223020ef338b1e6036c8e0d7eac9f1ca8588e3db9ff1af",
  "ad7822b784b360ce7dd3ccd859415289266b96b6021f2c8b85bc9508210b2f42",
  "23ce692833e895663ed6a959d4e1487c69860b40ae80494dbdfed30b1a9301fe",
  "ea856c55f9b1142bea01e9ad143d305aa4233e2102c56d1b300d6cdff4e1fcc8",
  "2bf229e6f8fcb6a811e4c115969be1ecfa204977e94c5181975f4edbd31dfb7f",
]);

export type PermissionRecord =
  | { version: 1; kind: "permission-hold"; goalId: string; blocker: PermissionBlocker; at: number }
  | { version: 1; kind: "permission-release" | "permission-retry-finished" | "permission-gap"; goalId: string; at: number };

export interface PermissionHold {
  blockers: PermissionBlocker[];
  recordCount: number;
  saturated: boolean;
}

/** Worker/incident references describe evidence, not authority for a different retry scope. */
export function logicalPermissionBlockerKey(blocker: PermissionBlocker): string {
  return permissionBlockerKey({
    version: 1, kind: "permission-blocker", context: blocker.context, resource: blocker.resource,
    basis: blocker.basis, operation: blocker.operation, remoteOutcome: "unknown",
  });
}

/** Replay the goal's compact diagnostic records, independently of progress resets. */
export function currentPermissionHold(ctx: ExtensionContext, goalId: string): PermissionHold {
  const blockers = new Map<string, PermissionBlocker>();
  let recordCount = 0;
  let saturated = false;
  for (const entry of ctx.sessionManager.getBranch()) {
    if (entry.type !== "custom" || entry.customType !== EXTENSION_NAME || !entry.data || typeof entry.data !== "object") continue;
    const data = entry.data as Partial<PermissionRecord>;
    // Only attributable authority records can make this goal's retry scope incomplete.
    if (data.goalId !== goalId || (data.kind !== "permission-hold" && data.kind !== "permission-release" &&
        data.kind !== "permission-retry-finished" && data.kind !== "permission-gap")) continue;
    if (data.version !== 1 || typeof data.at !== "number" || !Number.isFinite(data.at) ||
        (data.kind === "permission-hold" && !isPermissionBlocker(data.blocker))) {
      saturated = true;
      recordCount += 1;
      continue;
    }
    if (data.kind === "permission-hold" && isPermissionBlocker(data.blocker)) {
      const key = logicalPermissionBlockerKey(data.blocker);
      if (blockers.has(key) || blockers.size < MAX_PERMISSION_BLOCKERS) blockers.set(key, compactBlocker(data.blocker));
      else saturated = true;
    } else if (data.kind === "permission-gap") {
      saturated = true;
    }
    // Legacy release records remain countable history but carry no authority.
    recordCount += 1;
    // Reserve room to record an incomplete scope.
    if (recordCount >= MAX_PERMISSION_RECORDS - 2) saturated = true;
  }
  return { blockers: [...blockers.values()], recordCount, saturated };
}

function compactBlocker(blocker: PermissionBlocker): PermissionBlocker {
  return {
    version: 1, kind: "permission-blocker", context: blocker.context,
    resource: blocker.resource, basis: blocker.basis, operation: blocker.operation, remoteOutcome: blocker.remoteOutcome,
    ...(blocker.incidentId ? { incidentId: blocker.incidentId } : {}),
    ...(blocker.runId ? { runId: blocker.runId } : {}),
    ...(blocker.policySnapshotId ? { policySnapshotId: blocker.policySnapshotId } : {}),
  };
}

function packageName(root: string): unknown {
  try {
    return (JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { name?: unknown }).name;
  } catch {
    return undefined;
  }
}

function isSubagentEntry(path: string): boolean {
  const root = dirname(path);
  const name = packageName(root);
  return (name === "pi-better-subagents" || name === "@vanillagreen/pi-better-subagents") &&
    path === realpathSync(join(root, "index.ts"));
}

/** Trust the registered parent producer's canonical entry, never a tool name alone. */
export function isParentBlockerProducer(pi: ExtensionAPI, toolName: string): boolean {
  if (toolName !== "subagent_result" && toolName !== "subagent_output") return false;
  try {
    const source = pi.getAllTools().find((tool) => tool.name === toolName)?.sourceInfo.path;
    if (!source) return false;
    const path = realpathSync(source);
    if (isSubagentEntry(path)) return true;
    const root = dirname(dirname(dirname(path)));
    if (packageName(root) !== "pi-better-harness" || path !== join(root, "extensions/subagents/index.ts")) return false;
    const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
      pi?: { extensions?: unknown }; dependencies?: Record<string, unknown>; bundledDependencies?: unknown;
    };
    if (!Array.isArray(manifest.pi?.extensions) || !manifest.pi.extensions.includes("extensions/subagents/index.ts") ||
        typeof manifest.dependencies?.["pi-better-subagents"] !== "string" ||
        !Array.isArray(manifest.bundledDependencies) || !manifest.bundledDependencies.includes("pi-better-subagents")) return false;
    // The SDK attributes tools to the loaded wrapper. Require a known shipped source.
    const wrapper = readFileSync(path, "utf8").trim();
    const digest = createHash("sha256").update(wrapper.replaceAll("\r\n", "\n")).digest("hex");
    if (wrapper !== 'export { default } from "../../node_modules/pi-better-subagents/index.ts";' &&
        !RETAINED_SUBAGENT_WRAPPERS.has(digest)) return false;
    return isSubagentEntry(realpathSync(join(root, "node_modules/pi-better-subagents/index.ts")));
  } catch {
    return false;
  }
}

/** The parent emits actionable open reports; child errors/prose are not this contract. */
export function reportedPermissionBlockers(pi: ExtensionAPI, toolName: string, details: unknown): PermissionBlocker[] {
  if (!isParentBlockerProducer(pi, toolName) || !details || typeof details !== "object") return [];
  const reports = (details as { permissionBlockers?: unknown }).permissionBlockers;
  if (!Array.isArray(reports) || reports.length > MAX_PERMISSION_BLOCKERS) return [];
  // Reject a malformed batch whole rather than accidentally widening a partial retry scope.
  if (!reports.every((report) => isPermissionBlocker(report) && report.context === "worker")) return [];
  return reports.map(compactBlocker);
}

export function reportedPermissionGap(pi: ExtensionAPI, toolName: string, details: unknown): boolean {
  if (!isParentBlockerProducer(pi, toolName) || !details || typeof details !== "object") return false;
  const omitted = (details as { permissionBlockersOmitted?: unknown }).permissionBlockersOmitted;
  return typeof omitted === "number" && Number.isSafeInteger(omitted) && omitted > 0;
}

export function permissionGapRecord(goalId: string): PermissionRecord {
  return { version: 1, kind: "permission-gap", goalId, at: Math.floor(Date.now() / 1000) };
}

export function permissionHoldRecord(goalId: string, blocker: PermissionBlocker): PermissionRecord {
  return { version: 1, kind: "permission-hold", goalId, blocker: compactBlocker(blocker), at: Math.floor(Date.now() / 1000) };
}
