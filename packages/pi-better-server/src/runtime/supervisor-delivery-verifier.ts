import { execFile } from "node:child_process";
import { constants, mkdtempSync } from "node:fs";
import { open, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { parseSessionEntries, type SessionEntry, type SessionManager } from "@earendil-works/pi-coding-agent";
import type { SupervisorReviewRecord } from "../../../operation-coordinator/src/supervisor-reviews.ts";
import type { ForegroundSandboxPlan, ForegroundSandboxPolicy } from "../../../pi-better-background-tasks/src/sandbox.ts";
import type { CommandSpec } from "../../../pi-better-background-tasks/src/types.ts";
import { effectiveBackgroundPolicy } from "./background-policy.ts";
import { currentDeliveryDriftRevision, deliveryDriftBackgroundPolicy, deliveryDriftScenario, deliveryProgressCandidate,
  deliveryProgressForOperator, recordOperatorDeliveryProgress, type NativeProgressContext, type TrustedDeliveryCandidateCheck } from "./delivery-drift-intake.ts";
import { deliveryWatchMaxAgeMs, deliveryWatchTarget, exactHead, type DeliveryWatchTarget } from "./delivery-watch-terminal.ts";
import { reviewRevision } from "./supervisor-admission.ts";
// @ts-expect-error Fixed generated Background launch capability.
import { assertBackgroundExecutionAllowed, confineCommandSpec, planFor } from "./domain/background-service/sandbox.domain.mjs";
// @ts-expect-error Fixed generated direct command adapter.
import { commandExecution } from "./domain/background-service/process.domain.mjs";
// @ts-expect-error Fixed generated permission readers.
import { readPermissionSettings } from "./domain/sandbox-policy/permission-settings.domain.mjs";
// @ts-expect-error Fixed generated active-branch permission reader.
import { readSessionPermissions } from "./domain/sandbox-policy/session-permissions.domain.mjs";
// @ts-expect-error Fixed generated watcher discovery.
import { resolveDeliveryWatcher } from "./domain/background-service/delivery-observer.domain.mjs";
// @ts-expect-error Fixed generated Outcome reader.
import { supervisorOutcome } from "./domain/background-service/ci-observation.domain.mjs";

const run = promisify(execFile);
const sessionReadLimit = 16 * 1024 * 1024;
type LiveManager = Pick<SessionManager, "getSessionId" | "getCwd" | "getBranch">;
type Candidate = Pick<TrustedDeliveryCandidateCheck, "head" | "state" | "observedAtMs" | "latestAdmissionId" | "latestBatchHead">;
type RefreshAuthority = { plan: ForegroundSandboxPlan; timeoutMs: number };

function refreshAuthority(root: string, review: SupervisorReviewRecord, settings: string, branch: SessionEntry[]): RefreshAuthority | undefined {
  const captured = deliveryDriftBackgroundPolicy(root, review, settings);
  return candidateAuthority(root, review.owner.workspace, captured, branch);
}

function candidateAuthority(root: string, workspace: string, captured: ForegroundSandboxPolicy | null | undefined,
  branch: SessionEntry[]): RefreshAuthority | undefined {
  if (captured === undefined) return;
  // A captured policy must still be enforceable, even when today's profiles are off.
  const original: ForegroundSandboxPlan = planFor(captured ?? undefined);
  if (original.confined && (original.writableRoot !== workspace || !original.permissions)) return;
  const current = readPermissionSettings({ agentDir: () => root }).background;
  const foreground = readSessionPermissions({ sessionManager: { getBranch: () => branch } })?.background;
  let effective: ForegroundSandboxPolicy | undefined = effectiveBackgroundPolicy(captured, current, workspace);
  if (foreground) effective = effectiveBackgroundPolicy(effective, foreground, workspace);
  const plan: ForegroundSandboxPlan = planFor(effective);
  if (plan.confined && (plan.permissions?.network !== true ||
    (plan.permissions.storedCredentials !== "read" && plan.permissions.storedCredentials !== "read-write"))) return;
  const cap = plan.confined ? plan.permissions?.commandTimeoutSeconds : undefined;
  return { plan, timeoutMs: cap ? Math.max(1, Math.floor(Math.min(12, cap) * 1000)) : 12_000 };
}

/** A one-shot read of the fixed installed watcher, with no provider queries on background polling or list requests. */
async function readSupervisorCandidate(root: string, target: DeliveryWatchTarget, cwd: string,
  { plan, timeoutMs }: RefreshAuthority): Promise<Candidate | undefined> {
  let directory: string | undefined;
  try {
    const script = join(dirname(resolveDeliveryWatcher(root)), "observe-supervisor-delivery.mjs");
    const spec = { argv: [process.execPath, script, "--repo", target.repository, "--pr", String(target.pullRequest), "--json"], shell: false, cwd };
    assertBackgroundExecutionAllowed(spec, plan, { cwd });
    let command: CommandSpec = spec;
    if (plan.confined) {
      directory = mkdtempSync(join(tmpdir(), "pi-delivery-review-"));
      command = confineCommandSpec(spec, { ...plan, denyWrite: [...plan.denyWrite, root, dirname(script), directory] }, join(directory, "policy.sb"));
    }
    const { execPath, execArgs } = commandExecution(command);
    const { stdout } = await run(execPath, execArgs, {
      cwd, timeout: timeoutMs, maxBuffer: 16 * 1024, windowsHide: true,
      env: { ...(command.env ?? process.env), GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1" },
    });
    const observation = JSON.parse(stdout) as Partial<Candidate> | null;
    if (!observation || !exactHead(observation.head) || !Number.isSafeInteger(observation.observedAtMs) ||
      (observation.state !== "open-unqueued" && observation.state !== "queued" && observation.state !== "closed")) return;
    if (observation.latestAdmissionId !== undefined && !/^[\w:-]{1,160}$/.test(observation.latestAdmissionId)) return;
    if (observation.latestBatchHead !== undefined && !exactHead(observation.latestBatchHead)) return;
    return {
      head: observation.head, state: observation.state, observedAtMs: observation.observedAtMs!,
      latestAdmissionId: observation.latestAdmissionId, latestBatchHead: observation.latestBatchHead,
    };
  } catch { return; }
  finally { if (directory) await rm(directory, { recursive: true, force: true }); }
}

/** Read the active persisted path without opening a writable SDK SessionManager. */
export async function readOwnerBranch(path: string, owner: Pick<SupervisorReviewRecord["owner"], "workspace" | "sessionId">): Promise<SessionEntry[] | undefined> {
  try {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size <= 0 || stat.size > sessionReadLimit) return;
      if (process.platform !== "win32" && (stat.uid !== process.getuid?.() || (stat.mode & 0o022))) return;
      const { buffer, bytesRead } = await file.read({ buffer: Buffer.alloc(stat.size), position: 0 });
      const after = await file.stat();
      if (bytesRead !== stat.size || after.size !== stat.size || after.mtimeMs !== stat.mtimeMs || buffer.at(-1) !== 10) return;
      const [header, ...entries] = parseSessionEntries(buffer.toString("utf8"));
      if (header?.type !== "session" || header.id !== owner.sessionId || await realpath(header.cwd) !== owner.workspace) return;
      const byId = new Map<string, SessionEntry>();
      for (const entry of entries) {
        if (entry.type === "session" || byId.has(entry.id)) return;
        byId.set(entry.id, entry);
      }
      const newest = entries.at(-1);
      if (!newest || newest.type === "session") return;
      const branch: SessionEntry[] = [];
      let leaf: string | null = newest.id;
      while (leaf !== null && branch.length < byId.size) {
        const entry = byId.get(leaf);
        if (!entry) return;
        branch.push(entry);
        leaf = entry.parentId;
      }
      if (leaf === null) return branch.reverse();
    } finally { await file.close(); }
  } catch { return; }
}

