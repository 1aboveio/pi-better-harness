/**
 * Background launch sandbox policy. New publishers provide a separate Background
 * tasks profile; older publishers retain the historical Main-policy behavior.
 * Every task keeps its policy snapshot for its whole lifetime.
 *
 * `pi-better-sandbox` owns the foreground policy and publishes an immutable
 * snapshot of it on `pi.events`. This module is the consumer side of that wire
 * contract: it mirrors the latest snapshot, and turns it into a confined
 * command at the moment a local task launches.
 *
 * Two rules make the behaviour predictable:
 *
 * 1. **Snapshot at launch, never a live reference.** The wrapped executable and
 *    argv are resolved once, when the task starts, and are what the task keeps
 *    running. A later `/harness-settings sandbox off` or deny-rule change therefore reaches only
 *    tasks launched after it.
 * 2. **Opt-in, then fail closed.** `inactive` and explicitly `disabled` states
 *    launch unconfined. Once foreground policy says confinement applies, a
 *    missing or unusable backend blocks the launch and is never retried
 *    unconfined behind the operator's back.
 *
 * The contract is duplicated here rather than imported: `pi-better-sandbox` is
 * an optional peer that this package must keep working without. Two channel
 * names and a payload shape are the entire coupling, and both packages own
 * tests that pin them.
 */

import { accessSync, constants, mkdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, isAbsolute, resolve, sep } from "node:path";

import { commandExecution } from "./process.js";
import { baseDir } from "./registry.js";
import { canonicalizePath, compileWritePolicy, describeSandboxSupport, directApplicationTarget, maybeBuildSandboxCommand, type SandboxSeams } from "./shared-sandbox-core.js";

type SandboxPermissions = {
  /** `write` = read, create and overwrite in place; `read-write` = Write & delete. */
  projectFiles: "off" | "read" | "write" | "read-write";
  outsideProject: "off" | "read" | "write" | "read-write";
  storedCredentials: "off" | "read" | "read-write";
  /** Master switch for command execution. */
  commands: boolean;
  network: boolean;
  /**
   * Optional refinement of `commands`: may a launch command be interpreted by a
   * shell? Absent means yes (the historical behavior). Off confines a launch to
   * a direct executable through `shell: false` argv.
   */
  shell?: boolean;
  /**
   * Optional outer cap for one launch command, in seconds. Absent or null means
   * no cap. A value is validated here and copied into the immutable launch
   * snapshot; it caps each actual command, never a watch's whole lifetime.
   */
  commandTimeoutSeconds?: number | null;
};
import type { CommandSpec, TaskSandboxProvenance } from "./types.js";
import { SandboxDiagnostics, diagnosticPackageVersion, type DiagnosticResource } from "./shared-sandbox-diagnostics.js";

function backgroundDiagnostics(policy: unknown): SandboxDiagnostics | undefined {
  try {
    return new SandboxDiagnostics({ context: "background",
      version: diagnosticPackageVersion(new URL("../package.json", import.meta.url)),
      policy: () => policy,
      backend: () => { const support = describeSandboxSupport(); return support.supported ? support.backend : undefined; },
      onError: () => { console.error("Sandbox diagnostics collection gap; enforcement unchanged."); },
    });
  } catch { return undefined; }
}

/**
 * What an operator can do about a missing backend here.
 *
 * A background task inherits the session's foreground policy, so its remedy is
 * the session's: the slash command. `sandbox:false` is the subagent tool's
 * opt-out and means nothing on this surface. The text is duplicated rather than
 * imported for the same reason the rest of this contract is — `pi-better-sandbox`
 * is an optional peer.
 */
export const FOREGROUND_SANDBOX_REMEDY =
  "Change the controlling Sandbox column in /harness-settings sandbox, or work in a session that has a backend.";

/** Channel `pi-better-sandbox` publishes every effective-policy change on. */
export const FOREGROUND_SANDBOX_POLICY_CHANNEL = "pi-better-sandbox:policy";

/** Channel a consumer emits on to ask for the current policy. */
export const FOREGROUND_SANDBOX_POLICY_REQUEST_CHANNEL = "pi-better-sandbox:policy-request";

/** Largest single-command cap a timer can hold: 2_147_483 seconds is 2_147_483_000 ms. */
export const MAX_COMMAND_TIMEOUT_SECONDS = 2_147_483;

/** A positive finite number of seconds no larger than {@link MAX_COMMAND_TIMEOUT_SECONDS}. */
export function isCommandTimeoutSeconds(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 && value <= MAX_COMMAND_TIMEOUT_SECONDS;
}

/** Executables whose whole purpose is to interpret a shell command string. */
const SHELL_EXECUTABLES = Object.freeze([
  "sh", "bash", "zsh", "dash", "ksh", "ksh93", "mksh", "pdksh", "ash", "csh", "tcsh", "fish",
  "yash", "posh", "rbash", "busybox", "pwsh", "powershell", "cmd",
] as const);
const SHELL_NAMES = new Set<string>(SHELL_EXECUTABLES);

function shellExecutableName(path: string): boolean {
  const normalized = String(path ?? "").replace(/\\/g, "/");
  const name = normalized.slice(normalized.lastIndexOf("/") + 1).toLowerCase();
  const stem = name.endsWith(".exe") ? name.slice(0, -4) : name;
  return name.length > 0 && (SHELL_NAMES.has(name) || SHELL_NAMES.has(stem));
}

/**
 * Resolve an executable the way spawn will: a relative or bare name against the
 * launch cwd, and a bare name through the launch's PATH. A relative PATH entry
 * is itself resolved against the launch cwd, because the child changes directory
 * before it searches PATH.
 *
 * The candidate must be a regular file this process may execute, so a
 * non-executable shadow earlier on PATH does not stand in for the real target.
 */
