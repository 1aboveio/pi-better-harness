import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const reportVersion = 1;

export function readManifest(path) {
  const manifest = JSON.parse(readFileSync(path, "utf8"));
  if (manifest.version !== 1 || typeof manifest.suite !== "string" || !manifest.suite || !Array.isArray(manifest.cases) || !manifest.cases.length) {
    throw new Error("Invalid runtime case manifest");
  }
  const ids = new Set();
  for (const { id, limits, seed } of manifest.cases) {
    if (typeof id !== "string" || !/^[a-z0-9][a-z0-9-]*$/.test(id) || ids.has(id)) throw new Error(`Invalid or duplicate manifest case: ${id}`);
    ids.add(id);
    if (seed !== undefined && (!Number.isSafeInteger(seed) || seed < 0 || seed > 0xffffffff)) throw new Error(`Invalid replay seed for ${id}`);
    if (!limits || !Object.keys(limits).length || Object.values(limits).some(limit => !Number.isFinite(limit) || limit <= 0)) {
      throw new Error(`Invalid resource limits for ${id}`);
    }
  }
  return manifest;
}

export function validateRuntimeReport(report, manifest, candidate) {
  if (!/^[a-f0-9]{40}$/.test(candidate) || report?.version !== reportVersion || report.suite !== manifest.suite ||
      report.manifestVersion !== manifest.version || report.candidate !== candidate || report.failure || !Array.isArray(report.cases)) {
    throw new Error("Runtime report identity or version mismatch");
  }
  if (manifest.coveredEntries) {
    const covered = Object.values(manifest.coveredEntries).flat().length;
    const exempt = manifest.exemptions.reduce((count, item) => count + item.entries.length, 0);
    if (report.inventory?.discovered !== covered + exempt || report.inventory?.covered !== covered) throw new Error("Missing runtime inventory result");
  }
  const outstanding = new Map(manifest.cases.map(entry => [entry.id, entry]));
  for (const entry of report.cases) {
    const expected = outstanding.get(entry?.id);
    if (!expected) throw new Error(`Unexpected or duplicate measured case: ${entry?.id}`);
    outstanding.delete(entry.id);
    if (entry.status !== "passed" || entry.seed !== expected.seed || !entry.trace?.length || !entry.measurements ||
        typeof entry.measurements !== "object" || !Object.keys(entry.measurements).length || entry.failure || entry.cleanupErrors?.length) {
      throw new Error(`Incomplete or unsuccessful runtime case: ${entry.id}`);
    }
    for (const [metric, limit] of Object.entries(expected.limits)) {
      const observed = entry.resources?.[metric];
      if (!Number.isFinite(observed) || observed < 0 || observed > limit || entry.limits?.[metric] !== limit) {
        throw new Error(`${entry.id}: invalid resource measurement for ${metric} (${observed}, limit ${limit})`);
      }
    }
  }
  if (outstanding.size) throw new Error(`Missing measured cases: ${[...outstanding.keys()].join(", ")}`);
}

export function requireRuntimeJob({ selector, selection, result, verified }) {
  if (selector !== "success") throw new Error(`Runtime lifecycle selector: ${selector || "missing"}`);
  if (selection === "docs-only" && result === "skipped" && !verified) return;
  if (selection === "run" && result === "success" && verified === "true") return;
  throw new Error(`Runtime lifecycle gate: selection=${selection || "missing"}, job=${result || "missing"}, validated-report=${verified || "missing"}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [command, path, manifestPath, candidate] = process.argv.slice(2);
  if (command === "validate") validateRuntimeReport(JSON.parse(readFileSync(path, "utf8")), readManifest(manifestPath), candidate);
  else if (command === "require-job") requireRuntimeJob({ selector: process.env.CHANGES_RESULT,
    selection: process.env.RUNTIME_SELECTION, result: process.env.RUNTIME_RESULT, verified: process.env.RUNTIME_VERIFIED });
  else throw new Error(`Unknown report command: ${command}`);
}