export function createDeliveryProgressControl(root: string, sources: {
  branch(owner: { workspace: string; sessionId: string }, path: string): Promise<SessionEntry[] | undefined>;
  allowed(sessionId: string): boolean;
  current?(owner: { workspace: string; sessionId: string }, branch: string, outcome: string): Promise<boolean | undefined> | undefined;
  candidate?: typeof readSupervisorCandidate;
}) {
  async function load(owner: { workspace: string; sessionId: string }) {
    if (!sources.allowed(owner.sessionId) || !reviewRevision(root, deliveryDriftScenario, owner.sessionId)) return;
    const candidate = deliveryProgressCandidate(root, owner);
    if (!candidate) return;
    const branch = await sources.branch(owner, candidate.sessionFile);
    const outcome = branch && supervisorOutcome(branch) as NativeProgressContext["outcome"] | undefined;
    if (!branch || !outcome || !sources.allowed(owner.sessionId)) return;
    const context = { ...owner, sessionFile: candidate.sessionFile, outcome, branchIds: branch.map(entry => entry.id),
      outcomeTimestamp: branch.find(entry => entry.id === outcome.id)?.timestamp };
    const binding = deliveryProgressForOperator(root, context, candidate.target, candidate.head);
    if (binding) return { ...candidate, context, binding, branch };
  }

  return {
    async open(owner: { workspace: string; sessionId: string }) {
      const row = await load(owner);
      if (!row) return null;
      const { target, head, binding } = row;
      return { ...owner, target, head, scope: binding.scope, criterion: binding.criterion, verified: binding.verified };
    },
    async record(owner: { workspace: string; sessionId: string }, command: Record<string, unknown>) {
      const stale = () => new Error("The bound PR head or active Outcome changed, or its current evidence is unavailable. Refresh Events.");
      const before = await load(owner);
      if (!before || before.head !== command.head || before.binding.scope !== command.binding) throw stale();
      if (typeof command.evidenceUrl !== "string") throw new Error("Enter an HTTPS evidence link.");
      const authority = candidateAuthority(root, owner.workspace, before.binding.policy, before.branch);
      if (!authority) throw stale();
      const observed = await (sources.candidate ?? readSupervisorCandidate)(root, before.target, owner.workspace, authority);
      const now = Date.now();
      if (!observed || observed.head !== before.head || observed.observedAtMs > now || now - observed.observedAtMs > deliveryWatchMaxAgeMs) throw stale();
      const verified = sources.current?.(owner, before.binding.branch, before.context.outcome.id);
      if (verified && !await verified) throw stale();
      const after = await load(owner);
      if (!after || after.head !== before.head || after.binding.scope !== before.binding.scope ||
          JSON.stringify(candidateAuthority(root, owner.workspace, after.binding.policy, after.branch)) !== JSON.stringify(authority)) throw stale();
      const result = recordOperatorDeliveryProgress(root, after.context, after.target, after.head, after.binding.scope, command.evidenceUrl);
      if (!result) throw new Error("Enter an HTTPS evidence link.");
      return { status: result };
    },
  };
}

