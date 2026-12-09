// Generated fixed launch domain from packages/pi-better-background-tasks/src/shared-runtime-profile.ts. Do not edit directly.
// Generated from packages/harness-settings/runtime-profile.ts. Do not edit directly.
import { readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { managedStartupFailure, readRuntimeModeSnapshot, resolveRuntimeMode } from "./shared-runtime-mode.domain.mjs";
const components = ["subagents", "backgroundTasks"];
const startupTimeoutMs = 60_000;
const key = Symbol.for("pi-better-harness.foreground-profile.v1");
const profiles = globalThis[key] ??= new Map();
const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));
function canonicalRoot(agentDir) {
    // Pi normally creates this directory before loading extensions. A missing
    // root must not cause observational reads to create it.
    try {
        return realpathSync(agentDir);
    }
    catch {
        return resolve(agentDir);
    }
}
function failure(stage, error, reason = "outcome-unknown") {
    return { reason, stage, message: error instanceof Error ? error.message : String(error), admission: "not-submitted" };
}
class StartupProfile {
    agentDir;
    modes;
    settingsFailure;
    participants = new Map();
    late = new Set();
    lateNotified = new Set();
    pending;
    current = { managed: { status: "pending" }, backends: {} };
    notified = false;
    embeddedFactory;
    embeddedHost;
    embeddedFailure;
    embeddedCompatibilityRefusal;
    constructor(agentDir) {
        this.agentDir = agentDir;
        try {
            this.modes = readRuntimeModeSnapshot(agentDir, readJson);
        }
        catch (error) {
            this.settingsFailure = failure("runtime-settings", error, "unsafe-trust-boundary");
            this.modes = { global: "auto", subagents: resolveRuntimeMode(undefined, undefined),
                backgroundTasks: resolveRuntimeMode(undefined, undefined), subagentsLegacy: false };
        }
        Object.freeze(this.modes.subagents);
        Object.freeze(this.modes.backgroundTasks);
        Object.freeze(this.modes);
    }
    join(component, participant) {
        if (this.participants.has(component))
            return;
        if (this.pending)
            this.late.add(component);
        else
            this.participants.set(component, participant);
    }
    offerEmbedded(factory) {
        if (!this.pending && !this.embeddedFactory)
            this.embeddedFactory = factory;
    }
    embedded() { return this.embeddedHost; }
    async stopEmbedded() { await this.pending; await this.embeddedHost?.stop(); }
    start() {
        return this.pending ??= this.initialize().then(({ managed, backends, refusals }) => {
            if (managed.status === "unavailable")
                Object.freeze(managed.failure);
            for (const refusal of Object.values(refusals ?? {}))
                Object.freeze(refusal);
            return this.current = Object.freeze({ managed: Object.freeze(managed), backends: Object.freeze(backends),
                ...(refusals && { refusals: Object.freeze(refusals) }) });
        });
    }
    async initialize() {
        const backends = {};
        if (this.settingsFailure)
            return { managed: { status: "unavailable", failure: this.settingsFailure }, backends };
        let demand = components.filter(component => {
            if (!this.participants.has(component))
                return false;
            if (this.modes[component].effectiveMode !== "direct")
                return true;
            backends[component] = "direct";
            return false;
        });
        const refusals = {};
        if (this.embeddedFactory && demand.includes("backgroundTasks") && this.modes.backgroundTasks.effectiveMode === "auto") {
            try {
                this.embeddedHost = await this.embeddedFactory.start();
                backends.backgroundTasks = "embedded";
            }
            catch (error) {
                const unsupported = error?.code === "EMBEDDED_UNSUPPORTED";
                const compatibility = error?.sharedBackgroundRefusal;
                this.embeddedCompatibilityRefusal = compatibility;
                this.embeddedFailure = failure("embedded-coordination", error, compatibility ? "unsupported-capability" : unsupported ? "infrastructure-unavailable" : "unsafe-trust-boundary");
                if (!unsupported)
                    refusals.backgroundTasks = this.embeddedFailure;
            }
            if (backends.backgroundTasks === "embedded" || refusals.backgroundTasks) {
                demand = demand.filter(component => component !== "backgroundTasks");
                if (demand.includes("subagents") && this.modes.subagents.effectiveMode === "auto") {
                    if (this.embeddedHost?.attachSubagentRecipient)
                        backends.subagents = "embedded";
                    else
                        refusals.subagents = this.embeddedFailure ?? failure("embedded-subagent-coordination", this.embeddedHost?.sharedSubagentRefusal ?? "Shared Subagent authority is unavailable. Use explicit Direct for live-session work.", "unsupported-capability");
                    demand = demand.filter(component => component !== "subagents");
                }
            }
        }
        const first = demand[0] && this.participants.get(demand[0]);
        if (!first)
            return { managed: { status: "not-requested" }, backends, refusals };
        const signal = AbortSignal.timeout(startupTimeoutMs);
        try {
            const { ensureRuntimeInBackground } = await import(first.client.href);
            const owner = await ensureRuntimeInBackground({ agentDir: this.agentDir, signal, retain: true });
            if (owner?.agentDir !== this.agentDir || typeof owner.serverDir !== "string" || !owner.instanceId)
                throw new Error("The installed runtime client cannot verify its owner. Reinstall matching task and Server packages.");
            for (const component of demand)
                backends[component] = "managed";
            return { managed: { status: "available", owner: Object.freeze(owner) }, backends, refusals };
        }
        catch (error) {
            const unavailable = managedStartupFailure(error);
            const refusal = unavailable ?? failure("runtime-startup", signal.aborted
                ? "Managed startup exceeded 60 seconds. Inspect the existing owner with Runtime Doctor before restarting Pi." : error);
            if (unavailable && !signal.aborted) {
                await Promise.all(demand.filter(component => this.modes[component].effectiveMode === "auto").map(async (component) => {
                    try {
                        await this.participants.get(component).verifyState();
                        signal.throwIfAborted();
                        backends[component] = "direct";
                    }
                    catch (error) {
                        refusals[component] = signal.aborted ? failure("runtime-startup", error, "cancelled")
                            : failure("shared-runtime-state", error, "unsafe-trust-boundary");
                    }
                }));
            }
            return { managed: { status: "unavailable", failure: refusal }, backends, refusals };
        }
    }
    snapshot() { return this.current; }
    restartRequired(component) { return this.late.has(component); }
    componentUnavailable(component) {
        if (this.restartRequired(component))
            return new Error("This task component loaded after runtime initialization. Start a new Pi process to enable it.");
        const refusal = this.current.refusals?.[component];
        return refusal ? new Error(refusal.message) : managedUnavailable(this.current.managed);
    }
    capabilityStatus() {
        const { managed, backends } = this.current;
        const capabilities = [
            ["Supervisor", managed.status === "available" || this.embeddedHost?.supervisorAvailable === true],
            ["Supervisor recipient", managed.status === "available" || backends.backgroundTasks === "embedded"],
            ["Subagent launches", !!backends.subagents],
            ["Saved Subagent conversation continuation", backends.subagents === "managed" || backends.subagents === "embedded"],
            ["Workflow assignments and worker continuation", backends.subagents === "managed"],
            ["Background Tasks launches", !!backends.backgroundTasks],
            ["Durable waits and delivery watches", backends.backgroundTasks === "managed"],
        ];
        return { managed: managed.status, ...(managed.status === "unavailable" && { failure: managed.failure }),
            ...(this.embeddedFactory && { embedded: { generation: this.embeddedFactory.generation,
                    pid: this.embeddedHost?.pid, instanceId: this.embeddedHost?.instanceId,
                    coordination: this.embeddedHost ? "shared" : "unavailable", refusal: this.embeddedFailure,
                    compatibilityRefusal: this.embeddedCompatibilityRefusal, serverVersion: this.embeddedHost?.serverVersion,
                    serverIdentity: this.embeddedHost?.serverIdentity,
                    contract: this.embeddedHost?.coordinationStatus?.(), owners: this.embeddedHost?.activeExecutionOwners?.(),
                    activity: this.embeddedHost?.capabilityActivity?.() } }),
            enabled: capabilities.filter(([, enabled]) => enabled).map(([name]) => name),
            unavailable: capabilities.filter(([, enabled]) => !enabled).map(([name]) => name) };
    }
    startupNotice(component) {
        if (this.restartRequired(component) && !this.lateNotified.has(component)) {
            this.lateNotified.add(component);
            return this.componentUnavailable(component).message;
        }
        const refusal = this.current.refusals?.[component];
        if (refusal && !this.lateNotified.has(component)) {
            this.lateNotified.add(component);
            return `${refusal.message} Run /harness-doctor for details.`;
        }
        if (this.notified || this.current.managed.status !== "unavailable")
            return;
        this.notified = true;
        const local = components.filter(component => this.current.backends[component] === "direct")
            .map(component => component === "subagents" ? "Subagents" : "Background Tasks");
        const fallback = local.length ? ` ${local.join(" and ")} use Direct for eligible launches.` : "";
        return `Managed runtime unavailable (${this.current.managed.failure.stage}).${fallback} Run /harness-doctor, then start a new Pi process after repair.`;
    }
    status(component) {
        const { managed, backends } = this.current;
        const backend = backends[component];
        const startupFailure = managed.status === "unavailable" ? managed.failure : undefined;
        const refusal = this.current.refusals?.[component];
        return { version: 1, component, ...this.modes[component], backend,
            ...(this.restartRequired(component) && { restartRequired: true }),
            backends: { managed: { supported: true, availability: managed.status === "available" ? { status: "available" }
                        : startupFailure ? { status: "unavailable", failure: startupFailure } : { status: "untested" } },
                ...(this.embeddedFactory && { embedded: { supported: true,
                        availability: backend === "embedded" ? { status: "available" } : refusal && this.modes[component].effectiveMode === "auto" ?
                            { status: "unavailable", failure: refusal } : { status: "untested" } } }),
                direct: { supported: true, availability: refusal?.stage === "shared-runtime-state" ? { status: "unavailable", failure: refusal } : { status: "untested" } } },
            ...(backend === "direct" && this.modes[component].effectiveMode === "auto" && startupFailure && { fallback: startupFailure }) };
    }
}
export function foregroundProfile(agentDir, component, participant) {
    const root = canonicalRoot(agentDir);
    let profile = profiles.get(root);
    if (!profile) {
        profile = new StartupProfile(root);
        profiles.set(root, profile);
    }
    if (component && participant)
        profile.join(component, participant);
    return profile;
}
/** Inspect an existing decision without registering demand or reading settings. */
export function observedProfile(agentDir) { return profiles.get(canonicalRoot(agentDir)); }
export function isHostedRuntime(events) {
    let hosted = false;
    events?.emit("pi-better-runtime:hosted", { accept: () => { hosted = true; } });
    return hosted;
}
export function managedUnavailable(managed) {
    const reason = managed.status === "unavailable" ? managed.failure.message
        : managed.status === "pending" ? "Runtime startup is pending. Try again after initialization."
            : "Managed execution was not requested at startup. Select Managed or Auto and start a new Pi process.";
    return new Error(`Managed capability unavailable. ${reason}`);
}
/** Cancel the calling operation's wait. The process still owns its one startup. */
export async function waitForProfile(profile, signal) {
    signal?.throwIfAborted();
    const pending = profile.start();
    if (!signal)
        return pending;
    return new Promise((resolve, reject) => {
        const abort = () => reject(signal.reason);
        signal.addEventListener("abort", abort, { once: true });
        void pending.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
    });
}
// All bundled clients share the last verified successor of a startup owner.
const successorKey = Symbol.for("pi-better-harness.verified-successors.v1");
const successors = globalThis[successorKey] ??= new WeakMap();
export function verifyRuntimeOwner(expected, serverDir, instanceId, buildId) {
    if (!expected)
        return;
    const previous = successors.get(expected) ?? expected.instanceId;
    if (expected.serverDir === serverDir && previous === instanceId)
        return;
    if (expected.serverDir === serverDir && typeof instanceId === "string" && buildId) {
        try {
            const journal = readJson(join(serverDir, "activation.json"));
            const candidate = ["adopted", "ready"].includes(journal.phase) && journal.candidateOwner?.token === instanceId
                && journal.desiredBuild?.contentId === buildId && journal.runtime?.build?.contentId === buildId;
            const serving = ["staged", "prepared"].includes(journal.phase) && journal.previousOwner?.token === instanceId
                && journal.previousBuild?.contentId === buildId;
            if (journal.version === 1 && journal.agentDir === expected.agentDir && journal.serverDir === serverDir && (candidate || serving)) {
                let token = previous;
                const seen = new Set();
                while (token !== journal.previousOwner?.token && /^[0-9a-f-]{36}$/i.test(token) && !seen.has(token)) {
                    seen.add(token);
                    const receipt = readJson(join(serverDir, "owner-handoffs", token));
                    if (receipt.agentDir !== expected.agentDir || receipt.serverDir !== serverDir || receipt.previous !== token)
                        break;
                    token = receipt.successor;
                }
                if (token === journal.previousOwner?.token && typeof token === "string") {
                    successors.set(expected, instanceId);
                    return;
                }
            }
        }
        catch { /* Missing or incomplete handoff evidence cannot authorize a different owner. */ }
    }
    throw Object.assign(new Error("Managed runtime owner changed without a verified handoff to this connection."), { code: "RUNTIME_OWNER_CHANGED" });
}
