import { randomUUID } from "node:crypto";
import { mkdirSync, realpathSync, statSync } from "node:fs";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { harnessSettingsPath, readHarnessSettings, updateHarnessSetting } from "../shared-harness-settings.ts";

export const autoModeValues = ["off", "auto"] as const;
export type AutoMode = typeof autoModeValues[number];
export type AutoModeScope = "session" | "workspace" | "all";
type Selection = AutoMode | "inherit";
type SettingsRecord = Record<string, unknown>;

export interface EffectiveAutoMode {
  mode: AutoMode;
  scope: AutoModeScope | "default";
  revision: string;
  preferences: string;
  preferencesRevision: string;
}

export const AUTO_MODE_REFRESHED = "harness-user-proxy:effective-default-refreshed";
export interface AutoModeRefresh {
  sessionId: string;
  mode: AutoMode;
  available: boolean;
  previousMode?: AutoMode;
}

const key = "autoMode";
const scopes = ["session", "workspace", "all"] as const;
const unavailable: EffectiveAutoMode = { mode: "off", scope: "default", revision: "unavailable", preferences: "", preferencesRevision: "" };

function record(raw: unknown): SettingsRecord {
  if (raw === undefined) return {};
  if (raw && typeof raw === "object" && !Array.isArray(raw)) return raw as SettingsRecord;
  throw new Error("Invalid Autopilot settings.");
}

function selection(raw: unknown): { mode: Selection; revision: string } {
  if (raw === undefined) return { mode: "inherit", revision: "" };
  const { mode, revision } = record(raw);
  // A retired proposal-only selection must never inherit a broader opt-in.
  if (mode === "shadow") return { mode: "off", revision: "" };
  if ((mode === "inherit" || mode === "off" || mode === "auto") &&
      typeof revision === "string" && revision) return { mode, revision };
  throw new Error("Invalid Autopilot selection.");
}

function preferences(raw: unknown): { text: string; revision: string } {
  if (raw === undefined) return { text: "", revision: "" };
  const { text, revision } = record(raw);
  if (typeof text === "string" && typeof revision === "string" && revision) return { text, revision };
  throw new Error("Invalid Decision preferences.");
}

function scopeKey(ctx: ExtensionContext, scope: AutoModeScope): string {
  if (scope === "all") return scope;
  if (scope === "workspace") return `workspace:${realpathSync(ctx.cwd)}`;
  const id = ctx.sessionManager.getSessionId();
  if (!id) throw new Error("Autopilot requires a session ID.");
  return `session:${id}`;
}

// Like Supervisor, check the atomic settings file on demand and only parse a changed snapshot.
let cache: { stamp: string; profile: SettingsRecord } | undefined;
function readProfile(agentDir: string): SettingsRecord {
  const seams = { agentDir: () => agentDir };
  const path = harnessSettingsPath(seams);
  const file = statSync(path, { throwIfNoEntry: false });
  if (!file) { cache = undefined; return {}; }
  const stamp = JSON.stringify([path, file.dev, file.ino, file.ctimeMs, file.size]);
  if (cache?.stamp !== stamp) {
    const profile = record(record(readHarnessSettings(seams)[key])[agentDir]);
    cache = { stamp, profile };
  }
  return cache.profile;
}

function currentProfile(): SettingsRecord {
  let agentDir: string;
  try { agentDir = realpathSync(getAgentDir()); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
  return readProfile(agentDir);
}

function effective(ctx: ExtensionContext, profile: SettingsRecord): EffectiveAutoMode {
  const configured = record(profile.scopes);
  const prefs = preferences(profile.preferences);
  const shared = { preferences: prefs.text, preferencesRevision: prefs.revision };
  const revisions = [prefs.revision];
  for (const scope of scopes) {
    const { mode, revision } = selection(configured[scopeKey(ctx, scope)]);
    // Include explicit resets to inheritance so returning to the same wider setting invalidates old attempts.
    revisions.push(revision);
    if (mode !== "inherit") return { ...shared, mode, scope, revision: JSON.stringify(revisions) };
  }
  return { ...shared, mode: "off", scope: "default", revision: JSON.stringify(revisions) };
}

export function readAutoMode(ctx: ExtensionContext): EffectiveAutoMode {
  try { return effective(ctx, currentProfile()); }
  catch { return { ...unavailable }; }
}

export function publishAutoMode(pi: ExtensionAPI, ctx: ExtensionContext, settings = readAutoMode(ctx)): AutoMode | undefined {
  const refresh: AutoModeRefresh = {
    sessionId: ctx.sessionManager.getSessionId(), mode: settings.mode, available: settings.revision !== "unavailable",
  };
  // The Goal panel takes this snapshot and returns its prior value synchronously.
  pi.events.emit(AUTO_MODE_REFRESHED, refresh);
  return refresh.previousMode;
}

export function readAutoModeSettings(ctx: ExtensionContext) {
  const profile = currentProfile();
  const configured = record(profile.scopes);
  return {
    effective: effective(ctx, profile),
    session: selection(configured[scopeKey(ctx, "session")]).mode,
    workspace: selection(configured[scopeKey(ctx, "workspace")]).mode,
    all: configured.all === undefined ? "off" : selection(configured.all).mode,
  };
}

function updateProfile(change: (profile: SettingsRecord) => SettingsRecord): void {
  const dir = getAgentDir();
  mkdirSync(dir, { recursive: true });
  const agentDir = realpathSync(dir);
  updateHarnessSetting(key, raw => {
    const roots = record(raw);
    // Managed dotfiles can share a settings.json target across different agent directories.
    return { ...roots, [agentDir]: change(record(roots[agentDir])) };
  }, { agentDir: () => agentDir });
}

export function setAutoModeForScope(ctx: ExtensionContext, scope: AutoModeScope, mode: Selection): void {
  if (!scopes.includes(scope) || !(autoModeValues.includes(mode as AutoMode) || (mode === "inherit" && scope !== "all"))) {
    throw new Error("Invalid Autopilot scope or selection.");
  }
  const id = scopeKey(ctx, scope);
  updateProfile(profile => {
    const configured = record(profile.scopes);
    if (selection(configured[id]).mode === mode) return profile;
    return { ...profile, scopes: { ...configured, [id]: { mode, revision: randomUUID() } } };
  });
}

export function setAutoMode(ctx: ExtensionContext, mode: AutoMode): void {
  if (!autoModeValues.includes(mode)) throw new Error("Invalid Autopilot selection.");
  setAutoModeForScope(ctx, "session", mode);
}

export function setAutoModePreferences(text: string): void {
  updateProfile(profile => preferences(profile.preferences).text === text ? profile
    : { ...profile, preferences: { text, revision: randomUUID() } });
}