function resolvedExecutablePath(executable: string, env: NodeJS.ProcessEnv, cwd: string): string | undefined {
  const value = String(executable ?? "");
  if (value.includes("/") || (process.platform === "win32" && value.includes("\\"))) {
    return resolve(cwd, value);
  }
  const path = env.PATH ?? env.Path;
  if (!path) return undefined;
  for (const directory of path.split(delimiter)) {
    const candidate = resolve(cwd, directory || ".", value);
    try {
      if (!statSync(candidate).isFile()) continue;
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch { /* A PATH entry may vanish, or not be executable. */ }
  }
  return undefined;
}

let shellIdentities: { path: string | undefined; cwd: string; ids: Set<string> } | undefined;

/**
 * Device/inode identities of the known shell binaries on this launch's PATH.
 *
 * A hardlink to a shell can carry any name, so a name check and a symlink's
 * canonical target cannot see it. This mirrors the confined executor's identity
 * check (`task-sandbox/exec.ts`), resolved against the launch cwd and PATH.
 */
function knownShellIdentities(env: NodeJS.ProcessEnv, cwd: string): Set<string> {
  const path = env.PATH ?? env.Path;
  const cached = shellIdentities;
  if (cached && cached.path === path && cached.cwd === cwd) return cached.ids;
  const ids = new Set<string>();
  for (const directory of (path ?? "").split(delimiter)) {
    for (const name of SHELL_EXECUTABLES) {
      try {
        const info = statSync(resolve(cwd, directory || ".", name), { bigint: true });
        if (info.isFile()) ids.add(`${info.dev}:${info.ino}`);
      } catch { /* Not present in this directory. */ }
    }
  }
  shellIdentities = { path, cwd, ids };
  return ids;
}

/**
 * True when `argv[0]` names a shell interpreter directly.
 *
 * With Shell scripts Off, a `shell: false` argv is still a way to ask a shell to
 * run a command (`["/bin/bash", "-c", ...]`). The requested name is checked
 * first, then the executable spawn would resolve against `cwd` and the launch's
 * PATH, then its canonical target, so a symlink or an alternate name pointing at
 * a shell is still refused. A hardlink to a shell is refused by inode identity.
 * Only a direct interpreter is refused: an application that happens to launch a
 * shell itself is a different capability from asking Pi to interpret a command.
 */
export function isShellExecutable(
  executable: string,
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
): boolean {
  if (shellExecutableName(executable)) return true;
  const resolved = resolvedExecutablePath(String(executable ?? ""), env, cwd);
  if (!resolved) return false;
  let canonical: string;
  try {
    canonical = realpathSync.native(resolved);
  } catch {
    return false;
  }
  if (shellExecutableName(canonical)) return true;
  try {
    const info = statSync(canonical, { bigint: true });
    if (knownShellIdentities(env, cwd).has(`${info.dev}:${info.ino}`)) return true;
  } catch { /* A missing file fails when the launch runs it. */ }
  return false;
}

/**
 * What the foreground sandbox is doing right now.
 *
 * - `inactive`    - default-off foreground policy; launch tasks as before.
 * - `enabled`     - confine locally launched tasks.
 * - `disabled`    - a human switched protection off; launch tasks as before.
 * - `unavailable` - no backend on this platform; block protected launches.
 * - `failed`      - protection cannot be applied here; block protected launches.
 */
export type ForegroundSandboxState = "inactive" | "enabled" | "disabled" | "unavailable" | "failed";

/** The published snapshot, narrowed to the fields a task launch needs. */
export interface ForegroundSandboxPolicy {
  readonly state: ForegroundSandboxState;
  /** The only writable subtree while `state` is `enabled`. */
  readonly writableRoot?: string | undefined;
  /** Canonical paths that stay non-writable inside the writable root. */
  readonly denyWrite: readonly string[];
  /** Human-readable evidence for why `state` is what it is. */
  readonly reason: string;
  readonly permissions?: Readonly<SandboxPermissions & { enabled: boolean; processAccess?: "off" | "read" }>;
  readonly policySource?: "background" | "main-legacy";
}

/** The minimum `pi.events` surface this module uses. */
export interface PolicyEventBus {
  emit(channel: string, data: unknown): void;
  on(channel: string, handler: (data: unknown) => void): unknown;
}

/** Thrown instead of launching a local task the foreground policy forbids. */
export class ForegroundSandboxBlockedError extends Error {
  readonly policy: ForegroundSandboxPolicy;

  constructor(policy: ForegroundSandboxPolicy, detail?: string) {
    super(
      `${policy.policySource === "background" ? "Background tasks" : "Foreground"} sandbox is ${policy.state}; this local background task was blocked rather than launched unconfined. ${detail ?? policy.reason}`,
    );
    this.name = "ForegroundSandboxBlockedError";
    this.policy = policy;
  }
}

/** How one local launch should be confined. Resolved before any task state exists. */
export type ForegroundSandboxPlan =
  | { readonly confined: false }
  | {
      readonly confined: true;
      readonly writableRoot: string;
      readonly denyWrite: readonly string[];
      readonly permissions?: SandboxPermissions;
    };

const UNCONFINED: ForegroundSandboxPlan = { confined: false };
const launchPolicies = new WeakMap<ForegroundSandboxPlan, ForegroundSandboxPolicy | undefined>();
function capturePlan(plan: ForegroundSandboxPlan, policy: ForegroundSandboxPolicy | undefined): ForegroundSandboxPlan {
  const snapshot = { ...plan };
  launchPolicies.set(snapshot, policy);
  return snapshot;
}

const VALID_STATES = new Set<string>(["inactive", "enabled", "disabled", "unavailable", "failed"]);

/**
 * The latest snapshot per event bus.
 *
 * Keyed by the bus rather than kept in one module variable so that separate Pi
 * sessions inside one process (and separate tests) cannot read each other's
 * policy.
 */
type PolicyListener = (policy: ForegroundSandboxPolicy | undefined, invalid: boolean) => void;
type PolicyMirror = { listeners: Set<PolicyListener>; policy: ForegroundSandboxPolicy | undefined; error?: Error; processAccess?: "off" | "read"; mainConfined?: boolean };
const mirrors = new WeakMap<PolicyEventBus, PolicyMirror>();

function eventBusOf(pi: unknown): PolicyEventBus | undefined {
  const events = (pi as { events?: unknown } | undefined)?.events;
  if (!events || typeof events !== "object") return undefined;
  const candidate = events as Partial<PolicyEventBus>;
  if (typeof candidate.on !== "function" || typeof candidate.emit !== "function") return undefined;
  return candidate as PolicyEventBus;
}

/**
 * Accept a published payload only when it carries a state this module
 * understands, so an unrelated extension emitting on the channel cannot clear a
 * real policy or invent one.
 */
function readPolicy(data: unknown, profile = "Main"): ForegroundSandboxPolicy | undefined {
  if (!data || typeof data !== "object") return undefined;
  const value = data as Record<string, unknown>;
  if (typeof value.state !== "string" || !VALID_STATES.has(value.state)) return undefined;
  const writableRoot = typeof value.writableRoot === "string" ? value.writableRoot : undefined;
  const denyWrite = Array.isArray(value.denyWrite)
    ? value.denyWrite.filter((entry): entry is string => typeof entry === "string")
    : [];
  const permissions = value.permissions === undefined ? undefined : readPermissions(value.permissions);
  if (value.permissions !== undefined && !permissions) {
    throw new Error(`Invalid ${profile} sandbox permission profile; update permissions in the sandbox UI.`);
  }
  return {
    state: value.state as ForegroundSandboxState,
    writableRoot,
    denyWrite: Object.freeze([...denyWrite]),
    reason: typeof value.reason === "string" ? value.reason : "No reason was published.",
    ...(permissions ? { permissions } : {}),
  };
}

function readPermissions(value: unknown): ForegroundSandboxPolicy["permissions"] | undefined {
  if (!value || typeof value !== "object") return undefined;
  const p = value as Record<string, unknown>;
  const credential = (v: unknown) => v === "off" || v === "read" || v === "read-write";
  const access = (v: unknown) => credential(v) || v === "write";
  if (typeof p.enabled !== "boolean" || typeof p.commands !== "boolean" ||
      typeof p.network !== "boolean" || !access(p.projectFiles) ||
      !access(p.outsideProject) || !credential(p.storedCredentials) ||
      (p.processAccess !== undefined && p.processAccess !== "off" && p.processAccess !== "read") ||
      (p.shell !== undefined && typeof p.shell !== "boolean") ||
      (p.commandTimeoutSeconds !== undefined && p.commandTimeoutSeconds !== null &&
        !isCommandTimeoutSeconds(p.commandTimeoutSeconds))) return undefined;
  // Copy only what the publisher sent: absent optional settings keep their
  // documented default meaning instead of being invented here.
  return Object.freeze({
    enabled: p.enabled, commands: p.commands, network: p.network,
    projectFiles: p.projectFiles as SandboxPermissions["projectFiles"],
    outsideProject: p.outsideProject as SandboxPermissions["outsideProject"],
    storedCredentials: p.storedCredentials as SandboxPermissions["storedCredentials"],
    ...(p.processAccess === undefined ? {} : { processAccess: p.processAccess as "off" | "read" }),
    ...(p.shell === undefined ? {} : { shell: p.shell as boolean }),
    ...(p.commandTimeoutSeconds === undefined ? {} : { commandTimeoutSeconds: p.commandTimeoutSeconds as number | null }),
  });
}

/**
 * Start mirroring foreground policy on this session's event bus.
 *
 * Idempotent, and safe in either extension load order. If `pi-better-sandbox`
 * loaded first, its last publication is already gone (the bus has no replay), so
 * we ask for a fresh one on the request channel. If it loads later, its own
 * session-start publication reaches the subscription registered here.
 */
export function observeForegroundSandboxPolicy(pi: unknown): void {
  const events = eventBusOf(pi);
  if (!events || mirrors.has(events)) return;

  const mirror: PolicyMirror = { policy: undefined, listeners: new Set() };
  mirrors.set(events, mirror);
  events.on(FOREGROUND_SANDBOX_POLICY_CHANNEL, (data) => {
    try {
      const published = data && typeof data === "object" ? data as Record<string, unknown> : undefined;
      const hasBackground = published && Object.hasOwn(published, "background");
      const main = readPolicy(data);
      const policy = hasBackground ? readPolicy(published.background, "Background tasks") : main;
      if (hasBackground && (!main || !policy)) throw new Error("Invalid Background tasks sandbox policy; update permissions in /harness-settings sandbox.");
      if (!policy || !main) return;
      const isOff = (scope: ForegroundSandboxPolicy) => scope.state === "disabled" || scope.state === "inactive";
      const allowsRead = (scope: ForegroundSandboxPolicy) => scope.permissions !== undefined &&
        (isOff(scope) || scope.permissions.processAccess === "read");
      mirror.mainConfined = !isOff(main);
      mirror.processAccess = allowsRead(main) && allowsRead(policy) ? "read" : "off";
      Object.assign(policy, { policySource: hasBackground ? "background" : "main-legacy" });
      mirror.policy = policy;
      mirror.error = undefined;
    } catch (error) {
      mirror.error = error as Error;
      mirror.processAccess = "off";
    }
    // Deliver the parsed publication, never pull a new publication from its handler.
    for (const listener of [...mirror.listeners]) listener(mirror.policy, mirror.error !== undefined);
  });
  events.emit(FOREGROUND_SANDBOX_POLICY_REQUEST_CHANNEL, undefined);
}

/** Subscribe after capturing the current policy. Never emits or initializes a mirror. */
export function watchForegroundSandboxPolicy(pi: unknown, listener: PolicyListener): () => void {
  const events = eventBusOf(pi);
  const mirror = events ? mirrors.get(events) : undefined;
  if (!mirror) return () => {};
  mirror.listeners.add(listener);
  return () => { mirror.listeners.delete(listener); };
}

/**
 * The foreground policy as of right now, or `undefined` when no sandbox
 * extension is publishing one.
 *
 * Asks for a re-publication first. Pi's event bus dispatches synchronously, so
 * the answer to that request has already been mirrored by the time this
 * returns; if a future bus were to defer, the last published snapshot is still
 * returned rather than nothing.
 */
export function currentForegroundSandboxPolicy(pi: unknown): ForegroundSandboxPolicy | undefined {
  observeForegroundSandboxPolicy(pi);
  const events = eventBusOf(pi);
  if (!events) return undefined;
  events.emit(FOREGROUND_SANDBOX_POLICY_REQUEST_CHANNEL, undefined);
  const mirror = mirrors.get(events);
  if (mirror?.error) throw mirror.error;
  return mirror?.policy;
}

/** Current diagnostics permissions are independent of the task's launch snapshot. */
export function backgroundProcessDiagnosticsAccess(pi: unknown): "read" | "off" | "unknown" | "confined" {
  try { currentForegroundSandboxPolicy(pi); } catch { return "off"; }
  const events = eventBusOf(pi);
  const mirror = events ? mirrors.get(events) : undefined;
  const access = mirror?.processAccess ?? "unknown";
  return access === "read" && mirror?.mainConfined ? "confined" : access;
}

function isWithinRoot(target: string, root: string): boolean {
  if (target === root) return true;
  const prefix = root.endsWith(sep) ? root : `${root}${sep}`;
  return target.startsWith(prefix);
}

/**
 * Concise 1-line launch notice when a local task is confined to a restricted
 * write scope so agents do not assume `/tmp` or home caches are writable.
 * Returns `undefined` when unconfined or when writes outside the project are allowed.
 */
export function formatSandboxNotice(plan: ForegroundSandboxPlan, cwd?: string): string | undefined {
  if (!plan.confined) return undefined;
  const outside = plan.permissions?.outsideProject;
  if (outside === "read-write" || outside === "write") return undefined;
  const project = plan.permissions?.projectFiles;
  const projectWritable = project !== "off" && project !== "read";
  const roots = projectWritable ? [canonicalizePath(plan.writableRoot)] : [];
  const base = roots.length > 0
    ? `Sandboxed: writable roots ${roots.join(", ")}; paths outside (including /tmp and home caches) are read-only.`
    : "Sandboxed: writable roots none; paths outside (including /tmp and home caches) are read-only.";
  if (!cwd) return base;
  const resolvedCwd = canonicalizePath(cwd);
  if (roots.some((root) => isWithinRoot(resolvedCwd, root))) return base;
  return `${base} Note: cwd ${cwd} is read-only inside the sandbox.`;
}

export function sandboxProvenance(plan: ForegroundSandboxPlan, remote = false): TaskSandboxProvenance {
  const policy = launchPolicies.get(plan);
  const policySource = remote ? "remote" : policy?.policySource ?? (policy ? "main-legacy" : "no-publisher");
  if (remote) return { confinement: "unknown", policySource, policySummary: "Remote execution; local sandbox does not establish remote confinement.", changesAffectTask: false };
  if (!plan.confined) return { confinement: "unconfined", policySource,
    policySummary: policy ? "Sandbox disabled at launch." : "No sandbox policy publisher at launch.", changesAffectTask: false };
  const support = describeSandboxSupport();
  const p = plan.permissions;
  return { confinement: "confined", policySource, ...(support.supported ? { backend: support.backend } : {}),
    policySummary: p ? `project=${p.projectFiles}; outside=${p.outsideProject}; credentials=${p.storedCredentials}; commands=${p.commands ? "on" : "off"}; network=${p.network ? "on" : "off"}`
      : "Project write confinement with protected paths.", changesAffectTask: false };
}

/**
 * Decide how a local launch must be confined, before the task has an id, a
 * directory, or a log.
 *
 * Throws for every state that is neither confinable nor intentionally
 * unconfined, which keeps a blocked launch from leaving task state behind.
 */
export function resolveForegroundSandboxPlan(pi: unknown, remote = false, operation?: unknown, tool = "bg_task_spawn"): ForegroundSandboxPlan {
  const policy = currentForegroundSandboxPolicy(pi);
  if (remote && !policy?.permissions) return capturePlan(UNCONFINED, policy); // Preserve legacy SSH behavior.
  try {
    const plan = planFor(policy);
    if (remote && plan.confined) {
      throw new ForegroundSandboxBlockedError(policy!, !plan.permissions?.network
        ? `${policy?.policySource === "background" ? "Background tasks" : "Main"} profile disables network. SSH launches are blocked.`
        : `Structured SSH cannot apply local file and credential permissions yet. Use SSH through confined bash, or change ${policy?.policySource === "background" ? "Background tasks" : "Main"} permissions in /harness-settings sandbox.`);
    }
    return capturePlan(plan, policy);
  } catch (error) {
    if (error instanceof ForegroundSandboxBlockedError) {
      const resource: DiagnosticResource = policy?.permissions?.enabled && !policy.permissions.commands ? "command-execution"
        : remote && policy?.permissions?.network === false ? "network-access" : "sandbox-backend";
      backgroundDiagnostics(policy)?.observe({ tool, operation, resource, basis: "policy-refusal", outcome: "denied" });
    }
    throw error;
  }
}

/** The plan for one already-read policy. Exposed for tests and reuse. */
export function planFor(policy: ForegroundSandboxPolicy | undefined): ForegroundSandboxPlan {
  // No sandbox extension is publishing: this package is installed on its own and
  // keeps its historical unsandboxed behaviour.
  if (!policy) return UNCONFINED;
  if (policy.permissions?.enabled && !policy.permissions.commands) {
    throw new ForegroundSandboxBlockedError(policy, `${policy.policySource === "background" ? "Background tasks" : "Main"} profile disables commands. Change permissions in /harness-settings sandbox before launching background tasks.`);
  }
  if (policy.state === "inactive" || policy.state === "disabled") return UNCONFINED;
  if (policy.state !== "enabled" || !policy.writableRoot) {
    throw new ForegroundSandboxBlockedError(policy);
  }
  const permissions = policy.permissions?.enabled ? {
    projectFiles: policy.permissions.projectFiles,
    outsideProject: policy.permissions.outsideProject,
    storedCredentials: policy.permissions.storedCredentials,
    commands: policy.permissions.commands,
    network: policy.permissions.network,
    ...(policy.permissions.shell === undefined ? {} : { shell: policy.permissions.shell }),
    ...(policy.permissions.commandTimeoutSeconds === undefined ? {} : { commandTimeoutSeconds: policy.permissions.commandTimeoutSeconds }),
  } : undefined;
  return { confined: true, writableRoot: policy.writableRoot, denyWrite: policy.denyWrite,
    ...(permissions ? { permissions } : {}) };
}

/**
 * The parent-captured task authority a worker conversation launches background
 * tasks under.
 *
 * This is a structural subset of the Subagents task policy and is declared here
 * on purpose: `pi-better-background-tasks` must keep working when the Subagents
 * package is absent, so it never imports that package. The parent supplies the
 * object from the policy it captured at worker launch; it is never built from
 * model tool arguments, so a child cannot widen its own authority by asking for
 * a different profile. The object is treated as immutable; the resolved plan is
 * a copy that later changes to the source cannot alter.
 *
 * A present `root` means the worker was confined. An unconfined worker (the
 * `sandbox:false` opt-out) has no captured task authority and passes `undefined`
 * (or `null`). A `PermissionProfile`-shaped source may also express that with
 * `permissions.enabled === false`.
 *
 * Supported intersection contract:
 *
 * - No worker authority: the current Background tasks profile applies unchanged.
 * - Worker confined, Background tasks off: the worker's confinement and settings
 *   are preserved exactly.
 * - Both confined, same canonical root: project/outside/credential levels take
 *   the weaker side, commands/network/shell are ANDed, the command cap is the
 *   smaller one, and deny paths are unioned.
 * - Both confined with different canonical roots, or either confined side
 *   publishing no permission levels to intersect, refuses the launch. Dropping
 *   one side's file or command rules would be a weaker profile than either
 *   owner approved.
 */
export interface WorkerSandboxPolicy {
  /** Canonical project directory the parent confined the worker to. */
  readonly root: string;
  readonly permissions?: WorkerSandboxPermissions;
  /** Concrete paths that stay non-writable inside `root`. */
  readonly denyWrite?: readonly string[];
}

/** The capability levels and command switches a worker was launched with. */
export interface WorkerSandboxPermissions {
  readonly projectFiles: "off" | "read" | "write" | "read-write";
  readonly outsideProject: "off" | "read" | "write" | "read-write";
  readonly storedCredentials: "off" | "read" | "read-write";
  readonly commands: boolean;
  readonly network: boolean;
  readonly shell?: boolean;
  readonly commandTimeoutSeconds?: number | null;
  /** Present only on a `PermissionProfile`-shaped source; false = not confined. */
  readonly enabled?: boolean;
}

/** Thrown when a parent-supplied worker policy is malformed; nothing was launched. */
export class InvalidWorkerSandboxPolicyError extends Error {
  constructor(detail: string) {
    super(`Invalid worker sandbox policy: ${detail}`);
    this.name = "InvalidWorkerSandboxPolicyError";
  }
}

const FILE_ACCESS_RANK = Object.freeze({ off: 0, read: 1, write: 2, "read-write": 3 } as const);
const CREDENTIAL_ACCESS_RANK = Object.freeze({ off: 0, read: 1, "read-write": 2 } as const);

type WorkerAuthority =
  | { readonly confined: false }
  | { readonly confined: true; readonly root: string; readonly denyWrite: readonly string[]; readonly permissions?: SandboxPermissions };

/**
 * Validate and normalize the parent-captured authority before anything else
 * happens. Levels are checked as a whole profile so a typo cannot narrow itself
 * silently, and a relative root or deny entry is refused rather than resolved
 * against Pi's own cwd.
 */
function readWorkerAuthority(value: WorkerSandboxPolicy | null | undefined): WorkerAuthority {
  if (value === null || value === undefined) return { confined: false };
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new InvalidWorkerSandboxPolicyError("the parent-captured policy must be an object.");
  }
  const raw = value as unknown as Record<string, unknown>;
  if (typeof raw.root !== "string" || raw.root.length === 0 || !isAbsolute(raw.root)) {
    throw new InvalidWorkerSandboxPolicyError("root must be an absolute path.");
  }
  const root = canonicalizePath(raw.root);
  if (root === dirname(root) || root === canonicalizePath(homedir())) {
    throw new InvalidWorkerSandboxPolicyError("root must be a project directory, not the filesystem or home root.");
  }
  const denyWrite = raw.denyWrite;
  if (denyWrite !== undefined && (!Array.isArray(denyWrite) ||
      !denyWrite.every((entry) => typeof entry === "string" && isAbsolute(entry)))) {
    throw new InvalidWorkerSandboxPolicyError("denyWrite must be a list of absolute paths.");
  }
  const deny = Object.freeze([...new Set((denyWrite as string[] | undefined) ?? [])]);

  if (raw.permissions === undefined) {
    return { confined: true, root, denyWrite: deny };
  }
  const source = raw.permissions;
  if (!source || typeof source !== "object" || Array.isArray(source)) {
    throw new InvalidWorkerSandboxPolicyError("permissions must be an object.");
  }
  const p = source as Record<string, unknown>;
  if (p.enabled !== undefined && typeof p.enabled !== "boolean") {
    throw new InvalidWorkerSandboxPolicyError("permissions.enabled must be a boolean.");
  }
  // A PermissionProfile that is not enabled grants no task authority at all.
  if (p.enabled === false) return { confined: false };
  if (typeof p.projectFiles !== "string" || !Object.hasOwn(FILE_ACCESS_RANK, p.projectFiles)) {
    throw new InvalidWorkerSandboxPolicyError("permissions.projectFiles must be off, read, write or read-write.");
  }
  if (typeof p.outsideProject !== "string" || !Object.hasOwn(FILE_ACCESS_RANK, p.outsideProject)) {
    throw new InvalidWorkerSandboxPolicyError("permissions.outsideProject must be off, read, write or read-write.");
  }
  if (typeof p.storedCredentials !== "string" || !Object.hasOwn(CREDENTIAL_ACCESS_RANK, p.storedCredentials)) {
    throw new InvalidWorkerSandboxPolicyError("permissions.storedCredentials must be off, read or read-write.");
  }
  if (typeof p.commands !== "boolean") {
    throw new InvalidWorkerSandboxPolicyError("permissions.commands must be a boolean.");
  }
  if (typeof p.network !== "boolean") {
    throw new InvalidWorkerSandboxPolicyError("permissions.network must be a boolean.");
  }
  if (p.shell !== undefined && typeof p.shell !== "boolean") {
    throw new InvalidWorkerSandboxPolicyError("permissions.shell must be a boolean.");
  }
  if (p.commandTimeoutSeconds !== undefined && p.commandTimeoutSeconds !== null && !isCommandTimeoutSeconds(p.commandTimeoutSeconds)) {
    throw new InvalidWorkerSandboxPolicyError(`permissions.commandTimeoutSeconds must be null or a positive, finite number of seconds up to ${MAX_COMMAND_TIMEOUT_SECONDS}.`);
  }
  const permissions: SandboxPermissions = {
    projectFiles: p.projectFiles as SandboxPermissions["projectFiles"],
    outsideProject: p.outsideProject as SandboxPermissions["outsideProject"],
    storedCredentials: p.storedCredentials as SandboxPermissions["storedCredentials"],
    commands: p.commands,
    network: p.network,
    ...(p.shell === undefined ? {} : { shell: p.shell }),
    ...(p.commandTimeoutSeconds === undefined ? {} : { commandTimeoutSeconds: p.commandTimeoutSeconds as number | null }),
  };
  return { confined: true, root, denyWrite: deny, permissions: Object.freeze(permissions) };
}

