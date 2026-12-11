import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { handoffScenario, isEventScenario, outcomeRecoveryScenario } from "./supervisor-scenarios.ts";
import { isSupervisorScopeRevision } from "./supervisor-scope.ts";

export type ReviewScenario = "stall-diagnosis" | "scope-review" | "commitment-followup" | typeof handoffScenario | typeof outcomeRecoveryScenario;
type SupervisorSettings = { revision: string; scenarios: readonly unknown[]; sessionIds?: ReadonlySet<string> };
export function readSupervisorSettings(agentDir: string): SupervisorSettings | undefined {
  try {
    const raw = JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf8")).piBetterHarness?.supervisorMode;
    if (raw?.enabled !== true || !Array.isArray(raw.scenarios)) return;
    const settings = { scenarios: raw.scenarios, revision: typeof raw.revision === "string" ? raw.revision : "initial" };
    if (raw.scope === undefined || raw.scope === "all") return settings;
    if (raw.scope === "selected" && Array.isArray(raw.sessionIds)
      && raw.sessionIds.every((id: unknown) => typeof id === "string" && id.length > 0 && id.length <= 256 && id.trim() === id)) {
      return { ...settings, sessionIds: new Set(raw.sessionIds) };
    }
  } catch { /* Unreadable settings cannot authorize a review. */ }
}

function ownerRevision(settings: SupervisorSettings | undefined, scenario: string, sessionId: string) {
  if (settings?.scenarios.includes(scenario) && (settings.sessionIds?.has(sessionId) ?? true)) return settings.revision;
}

export function reviewRevision(agentDir: string, scenario: string, sessionId: string) {
  return ownerRevision(readSupervisorSettings(agentDir), scenario, sessionId);
}

type Owner = { cwd: string; sessionId: string };

/** One model analysis per daemon. Leases are short and disappear on daemon replacement. */
export class SupervisorAdmission {
  private lease?: { token: string; owner: Owner; scenario: ReviewScenario; revision: string; scopeRevision?: string; expires: number };
  private readonly settings: () => SupervisorSettings | undefined;
  private readonly now: () => number;
  constructor(settings: () => SupervisorSettings | undefined, now = Date.now) {
    this.settings = settings;
    this.now = now;
  }
  request(owner: Owner, command: Record<string, unknown>) {
    const scenario = command.scenario;
    const scopeRevision = command.scopeRevision;
    if (scopeRevision !== undefined && !isSupervisorScopeRevision(scopeRevision)) throw new Error("Invalid Supervisor scope revision");
    if (typeof scenario !== "string" || !isEventScenario(scenario)) throw new Error("Unsupported Supervisor scenario");
    const lease = this.lease;
    const settings = this.settings();
    const revision = ownerRevision(settings, scenario, owner.sessionId);
    if (lease && (lease.expires <= this.now() || lease.revision !== ownerRevision(settings, lease.scenario, lease.owner.sessionId))) this.lease = undefined;
    if (!revision) return { status: "disabled" };
    if (command.action === "begin") {
      if (this.lease) return { status: "busy" };
      const token = randomUUID();
      this.lease = { owner, scenario: scenario as ReviewScenario, token, revision, scopeRevision, expires: this.now() + 45_000 };
      return { status: "admitted", token };
    }
    if (command.action !== "finish" && command.action !== "release") throw new Error("Unsupported Supervisor action");
    if (!this.lease || this.lease.owner.cwd !== owner.cwd || this.lease.owner.sessionId !== owner.sessionId
      || this.lease.scenario !== scenario || this.lease.token !== command.token || this.lease.scopeRevision !== scopeRevision)
      return { status: "stale" };
    this.lease = undefined;
    return { status: command.action === "finish" ? "admitted" : "released" };
  }
}
