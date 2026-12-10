// Generated fixed launch domain from packages/pi-better-sandbox/state.ts. Do not edit directly.
import { getAgentDir, getPackageDir } from "@earendil-works/pi-coding-agent";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createTaskScratch, ensureHarnessRuntimeDirectories, harnessRuntimeDirectories, runtimeCodeRoot, writableRuntimeAlias } from "./shared-task-sandbox.domain.mjs";
import { parseSandboxPermissions } from "./permissions.domain.mjs";
import { canonicalizePath, describeSandboxSupport, } from "./shared-sandbox-core.domain.mjs";
import { describeUnsafeProjectRoot, PACKAGED_DENY_WRITE_TEMPLATES, resolveDenyWriteTemplates, } from "./policy.domain.mjs";
export class ForegroundSandboxBlockedError extends Error {
    status;
    constructor(status) {
        super(`Foreground sandbox is ${status.state}; this command was blocked rather than run unconfined. ${status.reason}`);
        this.name = "ForegroundSandboxBlockedError";
        this.status = status;
    }
}
export const FOREGROUND_SANDBOX_REMEDY = "Run unconfined on purpose with /harness-settings sandbox off, or work in a session that has a backend.";
const NO_SESSION_REASON = "No session has started yet, so no canonical project root has been captured.";
export class ForegroundSandboxController {
    #seams;
    #projectRoot;
    #unsafeRootReason;
    #denyWrite = [];
    #denyTemplates = PACKAGED_DENY_WRITE_TEMPLATES;
    #defaultEnabled = false;
    #sessionOverride;
    #profileDir;
    #permissions;
    #policyProblem;
    #runtimePaths = [];
    #taskScratch;
    constructor(seams = {}) {
        this.#seams = seams;
    }
    beginSession(cwd, defaultEnabled = false) {
        const projectRoot = canonicalizePath(cwd, this.#seams);
        this.#projectRoot = projectRoot;
        this.#unsafeRootReason = describeUnsafeProjectRoot(projectRoot, this.#seams);
        this.#denyWrite = Object.freeze(this.#unsafeRootReason
            ? []
            : resolveDenyWriteTemplates(this.#denyTemplates, projectRoot, this.#seams));
        this.#defaultEnabled = defaultEnabled;
        this.#sessionOverride = undefined;
        this.#permissions = undefined;
        this.#policyProblem = undefined;
        return this.status();
    }
    enable() {
        this.#sessionOverride = true;
        return this.status();
    }
    disable() {
        this.#sessionOverride = false;
        this.#policyProblem = undefined;
        return this.status();
    }
    applyDefault(defaultEnabled) {
        this.#defaultEnabled = defaultEnabled;
        this.#sessionOverride = undefined;
        return this.status();
    }
    isUserEnabled() {
        return this.#sessionOverride ?? this.#defaultEnabled;
    }
    setPermissionSettings(settings) {
        this.#permissions = parseSandboxPermissions(settings);
        this.#policyProblem = undefined;
        this.#sessionOverride = settings.main.enabled;
        return this.status();
    }
    block(reason) {
        this.#policyProblem = reason;
        return this.status();
    }
    permissionSettings() {
        if (!this.#permissions)
            return undefined;
        return parseSandboxPermissions({
            ...this.#permissions,
            main: { ...this.#permissions.main, enabled: this.isUserEnabled() },
        });
    }
    denyWriteTemplates() {
        return this.#denyTemplates;
    }
    setDenyWriteTemplates(templates) {
        this.#denyTemplates = Object.freeze([...templates]);
        if (this.#projectRoot !== undefined && this.#unsafeRootReason === undefined) {
            this.#denyWrite = Object.freeze(resolveDenyWriteTemplates(this.#denyTemplates, this.#projectRoot, this.#seams));
        }
        return this.status();
    }
    protectRuntimePaths(paths) {
        this.#runtimePaths = Object.freeze(paths.map((path) => canonicalizePath(path, this.#seams)));
    }
    status() {
        return this.#status("main");
    }
    backgroundStatus() {
        return this.#status("background");
    }
    #status(profile) {
        const support = describeSandboxSupport(this.#seams);
        const permissions = this.#permissions?.[profile];
        const enabled = profile === "main" ? this.isUserEnabled() : permissions?.enabled ?? this.isUserEnabled();
        const base = {
            projectRoot: this.#projectRoot,
            denyWrite: this.#permissions
                ? Object.freeze([...this.#denyWrite, getAgentDir(), ...harnessRuntimeDirectories(),
                    runtimeCodeRoot(join(getPackageDir(), "dist", "index.js")),
                    dirname(fileURLToPath(import.meta.url)),
                    ...(this.#projectRoot ? [join(this.#projectRoot, ".pi")] : []), ...this.#runtimePaths])
                : this.#denyWrite,
            platform: support.platform,
            readPolicy: enabled && permissions && (permissions.projectFiles === "off" || permissions.outsideProject === "off" || permissions.storedCredentials === "off") ? "restricted" : "unrestricted",
            networkPolicy: enabled && permissions?.network === false ? "blocked" : "unrestricted",
            ...(this.#permissions ? {
                permissions: Object.freeze({ ...this.#permissions[profile], enabled }),
                subagentPermissions: Object.freeze({ ...this.#permissions.subagents }),
                subagentTools: Object.freeze({ applyPatch: this.#permissions.subagentTools.applyPatch,
                    trusted: Object.freeze(this.#permissions.subagentTools.trusted.map((tool) => Object.freeze({ ...tool }))) }),
            } : {}),
        };
        if (this.#policyProblem !== undefined) {
            return Object.freeze({ ...base, state: "failed", writableRoot: undefined,
                backend: support.supported ? support.backend : undefined,
                executable: support.supported ? support.executable : undefined,
                reason: this.#policyProblem });
        }
        if (this.#projectRoot === undefined) {
            return Object.freeze({
                ...base,
                state: "failed",
                writableRoot: undefined,
                backend: undefined,
                executable: undefined,
                reason: NO_SESSION_REASON,
            });
        }
        if (!enabled) {
            const explicitlyDisabled = profile === "background" || this.#sessionOverride === false;
            return Object.freeze({
                ...base,
                state: explicitlyDisabled ? "disabled" : "inactive",
                writableRoot: undefined,
                backend: support.supported ? support.backend : undefined,
                executable: support.supported ? support.executable : undefined,
                reason: profile === "background"
                    ? "The Background tasks sandbox is off. Change it in /harness-settings sandbox."
                    : explicitlyDisabled
                        ? "A human turned the foreground sandbox off for this session with /harness-settings sandbox off."
                        : support.supported
                            ? "The foreground sandbox is available but inactive by default. Use /harness-settings sandbox on for this session or /harness-settings sandbox default on to persist opt-in."
                            : `The foreground sandbox is inactive by default, and no backend is available: ${support.reason}`,
            });
        }
        if (this.#unsafeRootReason !== undefined) {
            return Object.freeze({ ...base, state: "failed", writableRoot: undefined,
                backend: support.supported ? support.backend : undefined,
                executable: support.supported ? support.executable : undefined,
                reason: this.#unsafeRootReason });
        }
        const projectRoot = this.#projectRoot;
        let runtimeAlias;
        try {
            runtimeAlias = permissions && [getAgentDir(), tmpdir(), getPackageDir()]
                .map((path) => writableRuntimeAlias(path, projectRoot, permissions, true)).find(Boolean);
        }
        catch (error) {
            return Object.freeze({ ...base, state: "failed", writableRoot: undefined,
                backend: support.supported ? support.backend : undefined,
                executable: support.supported ? support.executable : undefined,
                reason: `Runtime compatibility discovery failed: ${error instanceof Error ? error.message : String(error)}` });
        }
        if (runtimeAlias) {
            return Object.freeze({ ...base, state: "failed", writableRoot: undefined,
                backend: support.supported ? support.backend : undefined,
                executable: support.supported ? support.executable : undefined,
                reason: `A Pi runtime directory uses a task-writable symlink (${runtimeAlias}). Restart Pi with canonical runtime, PI_CODING_AGENT_DIR, and TMPDIR paths before enabling confinement.` });
        }
        if (!support.supported) {
            return Object.freeze({
                ...base,
                state: "unavailable",
                writableRoot: undefined,
                backend: undefined,
                executable: undefined,
                reason: `${support.reason} ${profile === "main" ? FOREGROUND_SANDBOX_REMEDY
                    : "Turn Background tasks off in /harness-settings sandbox to run unconfined, or use a session that has a backend."}`,
            });
        }
        return Object.freeze({
            ...base,
            state: "enabled",
            writableRoot: this.#projectRoot,
            backend: support.backend,
            executable: support.executable,
            reason: this.#permissions
                ? `Sandbox permissions are enforced by ${support.backend} (${support.executable}) for ${this.#projectRoot}.`
                : `Writes are confined to ${this.#projectRoot} by ${support.backend} (${support.executable}).`,
        });
    }
    requireLaunchPlan() {
        const status = this.status();
        if (status.state === "inactive" || status.state === "disabled")
            return { confined: false };
        if (status.state !== "enabled" || status.writableRoot === undefined) {
            throw new ForegroundSandboxBlockedError(status);
        }
        const profileDir = this.#profileDirectory();
        ensureHarnessRuntimeDirectories();
        this.#taskScratch ??= createTaskScratch();
        const policy = {
            writableRoot: status.writableRoot,
            denyWrite: Object.freeze([...status.denyWrite, profileDir, this.#taskScratch.anchor]),
            runtimeCompatibility: true,
            runtimeWrite: Object.freeze([this.#taskScratch.path]),
            home: (this.#seams.home ?? homedir)(),
            ...(status.permissions ? { permissions: status.permissions } : {}),
        };
        return { confined: true, policy, profilePath: this.#profilePathFor(policy) };
    }
    dispose() {
        if (this.#taskScratch) {
            rmSync(this.#taskScratch.path, { recursive: true, force: true });
            this.#taskScratch = undefined;
        }
        if (this.#profileDir === undefined)
            return;
        if (this.#seams.createProfileDir === undefined) {
            rmSync(this.#profileDir, { recursive: true, force: true });
        }
        this.#profileDir = undefined;
    }
    #profilePathFor(policy) {
        const digest = createHash("sha256")
            .update(JSON.stringify(policy))
            .digest("hex")
            .slice(0, 16);
        return join(this.#profileDirectory(), `foreground-${digest}.sb`);
    }
    #profileDirectory() {
        this.#profileDir ??= (this.#seams.createProfileDir ??
            (() => mkdtempSync(join(tmpdir(), "pi-better-sandbox-"))))();
        return this.#profileDir;
    }
}