/** The weaker of two file-access levels; deletion is never broader than writes. */
function weakerFileAccess(
  a: SandboxPermissions["projectFiles"],
  b: SandboxPermissions["projectFiles"],
): SandboxPermissions["projectFiles"] {
  return FILE_ACCESS_RANK[a] <= FILE_ACCESS_RANK[b] ? a : b;
}

function weakerCredentialAccess(
  a: SandboxPermissions["storedCredentials"],
  b: SandboxPermissions["storedCredentials"],
): SandboxPermissions["storedCredentials"] {
  return CREDENTIAL_ACCESS_RANK[a] <= CREDENTIAL_ACCESS_RANK[b] ? a : b;
}

/** Intersect two already-validated capability profiles. */
function intersectPermissions(background: SandboxPermissions, worker: SandboxPermissions): SandboxPermissions {
  const backgroundCap = isCommandTimeoutSeconds(background.commandTimeoutSeconds) ? background.commandTimeoutSeconds : undefined;
  const workerCap = isCommandTimeoutSeconds(worker.commandTimeoutSeconds) ? worker.commandTimeoutSeconds : undefined;
  const cap = backgroundCap === undefined ? workerCap
    : workerCap === undefined ? backgroundCap : Math.min(backgroundCap, workerCap);
  const shellGiven = background.shell !== undefined || worker.shell !== undefined;
  const capGiven = background.commandTimeoutSeconds !== undefined || worker.commandTimeoutSeconds !== undefined;
  return Object.freeze({
    projectFiles: weakerFileAccess(background.projectFiles, worker.projectFiles),
    outsideProject: weakerFileAccess(background.outsideProject, worker.outsideProject),
    storedCredentials: weakerCredentialAccess(background.storedCredentials, worker.storedCredentials),
    commands: background.commands && worker.commands,
    network: background.network && worker.network,
    ...(shellGiven ? { shell: background.shell !== false && worker.shell !== false } : {}),
    ...(capGiven ? { commandTimeoutSeconds: cap ?? null } : {}),
  });
}

