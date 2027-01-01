// Generated fixed launch domain from packages/pi-better-background-tasks/src/sandbox.ts. Do not edit directly.
import { accessSync, constants, mkdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, isAbsolute, resolve, sep } from "node:path";
import { commandExecution } from "./process.domain.mjs";
import { baseDir } from "./registry.domain.mjs";
import { canonicalizePath, compileWritePolicy, describeSandboxSupport, directApplicationTarget, maybeBuildSandboxCommand } from "./shared-sandbox-core.domain.mjs";
import { SandboxDiagnostics, diagnosticPackageVersion } from "./shared-sandbox-diagnostics.domain.mjs";
function backgroundDiagnostics(policy) {
    try {
        return new SandboxDiagnostics({ context: "background",
            version: diagnosticPackageVersion(new URL("../package.json", import.meta.url)),
            policy: () => policy,
            backend: () => { const support = describeSandboxSupport(); return support.supported ? support.backend : undefined; },
            onError: () => { console.error("Sandbox diagnostics collection gap; enforcement unchanged."); },
        });
    }
    catch {
        return undefined;
    }
}
export const FOREGROUND_SANDBOX_REMEDY = "Change the controlling Sandbox column in /harness-settings sandbox, or work in a session that has a backend.";
export const FOREGROUND_SANDBOX_POLICY_CHANNEL = "pi-better-sandbox:policy";
export const FOREGROUND_SANDBOX_POLICY_REQUEST_CHANNEL = "pi-better-sandbox:policy-request";
export const MAX_COMMAND_TIMEOUT_SECONDS = 2_147_483;
export function isCommandTimeoutSeconds(value) {
    return typeof value === "number" && Number.isFinite(value) && value > 0 && value <= MAX_COMMAND_TIMEOUT_SECONDS;
}
const SHELL_EXECUTABLES = Object.freeze([
    "sh", "bash", "zsh", "dash", "ksh", "ksh93", "mksh", "pdksh", "ash", "csh", "tcsh", "fish",
    "yash", "posh", "rbash", "busybox", "pwsh", "powershell", "cmd",
]);
const SHELL_NAMES = new Set(SHELL_EXECUTABLES);
function shellExecutableName(path) {
    const normalized = String(path ?? "").replace(/\\/g, "/");
    const name = normalized.slice(normalized.lastIndexOf("/") + 1).toLowerCase();
    const stem = name.endsWith(".exe") ? name.slice(0, -4) : name;
    return name.length > 0 && (SHELL_NAMES.has(name) || SHELL_NAMES.has(stem));
}
function resolvedExecutablePath(executable, env, cwd) {
    const value = String(executable ?? "");
    if (value.includes("/") || (process.platform === "win32" && value.includes("\\"))) {
        return resolve(cwd, value);
    }
    const path = env.PATH ?? env.Path;
    if (!path)
        return undefined;
    for (const directory of path.split(delimiter)) {
        const candidate = resolve(cwd, directory || ".", value);
        try {
            if (!statSync(candidate).isFile())
                continue;
            accessSync(candidate, constants.X_OK);
            return candidate;
        }
        catch { }
    }
    return undefined;
}
let shellIdentities;
function knownShellIdentities(env, cwd) {
    const path = env.PATH ?? env.Path;
    const cached = shellIdentities;
    if (cached && cached.path === path && cached.cwd === cwd)
        return cached.ids;
    const ids = new Set();
    for (const directory of (path ?? "").split(delimiter)) {
        for (const name of SHELL_EXECUTABLES) {
            try {
                const info = statSync(resolve(cwd, directory || ".", name), { bigint: true });
                if (info.isFile())
                    ids.add(`${info.dev}:${info.ino}`);
            }
            catch { }
        }
    }
    shellIdentities = { path, cwd, ids };
    return ids;
}
export function isShellExecutable(executable, env = process.env, cwd = process.cwd()) {
    if (shellExecutableName(executable))
        return true;
    const resolved = resolvedExecutablePath(String(executable ?? ""), env, cwd);
    if (!resolved)
        return false;
    let canonical;
    try {
        canonical = realpathSync.native(resolved);
    }
    catch {
        return false;
    }
    if (shellExecutableName(canonical))
        return true;
    try {
        const info = statSync(canonical, { bigint: true });
        if (knownShellIdentities(env, cwd).has(`${info.dev}:${info.ino}`))
            return true;
    }
    catch { }
    return false;
}
export class ForegroundSandboxBlockedError extends Error {
    policy;
    constructor(policy, detail) {
        super(`${policy.policySource === "background" ? "Background tasks" : "Foreground"} sandbox is ${policy.state}; this local background task was blocked rather than launched unconfined. ${detail ?? policy.reason}`);
        this.name = "ForegroundSandboxBlockedError";
        this.policy = policy;
    }
}
const UNCONFINED = { confined: false };
const launchPolicies = new WeakMap();
function capturePlan(plan, policy) {
    const snapshot = { ...plan };
    launchPolicies.set(snapshot, policy);
    return snapshot;
}
const VALID_STATES = new Set(["inactive", "enabled", "disabled", "unavailable", "failed"]);
const mirrors = new WeakMap();
function eventBusOf(pi) {
    const events = pi?.events;
    if (!events || typeof events !== "object")
        return undefined;
    const candidate = events;
    if (typeof candidate.on !== "function" || typeof candidate.emit !== "function")
        return undefined;
    return candidate;
}
function readPolicy(data, profile = "Main") {
    if (!data || typeof data !== "object")
        return undefined;
    const value = data;
    if (typeof value.state !== "string" || !VALID_STATES.has(value.state))
        return undefined;
    const writableRoot = typeof value.writableRoot === "string" ? value.writableRoot : undefined;
    const denyWrite = Array.isArray(value.denyWrite)
        ? value.denyWrite.filter((entry) => typeof entry === "string")
        : [];
    const permissions = value.permissions === undefined ? undefined : readPermissions(value.permissions);
    if (value.permissions !== undefined && !permissions) {
        throw new Error(`Invalid ${profile} sandbox permission profile; update permissions in the sandbox UI.`);
    }
    return {
        state: value.state,
        writableRoot,
        denyWrite: Object.freeze([...denyWrite]),
        reason: typeof value.reason === "string" ? value.reason : "No reason was published.",
        ...(permissions ? { permissions } : {}),
    };
}
function readPermissions(value) {
    if (!value || typeof value !== "object")
        return undefined;
    const p = value;
    const credential = (v) => v === "off" || v === "read" || v === "read-write";
    const access = (v) => credential(v) || v === "write";
    if (typeof p.enabled !== "boolean" || typeof p.commands !== "boolean" ||
        typeof p.network !== "boolean" || !access(p.projectFiles) ||
        !access(p.outsideProject) || !credential(p.storedCredentials) ||
        (p.processAccess !== undefined && p.processAccess !== "off" && p.processAccess !== "read") ||
        (p.shell !== undefined && typeof p.shell !== "boolean") ||
        (p.commandTimeoutSeconds !== undefined && p.commandTimeoutSeconds !== null &&
            !isCommandTimeoutSeconds(p.commandTimeoutSeconds)))
        return undefined;
    return Object.freeze({
        enabled: p.enabled, commands: p.commands, network: p.network,
        projectFiles: p.projectFiles,
        outsideProject: p.outsideProject,
        storedCredentials: p.storedCredentials,
        ...(p.processAccess === undefined ? {} : { processAccess: p.processAccess }),
        ...(p.shell === undefined ? {} : { shell: p.shell }),
        ...(p.commandTimeoutSeconds === undefined ? {} : { commandTimeoutSeconds: p.commandTimeoutSeconds }),
    });
}
export function observeForegroundSandboxPolicy(pi) {
    const events = eventBusOf(pi);
    if (!events || mirrors.has(events))
        return;
    const mirror = { policy: undefined, listeners: new Set() };
    mirrors.set(events, mirror);
    events.on(FOREGROUND_SANDBOX_POLICY_CHANNEL, (data) => {
        try {
            const published = data && typeof data === "object" ? data : undefined;
            const hasBackground = published && Object.hasOwn(published, "background");
            const main = readPolicy(data);
            const policy = hasBackground ? readPolicy(published.background, "Background tasks") : main;
            if (hasBackground && (!main || !policy))
                throw new Error("Invalid Background tasks sandbox policy; update permissions in /harness-settings sandbox.");
            if (!policy || !main)
                return;
            const isOff = (scope) => scope.state === "disabled" || scope.state === "inactive";
            const allowsRead = (scope) => scope.permissions !== undefined &&
                (isOff(scope) || scope.permissions.processAccess === "read");
            mirror.mainConfined = !isOff(main);
            mirror.processAccess = allowsRead(main) && allowsRead(policy) ? "read" : "off";
            Object.assign(policy, { policySource: hasBackground ? "background" : "main-legacy" });
            mirror.policy = policy;
            mirror.error = undefined;
        }
        catch (error) {
            mirror.error = error;
            mirror.processAccess = "off";
        }
        for (const listener of [...mirror.listeners])
            listener(mirror.policy, mirror.error !== undefined);
    });
    events.emit(FOREGROUND_SANDBOX_POLICY_REQUEST_CHANNEL, undefined);
}
export function watchForegroundSandboxPolicy(pi, listener) {
    const events = eventBusOf(pi);
    const mirror = events ? mirrors.get(events) : undefined;
    if (!mirror)
        return () => { };
    mirror.listeners.add(listener);
    return () => { mirror.listeners.delete(listener); };
}
export function currentForegroundSandboxPolicy(pi) {
    observeForegroundSandboxPolicy(pi);
    const events = eventBusOf(pi);
    if (!events)
        return undefined;
    events.emit(FOREGROUND_SANDBOX_POLICY_REQUEST_CHANNEL, undefined);
    const mirror = mirrors.get(events);
    if (mirror?.error)
        throw mirror.error;
    return mirror?.policy;
}
export function backgroundProcessDiagnosticsAccess(pi) {
    try {
        currentForegroundSandboxPolicy(pi);
    }
    catch {
        return "off";
    }
    const events = eventBusOf(pi);
    const mirror = events ? mirrors.get(events) : undefined;
    const access = mirror?.processAccess ?? "unknown";
    return access === "read" && mirror?.mainConfined ? "confined" : access;
}
function isWithinRoot(target, root) {
    if (target === root)
        return true;
    const prefix = root.endsWith(sep) ? root : `${root}${sep}`;
    return target.startsWith(prefix);
}
export function formatSandboxNotice(plan, cwd) {
    if (!plan.confined)
        return undefined;
    const outside = plan.permissions?.outsideProject;
    if (outside === "read-write" || outside === "write")
        return undefined;
    const project = plan.permissions?.projectFiles;
    const projectWritable = project !== "off" && project !== "read";
    const roots = projectWritable ? [canonicalizePath(plan.writableRoot)] : [];
    const base = roots.length > 0
        ? `Sandboxed: writable roots ${roots.join(", ")}; paths outside (including /tmp and home caches) are read-only.`
        : "Sandboxed: writable roots none; paths outside (including /tmp and home caches) are read-only.";
    if (!cwd)
        return base;
    const resolvedCwd = canonicalizePath(cwd);
    if (roots.some((root) => isWithinRoot(resolvedCwd, root)))
        return base;
    return `${base} Note: cwd ${cwd} is read-only inside the sandbox.`;
}
export function sandboxProvenance(plan, remote = false) {
    const policy = launchPolicies.get(plan);
    const policySource = remote ? "remote" : policy?.policySource ?? (policy ? "main-legacy" : "no-publisher");
    if (remote)
        return { confinement: "unknown", policySource, policySummary: "Remote execution; local sandbox does not establish remote confinement.", changesAffectTask: false };
    if (!plan.confined)
        return { confinement: "unconfined", policySource,
            policySummary: policy ? "Sandbox disabled at launch." : "No sandbox policy publisher at launch.", changesAffectTask: false };
    const support = describeSandboxSupport();
    const p = plan.permissions;
    return { confinement: "confined", policySource, ...(support.supported ? { backend: support.backend } : {}),
        policySummary: p ? `project=${p.projectFiles}; outside=${p.outsideProject}; credentials=${p.storedCredentials}; commands=${p.commands ? "on" : "off"}; network=${p.network ? "on" : "off"}`
            : "Project write confinement with protected paths.", changesAffectTask: false };
}
export function resolveForegroundSandboxPlan(pi, remote = false, operation, tool = "bg_task_spawn") {
    const policy = currentForegroundSandboxPolicy(pi);
    if (remote && !policy?.permissions)
        return capturePlan(UNCONFINED, policy);
    try {
        const plan = planFor(policy);
        if (remote && plan.confined) {
            throw new ForegroundSandboxBlockedError(policy, !plan.permissions?.network
                ? `${policy?.policySource === "background" ? "Background tasks" : "Main"} profile disables network. SSH launches are blocked.`
                : `Structured SSH cannot apply local file and credential permissions yet. Use SSH through confined bash, or change ${policy?.policySource === "background" ? "Background tasks" : "Main"} permissions in /harness-settings sandbox.`);
        }
        return capturePlan(plan, policy);
    }
    catch (error) {
        if (error instanceof ForegroundSandboxBlockedError) {
            const resource = policy?.permissions?.enabled && !policy.permissions.commands ? "command-execution"
                : remote && policy?.permissions?.network === false ? "network-access" : "sandbox-backend";
            backgroundDiagnostics(policy)?.observe({ tool, operation, resource, basis: "policy-refusal", outcome: "denied" });
        }
        throw error;
    }
}
export function planFor(policy) {
    if (!policy)
        return UNCONFINED;
    if (policy.permissions?.enabled && !policy.permissions.commands) {
        throw new ForegroundSandboxBlockedError(policy, `${policy.policySource === "background" ? "Background tasks" : "Main"} profile disables commands. Change permissions in /harness-settings sandbox before launching background tasks.`);
    }
    if (policy.state === "inactive" || policy.state === "disabled")
        return UNCONFINED;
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
export class InvalidWorkerSandboxPolicyError extends Error {
    constructor(detail) {
        super(`Invalid worker sandbox policy: ${detail}`);
        this.name = "InvalidWorkerSandboxPolicyError";
    }
}
const FILE_ACCESS_RANK = Object.freeze({ off: 0, read: 1, write: 2, "read-write": 3 });
const CREDENTIAL_ACCESS_RANK = Object.freeze({ off: 0, read: 1, "read-write": 2 });
function readWorkerAuthority(value) {
    if (value === null || value === undefined)
        return { confined: false };
    if (typeof value !== "object" || Array.isArray(value)) {
        throw new InvalidWorkerSandboxPolicyError("the parent-captured policy must be an object.");
    }
    const raw = value;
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
    const deny = Object.freeze([...new Set(denyWrite ?? [])]);
    if (raw.permissions === undefined) {
        return { confined: true, root, denyWrite: deny };
    }
    const source = raw.permissions;
    if (!source || typeof source !== "object" || Array.isArray(source)) {
        throw new InvalidWorkerSandboxPolicyError("permissions must be an object.");
    }
    const p = source;
    if (p.enabled !== undefined && typeof p.enabled !== "boolean") {
        throw new InvalidWorkerSandboxPolicyError("permissions.enabled must be a boolean.");
    }
    if (p.enabled === false)
        return { confined: false };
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
    const permissions = {
        projectFiles: p.projectFiles,
        outsideProject: p.outsideProject,
        storedCredentials: p.storedCredentials,
        commands: p.commands,
        network: p.network,
        ...(p.shell === undefined ? {} : { shell: p.shell }),
        ...(p.commandTimeoutSeconds === undefined ? {} : { commandTimeoutSeconds: p.commandTimeoutSeconds }),
    };
    return { confined: true, root, denyWrite: deny, permissions: Object.freeze(permissions) };
}
function weakerFileAccess(a, b) {
    return FILE_ACCESS_RANK[a] <= FILE_ACCESS_RANK[b] ? a : b;
}
function weakerCredentialAccess(a, b) {
    return CREDENTIAL_ACCESS_RANK[a] <= CREDENTIAL_ACCESS_RANK[b] ? a : b;
}
function intersectPermissions(background, worker) {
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
function workerPlanPolicy(plan, reason) {
    return Object.freeze({
        state: "enabled",
        writableRoot: plan.writableRoot,
        denyWrite: Object.freeze([...plan.denyWrite]),
        reason,
        ...(plan.permissions ? { permissions: Object.freeze({ ...plan.permissions, enabled: true }) } : {}),
        policySource: "background",
    });
}
export function resolveWorkerSandboxPlan(pi, workerPolicy, operation, tool = "bg_task_spawn") {
    const background = currentForegroundSandboxPolicy(pi);
    let worker;
    try {
        worker = readWorkerAuthority(workerPolicy);
    }
    catch (error) {
        backgroundDiagnostics(background)?.observe({ tool, operation, resource: "sandbox-backend", basis: "policy-refusal", outcome: "denied" });
        throw error;
    }
    if (!worker.confined)
        return capturePlan(planFor(background), background);
    if (worker.permissions && !worker.permissions.commands) {
        const snapshot = { writableRoot: worker.root, denyWrite: worker.denyWrite, permissions: worker.permissions };
        const policy = workerPlanPolicy(snapshot, "The worker task authority disables commands.");
        backgroundDiagnostics(background)?.observe({ tool, operation, resource: "command-execution", basis: "policy-refusal", outcome: "denied" });
        throw new ForegroundSandboxBlockedError(policy, "The worker task authority disables commands. Change the Subagents permissions before launching background tasks.");
    }
    const backgroundOff = !background || background.state === "inactive" || background.state === "disabled";
    if (backgroundOff) {
        const plan = {
            confined: true,
            writableRoot: worker.root,
            denyWrite: Object.freeze([...worker.denyWrite]),
            ...(worker.permissions ? { permissions: worker.permissions } : {}),
        };
        return capturePlan(plan, workerPlanPolicy(plan, "Worker task authority applies; the Background tasks profile is off."));
    }
    try {
        const base = planFor(background);
        if (!base.confined)
            throw new Error("Worker sandbox resolution expected a confined Background tasks plan.");
        const backgroundRoot = canonicalizePath(base.writableRoot);
        if (backgroundRoot !== worker.root) {
            throw new ForegroundSandboxBlockedError(background, `Cannot intersect the Background tasks root ${JSON.stringify(backgroundRoot)} with the worker root ${JSON.stringify(worker.root)}: they confine different directories, so a correct intersection cannot be constructed. Refusing rather than dropping either side's rules.`);
        }
        if (!base.permissions || !worker.permissions) {
            throw new ForegroundSandboxBlockedError(background, `Cannot intersect the Background tasks profile with the worker task authority because ${base.permissions ? "the worker" : "the Background tasks profile"} publishes no permission levels (file access, commands, network). Refusing rather than dropping the other side's controls; update the sandbox packages or set permissions in /harness-settings sandbox.`);
        }
        const permissions = intersectPermissions(base.permissions, worker.permissions);
        const denyWrite = Object.freeze([...new Set([...base.denyWrite, ...worker.denyWrite])]);
        const plan = { confined: true, writableRoot: backgroundRoot, denyWrite, permissions };
        return capturePlan(plan, workerPlanPolicy(plan, "Worker task authority intersected with the Background tasks profile (weaker levels, ANDed switches, smallest cap, deny paths unioned)."));
    }
    catch (error) {
        if (error instanceof ForegroundSandboxBlockedError) {
            backgroundDiagnostics(background)?.observe({ tool, operation, resource: "sandbox-backend", basis: "policy-refusal", outcome: "denied" });
        }
        throw error;
    }
}
const UNLIMITED_EXECUTION = Object.freeze({ shell: true });
export function backgroundExecutionLimits(plan) {
    const permissions = launchPolicies.get(plan)?.permissions;
    if (!permissions?.enabled)
        return UNLIMITED_EXECUTION;
    const cap = isCommandTimeoutSeconds(permissions.commandTimeoutSeconds)
        ? permissions.commandTimeoutSeconds
        : undefined;
    return Object.freeze({
        shell: permissions.shell !== false,
        ...(cap === undefined ? {} : { commandTimeoutSeconds: cap }),
    });
}
export function assertBackgroundExecutionAllowed(spec, plan, options = {}) {
    const limits = backgroundExecutionLimits(plan);
    if (limits.shell)
        return;
    const launchCwd = options.cwd ?? spec.cwd ?? process.cwd();
    const detail = options.remote
        ? "Structured SSH carries a remote shell command, so it cannot run while Shell scripts is Off. Use a local shell:false argv launch, or turn Shell scripts on in /harness-settings sandbox."
        : spec.shell !== false
            ? "Background tasks profile disables shell commands. Pass shell:false with an argv for a direct executable, or turn Shell scripts on in /harness-settings sandbox."
            : isShellExecutable(spec.argv?.[0] ?? "", { ...process.env, ...spec.env }, launchCwd)
                ? "Background tasks profile disables shell commands. A direct shell executable is refused; launch the program itself with shell:false, or turn Shell scripts on in /harness-settings sandbox."
                : undefined;
    if (detail === undefined)
        return;
    const policy = launchPolicies.get(plan) ?? {
        state: "failed",
        denyWrite: [],
        reason: "The Background tasks profile disables shell commands.",
    };
    throw new ForegroundSandboxBlockedError(policy, detail);
}
export function confineCommandSpec(spec, plan, profilePath, seams = {}, onNotice = () => { }, tool = "bg_task_spawn") {
    if (!plan.confined)
        return spec;
    const { execPath, execArgs } = commandExecution(spec);
    const directOnly = spec.shell === false && plan.permissions?.shell === false;
    const target = directOnly
        ? directApplicationTarget(execPath, execArgs, { ...process.env, ...spec.env }, false)
        : { execPath, execArgs };
    mkdirSync(dirname(profilePath), { recursive: true });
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
        command = maybeBuildSandboxCommand({
            profilePath,
            policy,
            ...target,
            ...(directOnly ? { internalHelperExecutable: true } : {}),
        }, { sandboxEnabled: true, explicitSandbox: true, remedy: FOREGROUND_SANDBOX_REMEDY }, seams);
    }
    catch (error) {
        backgroundDiagnostics(plan)?.observe({ tool, operation: spec, resource: "sandbox-backend", basis: "policy-refusal", outcome: "denied" });
        throw blocked(plan, error instanceof Error ? error.message : String(error));
    }
    if (!command) {
        backgroundDiagnostics(plan)?.observe({ tool, operation: spec, resource: "sandbox-backend", basis: "policy-refusal", outcome: "denied" });
        throw blocked(plan, "no sandbox backend was applied");
    }
    for (const line of command.notices ?? [])
        onNotice(line);
    return { ...spec, ...(directOnly ? { env: { PATH: "/usr/bin:/bin", HOME: homedir() } } : {}),
        argv: [command.file, ...command.fileArgs], shell: false };
}
function blocked(plan, detail) {
    return new ForegroundSandboxBlockedError({
        state: "failed",
        policySource: launchPolicies.get(plan)?.policySource,
        writableRoot: plan.writableRoot,
        denyWrite: plan.denyWrite,
        reason: detail,
    }, detail);
}
export function clearForegroundSandboxPolicy(pi) {
    observeForegroundSandboxPolicy(pi);
    const events = eventBusOf(pi), mirror = events && mirrors.get(events);
    if (mirror) {
        mirror.policy = undefined;
        mirror.error = undefined;
        mirror.processAccess = "off";
        mirror.mainConfined = false;
    }
}
