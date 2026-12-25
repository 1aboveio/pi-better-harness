import { lstatSync, opendirSync, readFileSync, realpathSync, rmdirSync, unlinkSync, type Stats } from "node:fs";
import { basename, dirname, join, sep } from "node:path";
import type { Store } from "../../../operation-coordinator/src/store.ts";
import type { OperationRecord } from "../../../operation-coordinator/src/types.ts";
import { isPrivateRuntimePath } from "./windows-native.ts";
// @ts-expect-error Generated canonical coordinator.
import { BACKGROUND_RETENTION_BATCH } from "./domain/coordinator/src/background-retention.mjs";
// @ts-expect-error Generated canonical supervisor paths and record readers.
import { supervisorPaths, readLaunchRecord, readTerminalRecord, readClaimRecord, readCommandRecord } from "./domain/background/supervisor/store.mjs";
// @ts-expect-error Generated canonical process identity verifier.
import { processGroupAlive, verifyProcessIdentity, verifyRunnerIdentity } from "./domain/background/supervisor/identity.mjs";
// @ts-expect-error Generated canonical passive supervisor snapshot.
import { snapshot } from "./domain/background/snapshot.mjs";
// @ts-expect-error Generated canonical terminal publication rule.
import { supervisorTerminalPublication } from "./domain/background/terminal-publication.mjs";

function owned(path: string, directory: boolean) {
  const stat = lstatSync(path);
  if (stat.isSymbolicLink() || realpathSync.native(path) !== path || (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1)
      || (process.platform === "win32" ? !isPrivateRuntimePath(path, stat) : stat.uid !== process.getuid?.() || (stat.mode & 0o022))) {
    throw new Error("unowned-artifact");
  }
  return stat;
}

function stamp(stat: Stats) {
  return [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(":");
}

function absent(record: { pid?: number; pidStartTime?: string; linuxStartToken?: string } | undefined) {
  if (!record?.pid || !Number.isSafeInteger(record.pid) || record.pid <= 0) return false;
  try { process.kill(record.pid, 0); }
  catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; }
  return (record.linuxStartToken ? verifyRunnerIdentity(record) : verifyProcessIdentity(record.pid, record.pidStartTime)) === "mismatched";
}

function inspectArtifacts(defaultDirectory: string, op: OperationRecord, grant: ReturnType<Store["resultSupervision"]>) {
  // Normalize the OS temp root (e.g. /var -> /private/var on macOS), then
  // reject aliases and foreign writers in every component we might remove.
  const registry = join(realpathSync.native(dirname(dirname(defaultDirectory))), basename(dirname(defaultDirectory)));
  const directory = join(registry, basename(defaultDirectory));
  if (grant && (grant.operationId !== op.operationId || grant.launchToken !== op.launchToken
      || ![directory, defaultDirectory].includes(grant.directory))) throw new Error("foreign-supervisor");
  const paths = supervisorPaths(directory, op.taskId) as Record<string, string> & { dir: string };
  const sidecar = join(directory, "observed", op.taskId + ".json");
  const identity = [registry, directory, dirname(paths.dir), paths.dir, dirname(sidecar)].map(path => {
    const { dev, ino } = owned(path, true);
    return [dev, ino];
  });
  const sidecarStat = owned(sidecar, false);
  if (sidecarStat.size > 128 * 1024) throw new Error("invalid-sidecar");
  const context = JSON.parse(readFileSync(sidecar, "utf8"));
  if (!context || !["process", "watch"].includes(context.kind) || context.workerAttemptId !== undefined
      || context.parentOrigin?.sessionId !== op.owner.sessionId || context.parentOrigin?.cwd !== op.owner.workspace
      || (context.branchId ?? null) !== (op.owner.branchId ?? null)) throw new Error("unverified-owner");
  if ([context.callbackClaimToken, context.callbackClaimedBy, context.callbackClaimedAt, context.callbackPendingAt].some(marker => marker !== undefined)
      || context.callback !== false && (context.callback !== true || typeof context.callbackDeliveredAt !== "number"
      || !Number.isFinite(context.callbackDeliveredAt) || context.callbackDeliveredAt < 0)) throw new Error("unsettled-sidecar-callback");
  if (context.outboxDelivered !== undefined) throw new Error("sidecar-delivery-receipt");

  const allowed = new Set([...Object.values(paths).map(path => basename(path)), "progress.json", "state.db-wal", "state.db-shm", "state.db-journal"]);
  const files = new Map<string, Stats>();
  const dir = opendirSync(paths.dir);
  try {
    for (let entry = dir.readSync(); entry; entry = dir.readSync()) {
      if (!allowed.has(entry.name)) throw new Error("unknown-artifact");
      const path = join(paths.dir, entry.name);
      files.set(path, owned(path, false));
    }
  } finally { dir.closeSync(); }
  const result = readTerminalRecord(directory, op.taskId).value;
  const launch = readLaunchRecord(directory, op.taskId).value;
  const claim = readClaimRecord(directory, op.taskId).value;
  const command = readCommandRecord(directory, op.taskId).value;
  if (!result || !launch || result.token !== op.launchToken || launch.token !== op.launchToken || launch.operationId !== op.operationId
      || result.attestedBy !== "runner" || result.kind !== launch.kind || result.groupCleanup === "unproven"
      || files.has(paths.lost!) || !claim || claim.token !== op.launchToken || !absent(claim)
      || (result.command?.pid && !command)
      || (files.has(paths.command!) && (!command || command.token !== op.launchToken || !absent(command)
        || processGroupAlive(command.pgid)))) {
    throw new Error("unverified-terminal-artifacts");
  }
  const publication = supervisorTerminalPublication(op, snapshot(directory, op.taskId));
  if (publication.eventId !== op.terminalEventId || publication.outcome !== op.terminalOutcome) throw new Error("terminal-publication-mismatch");

  files.set(sidecar, sidecarStat);
  const entries = [...files].sort(([left], [right]) => left.localeCompare(right));
  const removalTargets = entries.map(([path]) => ({ path, remove: unlinkSync }));
  removalTargets.push({ path: paths.dir, remove: rmdirSync });
  return { taskDirectory: paths.dir, sidecar, removalTargets,
    references: removalTargets.flatMap(({ path }) => [path, defaultDirectory + path.slice(directory.length)]),
    identity: JSON.stringify([identity, entries.map(([path, stat]) => [path, stamp(stat)])]) };
}