/**
 * The policy snapshot stored behind a worker-authored plan, so provenance and
 * {@link backgroundExecutionLimits} read the effective authority rather than
 * the parent's published profile.
 */
function workerPlanPolicy(
  plan: { readonly writableRoot: string; readonly denyWrite: readonly string[]; readonly permissions?: SandboxPermissions },
  reason: string,
): ForegroundSandboxPolicy {
  return Object.freeze({
    state: "enabled",
    writableRoot: plan.writableRoot,
    denyWrite: Object.freeze([...plan.denyWrite]),
    reason,
    ...(plan.permissions ? { permissions: Object.freeze({ ...plan.permissions, enabled: true }) } : {}),
    policySource: "background",
  });
}

/**
 * Resolve how a worker-launched local background task must be confined.
 *
 * The effective authority is always the worker's captured task authority and
 * the current Background tasks profile, never the parent session's sibling Main
 * profile. When the publisher sends a Background column this reads that column;
 * a legacy publisher with one profile keeps its historical meaning, which is
 * already what Background tasks enforce.
 *
 * Validation runs before any task state exists. A malformed policy, an invalid
 * command cap or level, a disabled worker command capability, differing
 * canonical roots, or an unsupported intersection refuses the launch instead of
 * dropping a rule. The returned plan is an immutable snapshot: it is captured
 * through {@link capturePlan} so later command checks and
 * {@link backgroundExecutionLimits} keep the authority this launch started with.
 */