export function createDeliveryReviewVerifier(root: string, sources: {
  sessionFile(review: SupervisorReviewRecord): string | undefined;
  liveSession(review: SupervisorReviewRecord): LiveManager | undefined;
  candidate?: typeof readSupervisorCandidate;
  allowed(review: SupervisorReviewRecord): boolean;
}) {
  async function ownerBranch(review: SupervisorReviewRecord): Promise<SessionEntry[] | undefined> {
    const live = sources.liveSession(review);
    if (live) {
      if (live.getSessionId() !== review.owner.sessionId || await realpath(live.getCwd()) !== review.owner.workspace) return;
      return live.getBranch();
    }
    const path = sources.sessionFile(review);
    if (path) return readOwnerBranch(path, review.owner);
  }

  return async function current(review: SupervisorReviewRecord) {
    if (review.scenario !== deliveryDriftScenario || !sources.allowed(review)) return;
    const setting = reviewRevision(root, deliveryDriftScenario, review.owner.sessionId);
    const [repo, number] = review.subject.split("#");
    const target = deliveryWatchTarget(repo, Number(number));
    if (!setting || !target || `${target.repository}#${target.pullRequest}` !== review.subject) return;
    try {
      const before = await ownerBranch(review);
      if (!before || !sources.allowed(review) || reviewRevision(root, deliveryDriftScenario, review.owner.sessionId) !== setting) return;
      const staleScope = (branch: SessionEntry[]) => {
        const outcome = supervisorOutcome(branch) as {id: string} | undefined;
        if (outcome?.id !== review.outcomeRevision || !branch.some(entry => entry.id === review.owner.branchId)) {
          return { outcomeRevision: outcome?.id ?? "inactive-outcome", evidenceRevision: "delivery-drift-v1:superseded" };
        }
      };
      const staleBeforeRefresh = staleScope(before);
      if (staleBeforeRefresh) return staleBeforeRefresh;
      const authority = refreshAuthority(root, review, setting, before);
      if (!authority) return;
      const candidate = await (sources.candidate ?? readSupervisorCandidate)(root, target, review.owner.workspace, authority);
      if (!candidate || Date.now() - candidate.observedAtMs > deliveryWatchMaxAgeMs) return;
      const branch = await ownerBranch(review);
      if (!branch || !sources.allowed(review) || reviewRevision(root, deliveryDriftScenario, review.owner.sessionId) !== setting) return;
      const staleAfterRefresh = staleScope(branch);
      if (staleAfterRefresh) return staleAfterRefresh;
      const currentAuthority = refreshAuthority(root, review, setting, branch);
      if (!currentAuthority || JSON.stringify(currentAuthority) !== JSON.stringify(authority)) return;
      return currentDeliveryDriftRevision(root, review, {
        ...candidate, target, owner: review.owner, outcomeRevision: review.outcomeRevision,
      });
    } catch {
      // Unreadable policy, a denied sandbox launch, or an unavailable recipient cannot authorize delivery.
      return;
    }
  };
}