function errorText(error: unknown) { return error instanceof Error ? error.message : String(error); }

/** The shared Server's explicit maintenance lane. No inventory is read until requested. */
export function backgroundRetention(store: Store, directory: string, command: Record<string, unknown>) {
  const cutoff = command.cutoff;
  if (typeof cutoff !== "number" || !Number.isSafeInteger(cutoff) || cutoff < 0 || cutoff > Date.now()) throw new Error("Expected a past cutoff in epoch milliseconds");
  if (command.action === "opt-in") {
    if (Object.keys(command).some(key => !["id", "type", "action", "cutoff"].includes(key))) throw new Error("Unsupported history opt-in field");
    return store.enableBackgroundRetention();
  }
  type Inspect = Parameters<Store["previewBackgroundHistory"]>[3];
  const inspect = <T>(accept: (artifacts: ReturnType<typeof inspectArtifacts>) => T) => (...[op, grant, isPinned]: Parameters<Inspect>) => {
    let artifacts;
    try { artifacts = inspectArtifacts(directory, op, grant); }
    catch (error) { return [errorText(error)]; }
    if (isPinned(artifacts.references)) return ["evidence-pin-path"];
    return accept(artifacts);
  };
  if (command.action === "preview") {
    if (Object.keys(command).some(key => !["id", "type", "action", "cutoff", "limit", "after"].includes(key))) throw new Error("Unsupported history preview field");
    if (command.after !== undefined && typeof command.after !== "string") throw new Error("Expected an operation cursor");
    const limit = command.limit === undefined ? BACKGROUND_RETENTION_BATCH : command.limit;
    if (typeof limit !== "number") throw new Error("Expected a history preview limit");
    return store.previewBackgroundHistory(cutoff, limit, command.after, inspect(() => []));
  }
  if (command.action !== "apply" || Object.keys(command).some(key => !["id", "type", "action", "cutoff", "operationIds"].includes(key))) {
    throw new Error("Expected history preview or apply");
  }
  const ids = command.operationIds;
  if (!Array.isArray(ids) || ids.length < 1 || ids.length > BACKGROUND_RETENTION_BATCH
      || ids.some(id => typeof id !== "string" || !id.trim() || id.length > 200) || new Set(ids).size !== ids.length) {
    throw new Error(`Expected 1–${BACKGROUND_RETENTION_BATCH} distinct operation IDs`);
  }
  const removed: string[] = [];
  const held: Array<{ operationId: string; reasons: string[]; fenced: boolean }> = [];
  for (const operationId of ids as string[]) {
    let identity: string | undefined;
    let fenced = false;
    try {
      const reservation = store.reserveBackgroundHistory(operationId, cutoff, inspect(artifacts => {
        identity = artifacts.identity;
        return { taskDirectory: artifacts.taskDirectory, sidecar: artifacts.sidecar };
      }));
      fenced = !!reservation.token;
      const reasons = reservation.token ? store.removeBackgroundHistory(operationId, cutoff, reservation.token, inspect(artifacts => {
        if (artifacts.identity !== identity) return ["artifact-changed"];
        for (const { path, remove } of artifacts.removalTargets) remove(path);
        return [];
      })) : reservation.reasons;
      if (reasons.length) held.push({ operationId, reasons, fenced });
      else removed.push(operationId);
    } catch (error) { held.push({ operationId, reasons: [errorText(error)], fenced }); }
  }
  return { cutoff, removed, held };
}