export function resolveWorkerSandboxPlan(
  pi: unknown,
  workerPolicy?: WorkerSandboxPolicy | null,
  operation?: unknown,
  tool = "bg_task_spawn",
): ForegroundSandboxPlan {
  const background = currentForegroundSandboxPolicy(pi);
  let worker: WorkerAuthority;
  try {
    worker = readWorkerAuthority(workerPolicy);
  } catch (error) {
    backgroundDiagnostics(background)?.observe({ tool, operation, resource: "sandbox-backend", basis: "policy-refusal", outcome: "denied" });
    throw error;
  }

  // No captured authority: the current Background tasks profile is the whole
  // answer, exactly as it is for a parent-launched task.
  if (!worker.confined) return capturePlan(planFor(background), background);

  // Commands Off is the worker's master switch, independent of Background being
  // on or off. It is checked before any plan is built.
  if (worker.permissions && !worker.permissions.commands) {
    const snapshot = { writableRoot: worker.root, denyWrite: worker.denyWrite, permissions: worker.permissions };
    const policy = workerPlanPolicy(snapshot, "The worker task authority disables commands.");
    backgroundDiagnostics(background)?.observe({ tool, operation, resource: "command-execution", basis: "policy-refusal", outcome: "denied" });
    throw new ForegroundSandboxBlockedError(policy,
      "The worker task authority disables commands. Change the Subagents permissions before launching background tasks.");
  }

  const backgroundOff = !background || background.state === "inactive" || background.state === "disabled";
  if (backgroundOff) {
    // Preserve the worker's own confinement even though no Background profile is
    // enforcing anything. Its settings are copied, never linked to the source.
    const plan = {
      confined: true as const,
      writableRoot: worker.root,
      denyWrite: Object.freeze([...worker.denyWrite]),
      ...(worker.permissions ? { permissions: worker.permissions } : {}),
    };
    return capturePlan(plan, workerPlanPolicy(plan, "Worker task authority applies; the Background tasks profile is off."));
  }

  try {
    const base = planFor(background);
    if (!base.confined) throw new Error("Worker sandbox resolution expected a confined Background tasks plan.");
    const backgroundRoot = canonicalizePath(base.writableRoot);
    if (backgroundRoot !== worker.root) {
      throw new ForegroundSandboxBlockedError(background,
        `Cannot intersect the Background tasks root ${JSON.stringify(backgroundRoot)} with the worker root ${JSON.stringify(worker.root)}: they confine different directories, so a correct intersection cannot be constructed. Refusing rather than dropping either side's rules.`);
    }
    if (!base.permissions || !worker.permissions) {
      throw new ForegroundSandboxBlockedError(background,
        `Cannot intersect the Background tasks profile with the worker task authority because ${base.permissions ? "the worker" : "the Background tasks profile"} publishes no permission levels (file access, commands, network). Refusing rather than dropping the other side's controls; update the sandbox packages or set permissions in /harness-settings sandbox.`);
    }
    const permissions = intersectPermissions(base.permissions, worker.permissions);
    const denyWrite = Object.freeze([...new Set([...base.denyWrite, ...worker.denyWrite])]);
    const plan = { confined: true as const, writableRoot: backgroundRoot, denyWrite, permissions };
    return capturePlan(plan, workerPlanPolicy(plan,
      "Worker task authority intersected with the Background tasks profile (weaker levels, ANDed switches, smallest cap, deny paths unioned)."));
  } catch (error) {
    if (error instanceof ForegroundSandboxBlockedError) {
      backgroundDiagnostics(background)?.observe({ tool, operation, resource: "sandbox-backend", basis: "policy-refusal", outcome: "denied" });
    }
    throw error;
  }
}

