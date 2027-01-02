import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { validateKvReport } from "./runtime-kv-report.mjs";
import { runtimeBackgroundScales, runtimeKvProviders, runtimePolicyPlan, runtimeTestCases } from "./runtime-test-cases.mjs";

export const reportVersion = 1;

export function readManifest(path) {
  const manifest = JSON.parse(readFileSync(path, "utf8"));
  if (manifest.version !== 1 || typeof manifest.suite !== "string" || !manifest.suite || !Array.isArray(manifest.cases) || !manifest.cases.length) {
    throw new Error("Invalid runtime case manifest");
  }
  const ids = new Set();
  for (const { id, limits, seed, shard } of manifest.cases) {
    if (typeof id !== "string" || !/^[a-z0-9][a-z0-9-]*$/.test(id) || ids.has(id)) throw new Error(`Invalid or duplicate manifest case: ${id}`);
    ids.add(id);
    if (shard !== undefined && (typeof shard !== "string" || !/^[a-z0-9][a-z0-9-]*$/.test(shard))) throw new Error(`Invalid shard for ${id}`);
    if (seed !== undefined && (!Number.isSafeInteger(seed) || seed < 0 || seed > 0xffffffff)) throw new Error(`Invalid replay seed for ${id}`);
    if (!limits || !Object.keys(limits).length || Object.values(limits).some(limit => !Number.isFinite(limit) || limit <= 0)) {
      throw new Error(`Invalid resource limits for ${id}`);
    }
  }
  return manifest;
}

export function runtimeShard(entry) {
  return entry.shard ?? "lifecycle";
}

const publicationCounts = { taskLookups: 1, snapshots: 1, ownerNotifications: 1, unrelatedNotifications: 0, disposedNotifications: 0 };

function requireTrace(entry, phase) {
  const matches = entry.trace.filter(event => event?.phase === phase);
  assert.equal(matches.length, 1, `${entry.id}: expected one ${phase} trace event`);
  return matches[0];
}

function validateBackground(entry, expected) {
  const { id, measurements } = entry;
  assert.deepEqual(measurements.observed, publicationCounts, `${id}: incorrect publication counts`);
  assert.deepEqual(measurements.limits, publicationCounts, `${id}: incorrect publication limits`);
  const { unrelated, history, seed } = requireTrace(entry, "warm");
  assert.deepEqual({ unrelated, history, seed }, { ...runtimeBackgroundScales[id], seed: expected.seed }, `${id}: incorrect publication scale or seed`);
  const terminal = requireTrace(entry, "terminal");
  assert.equal(terminal.id, "bgs_00000000000000000001", `${id}: wrong terminal task`);
  assert.equal(terminal.recipient, "owner", `${id}: wrong terminal recipient`);
  const publication = requireTrace(entry, "publication");
  assert.deepEqual(publication.observed, publicationCounts, `${id}: incorrect publication trace counts`);
  assert.deepEqual(publication.limits, publicationCounts, `${id}: incorrect publication trace limits`);
  assert.equal(requireTrace(entry, "idle").idleLookups, 0, `${id}: idle lookup budget exceeded`);
  const { frames, exactLookups } = requireTrace(entry, "converged");
  assert.deepEqual({ frames, exactLookups }, { frames: 1, exactLookups: 0 }, `${id}: terminal replay did not converge`);
}

function validatePolicy(entry) {
  const { passes, grants, expectedRevocationOnTighten, expectedReplayPublications } = runtimePolicyPlan;
  assert.equal(entry.measurements.passed, passes, "policy-grants: incomplete passing tests");
  assert.deepEqual(entry.measurements.grants, grants, "policy-grants: incorrect grant scales");
  const { phase, ...trace } = requireTrace(entry, "policy-replay-restrict-restore");
  assert.deepEqual(trace, { grants, expectedRevocationOnTighten, expectedReplayPublications }, "policy-grants: incorrect replay trace");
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
    if (entry.status !== "passed" || entry.seed !== expected.seed || !Array.isArray(entry.trace) || !entry.trace.length || !entry.measurements ||
        typeof entry.measurements !== "object" || Array.isArray(entry.measurements) || !Object.keys(entry.measurements).length ||
        entry.failure || entry.cleanupErrors?.length) {
      throw new Error(`Incomplete or unsuccessful runtime case: ${entry.id}`);
    }
    for (const [metric, limit] of Object.entries(expected.limits)) {
      const observed = entry.resources?.[metric];
      if (!Number.isFinite(observed) || observed < 0 || observed > limit || entry.limits?.[metric] !== limit) {
        throw new Error(`${entry.id}: invalid resource measurement for ${metric} (${observed}, limit ${limit})`);
      }
    }
    if (Object.hasOwn(runtimeBackgroundScales, entry.id)) validateBackground(entry, expected);
    else if (entry.id === "policy-grants") validatePolicy(entry);
    else if (Object.hasOwn(runtimeTestCases, entry.id)) {
      const names = runtimeTestCases[entry.id][1];
      const passed = entry.measurements.passed;
      if (!Array.isArray(passed) || passed.length !== names.length || !names.every(name => passed.includes(name))) {
        throw new Error(`${entry.id}: missing, duplicated or skipped test evidence`);
      }
    } else if (manifest.suite === "runtime-pr-v1") throw new Error(`${entry.id}: no PR measurement contract`);
    if (Object.hasOwn(runtimeKvProviders, entry.id)) {
      validateKvReport(entry.measurements.kv, runtimeKvProviders[entry.id], candidate, report.platform, report.arch);
    }
  }
  if (outstanding.size) throw new Error(`Missing measured cases: ${[...outstanding.keys()].join(", ")}`);
}

export function validateRuntimeShards(directory, manifest, candidate) {
  const shards = new Set(manifest.cases.map(runtimeShard));
  for (const shard of shards) {
    const cases = manifest.cases.filter(entry => runtimeShard(entry) === shard);
    const report = JSON.parse(readFileSync(join(directory, `runtime-lifecycle-${shard}`, "report.json"), "utf8"));
    if (report.platform !== "linux" || report.arch !== "x64" || report.node !== "v24.14.1") {
      throw new Error(`${shard}: expected Ubuntu x64 evidence with Node 24.14.1`);
    }
    validateRuntimeReport(report, { ...manifest, cases }, candidate);
  }
}

export function requireRuntimeJob({ selector, selection, result }, verify) {
  if (selector !== "success") throw new Error(`Runtime lifecycle selector: ${selector || "missing"}`);
  if (selection === "docs-only" && result === "skipped") return;
  if (selection === "run" && result === "success") return verify();
  throw new Error(`Runtime lifecycle gate: selection=${selection || "missing"}, job=${result || "missing"}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [command, path, manifestPath, candidate] = process.argv.slice(2);
  if (command === "validate") validateRuntimeReport(JSON.parse(readFileSync(path, "utf8")), readManifest(manifestPath), candidate);
  else if (command === "require-job") requireRuntimeJob({ selector: process.env.CHANGES_RESULT,
    selection: process.env.RUNTIME_SELECTION, result: process.env.RUNTIME_RESULT },
  () => validateRuntimeShards(path, readManifest(manifestPath), candidate));
  else throw new Error(`Unknown report command: ${command}`);
}
