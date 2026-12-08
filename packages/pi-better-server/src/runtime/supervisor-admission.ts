import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

export type ReviewScenario = "stall-diagnosis" | "scope-review" | "commitment-followup";
type SupervisorSettings = { revision: string; scenarios: readonly unknown[]; sessionIds?: ReadonlySet<string> };
function readSupervisorPolicy(agentDir: string): (SupervisorSettings & { enabled: boolean }) | undefined {
  try {
    const raw = JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf8")).piBetterHarness?.supervisorMode;
    if (typeof raw?.enabled !== "boolean" || !Array.isArray(raw.scenarios)) return;
    const settings = { enabled: raw.enabled, scenarios: raw.scenarios, revision: typeof raw.revision === "string" ? raw.revision : "initial" };
    if (raw.scope === undefined || raw.scope === "all") return settings;
    if (raw.scope === "selected" && Array.isArray(raw.sessionIds)
      && raw.sessionIds.every((id: unknown) => typeof id === "string" && id.length > 0 && id.length <= 256 && id.trim() === id)) {
      return { ...settings, sessionIds: new Set(raw.sessionIds) };
    }
  } catch { /* Unreadable settings cannot authorize an observation or review. */ }
}

export function readSupervisorSettings(agentDir: string): SupervisorSettings | undefined {
  const settings = readSupervisorPolicy(agentDir);
  if (settings?.enabled) return settings;
}

export function stallObservationSettings(agentDir: string, sessionId?: string) {
  const settings = readSupervisorPolicy(agentDir);
  if (!settings?.scenarios.includes("stall-diagnosis")) return;
  const selected = settings.sessionIds;
  if (selected && (sessionId === undefined ? selected.size === 0 : !selected.has(sessionId))) return;
  return settings;
}

export function reviewOwnerRevision(settings: SupervisorSettings | undefined, scenario: string, sessionId: string) {
  if (settings?.scenarios.includes(scenario) && (settings.sessionIds?.has(sessionId) ?? true)) return settings.revision;
}

export function reviewRevision(agentDir: string, scenario: string, sessionId: string) {
  return reviewOwnerRevision(readSupervisorSettings(agentDir), scenario, sessionId);
}

type Owner = { cwd: string; sessionId: string };

/** One model analysis per daemon. Leases are short and disappear on daemon replacement. */
export class SupervisorAdmission {
  private lease?: { token: string; owner: Owner; scenario: ReviewScenario; revision: string; expires: number };
  private readonly settings: () => SupervisorSettings | undefined;
  private readonly now: () => number;
  constructor(settings: () => SupervisorSettings | undefined, now = Date.now) {
    this.settings = settings;
    this.now = now;
  }
  request(owner: Owner, command: Record<string, unknown>) {
    const scenario = command.scenario;
    if (scenario !== "stall-diagnosis" && scenario !== "scope-review" && scenario !== "commitment-followup") throw new Error("Unsupported Supervisor scenario");
    const lease = this.lease;
    const settings = this.settings();
    const revision = reviewOwnerRevision(settings, scenario, owner.sessionId);
    if (lease && (lease.expires <= this.now() || lease.revision !== reviewOwnerRevision(settings, lease.scenario, lease.owner.sessionId))) this.lease = undefined;
    if (!revision) return { status: "disabled" };
    if (command.action === "begin") {
      if (this.lease) return { status: "busy" };
      const token = randomUUID();
      this.lease = { owner, scenario, token, revision, expires: this.now() + 45_000 };
      return { status: "admitted", token };
    }
    if (command.action !== "finish" && command.action !== "release") throw new Error("Unsupported Supervisor action");
    if (!this.lease || this.lease.owner.cwd !== owner.cwd || this.lease.owner.sessionId !== owner.sessionId
      || this.lease.scenario !== scenario || this.lease.token !== command.token)
      return { status: "stale" };
    this.lease = undefined;
    return { status: command.action === "finish" ? "admitted" : "released" };
  }
}