/**
 * The application, shell, and time switches captured with one launch plan.
 *
 * The Background tasks profile is the gate: when it is off, launches keep their
 * historical unconfined behavior. When it is on, `commands` remains the master
 * switch (enforced by {@link planFor}); this narrows it with the optional
 * `shell` and `commandTimeoutSeconds` fields. An absent `shell` means On, and an
 * absent or null cap means no cap, so a publisher that predates those fields is
 * unchanged.
 */
export interface BackgroundExecutionLimits {
  /** May a launch command be interpreted by a shell? */
  readonly shell: boolean;
  /** Immutable outer cap for one command, in seconds; undefined means unlimited. */
  readonly commandTimeoutSeconds?: number;
}

const UNLIMITED_EXECUTION: BackgroundExecutionLimits = Object.freeze({ shell: true });

/** Read the immutable application switches captured for `plan`. */
export function backgroundExecutionLimits(plan: ForegroundSandboxPlan): BackgroundExecutionLimits {
  const permissions = launchPolicies.get(plan)?.permissions;
  if (!permissions?.enabled) return UNLIMITED_EXECUTION;
  const cap = isCommandTimeoutSeconds(permissions.commandTimeoutSeconds)
    ? permissions.commandTimeoutSeconds
    : undefined;
  return Object.freeze({
    shell: permissions.shell !== false,
    ...(cap === undefined ? {} : { commandTimeoutSeconds: cap }),
  });
}

/**
 * Refuse a launch the captured Background tasks application switches forbid.
 *
 * Called before any task id, directory, log, or metadata exists, so a refused
 * launch leaves nothing behind. `commands: false` is still the master refusal
 * and is raised by {@link planFor}; this is the narrower shell rule. With Shell
 * scripts Off, only a direct executable through `shell: false` argv is allowed.
 * A shell command string and a direct shell interpreter in argv[0] would both
 * reintroduce shell interpretation, and structured SSH carries a remote shell
 * command, so all three are refused.
 *
 * `cwd` is the launch directory the task will actually run in. A relative
 * executable, a relative PATH entry, and an alias found only in that directory
 * are resolved exactly as the launch resolves them, never against Pi's own
 * process cwd.
 */
export function assertBackgroundExecutionAllowed(
  spec: CommandSpec,
  plan: ForegroundSandboxPlan,
  options: { remote?: boolean; cwd?: string } = {},
): void {
  const limits = backgroundExecutionLimits(plan);
  if (limits.shell) return;
  const launchCwd = options.cwd ?? spec.cwd ?? process.cwd();
  const detail = options.remote
    ? "Structured SSH carries a remote shell command, so it cannot run while Shell scripts is Off. Use a local shell:false argv launch, or turn Shell scripts on in /harness-settings sandbox."
    : spec.shell !== false
      ? "Background tasks profile disables shell commands. Pass shell:false with an argv for a direct executable, or turn Shell scripts on in /harness-settings sandbox."
      : isShellExecutable(spec.argv?.[0] ?? "", { ...process.env, ...spec.env }, launchCwd)
        ? "Background tasks profile disables shell commands. A direct shell executable is refused; launch the program itself with shell:false, or turn Shell scripts on in /harness-settings sandbox."
        : undefined;
  if (detail === undefined) return;
  const policy = launchPolicies.get(plan) ?? {
    state: "failed" as const,
    denyWrite: [],
    reason: "The Background tasks profile disables shell commands.",
  };
  throw new ForegroundSandboxBlockedError(policy, detail);
}

/**
 * Wrap a local command in the platform's write sandbox.
 *
 * The result is an ordinary `CommandSpec` whose argv is the backend wrapper
 * around the exact executable and arguments the unconfined spec would have run,
 * so spawning, streaming, timeouts, process-group termination, and env handling
 * all stay on their existing code paths. The generated macOS profile is written
 * to `profilePath`, which callers put inside the task's own directory so a
 * resumed watch re-reads the policy it launched with.
 *
 * `seams` defaults to the real platform and PATH. It exists so a caller — in
 * practice a test — can prove the argv this produces for a backend other than
 * the one the host happens to have.
 */
export function confineCommandSpec(
  spec: CommandSpec,
  plan: ForegroundSandboxPlan,
  profilePath: string,
  seams: SandboxSeams = {},
  /** Receives lines to show with the launch (e.g. a placeholder left in the user's files). */
  onNotice: (line: string) => void = () => {},
  tool = "bg_task_spawn",
): CommandSpec {
  if (!plan.confined) return spec;

  const { execPath, execArgs } = commandExecution(spec);
  const directOnly = spec.shell === false && plan.permissions?.shell === false;
  const target = directOnly
    ? directApplicationTarget(execPath, execArgs, { ...process.env, ...spec.env }, false)
    : { execPath, execArgs };
  // The generated profile is written here, so its directory must exist before
  // the backend builds the command.
  mkdirSync(dirname(profilePath), { recursive: true });
  // Task state is this package's control plane: `meta.json` carries the launch
  // vector a resumed watch re-runs verbatim, and `sandbox.sb` is the profile the
  // launch is confined by. It lives under the system temp directory, which both
  // backends leave writable by design, so a confined task could otherwise
  // rewrite what its own next poll executes and choose its own confinement.
  //
  // Denying the whole registry closes that without moving any state, and without
  // costing the task anything it actually needs: pi writes the registry from
  // outside the sandbox, and the task's log reaches it through a descriptor
  // opened before the launch, which no later mount or profile can revoke.
  //
  // Created here rather than assumed, because the Linux backend materializes an
  // absent denied path as an empty *file* and this one has to be a directory.
  const controlPlane = baseDir();
  mkdirSync(controlPlane, { recursive: true });
  const denyWrite = [...plan.denyWrite, controlPlane];
  const policy = {
    writableRoot: plan.writableRoot,
    denyWrite,
    home: homedir(),
    ...(plan.permissions ? { permissions: plan.permissions } : {}),
  };
  let command;
  try {
    if (plan.permissions && !("permissions" in compileWritePolicy(policy))) {
      throw new Error("permission-aware sandbox core is unavailable; update the sandbox packages before launching");
    }
    command = maybeBuildSandboxCommand(
      {
        profilePath,
        policy,
        ...target,
        ...(directOnly ? { internalHelperExecutable: true } : {}),
      },
      // `explicitSandbox` because the foreground state already said a sandbox
      // applies: an absent or unusable backend must throw here rather than hand
      // back an unwrapped command. The remedy is the foreground one: this policy
      // came from the session, and the session is where it is switched off.
      { sandboxEnabled: true, explicitSandbox: true, remedy: FOREGROUND_SANDBOX_REMEDY },
      seams,
    );
  } catch (error) {
    backgroundDiagnostics(plan)?.observe({ tool, operation: spec, resource: "sandbox-backend", basis: "policy-refusal", outcome: "denied" });
    throw blocked(plan, error instanceof Error ? error.message : String(error));
  }
  if (!command) {
    backgroundDiagnostics(plan)?.observe({ tool, operation: spec, resource: "sandbox-backend", basis: "policy-refusal", outcome: "denied" });
    throw blocked(plan, "no sandbox backend was applied");
  }
  for (const line of command.notices ?? []) onNotice(line);

  return { ...spec, ...(directOnly ? { env: { PATH: "/usr/bin:/bin", HOME: homedir() } } : {}),
    argv: [command.file, ...command.fileArgs], shell: false };
}

function blocked(plan: ForegroundSandboxPlan & { confined: true }, detail: string): Error {
  return new ForegroundSandboxBlockedError(
    {
      state: "failed",
      policySource: launchPolicies.get(plan)?.policySource,
      writableRoot: plan.writableRoot,
      denyWrite: plan.denyWrite,
      reason: detail,
    },
    detail,
  );
}

/** Fixed server adapter clears only its own scope mirror before publishing another captured grant. */
export function clearForegroundSandboxPolicy(pi: unknown): void {
  observeForegroundSandboxPolicy(pi);
  const events=eventBusOf(pi), mirror=events && mirrors.get(events);
  if(mirror){mirror.policy=undefined;mirror.error=undefined;mirror.processAccess="off";mirror.mainConfined=false;}
}
