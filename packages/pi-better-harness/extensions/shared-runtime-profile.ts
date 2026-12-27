// Generated from packages/harness-settings/runtime-profile.ts. Do not edit directly.
import { readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { managedStartupFailure, readRuntimeModeSnapshot, resolveRuntimeMode, type EmbeddedCompatibilityRefusal, type RuntimeBackend, type RuntimeComponent, type RuntimeFailure, type RuntimeModeStatus, type RuntimeProfileStatus } from "./shared-runtime-mode.ts";
/** Live Agent Supervisor is opt-in, independently of saved scenario settings. */
export function supervisorFeatureEnabled() {
  return process.env.PI_BETTER_HARNESS_ENABLE_SUPERVISOR === "1";
}

const components = ["subagents", "backgroundTasks"] as const;
const startupTimeoutMs = 60_000;
type Modes = ReturnType<typeof readRuntimeModeSnapshot>;
export type RuntimeOwner = Readonly<{ agentDir: string; serverDir: string; instanceId: string }>;
type Managed = { status: "pending" | "not-requested" } | { status: "available"; owner: RuntimeOwner }
    | { status: "unavailable"; failure: RuntimeFailure };
type Decision = Readonly<{ managed: Managed; backends: Readonly<Partial<Record<RuntimeComponent, RuntimeBackend>>>;
    refusals?: Readonly<Partial<Record<RuntimeComponent, RuntimeFailure>>> }>;
type Participant = { client: URL; verifyState(): Promise<void> };
export type EmbeddedHost = {
    root: string; pid: number; instanceId: string; connect(onSupervisorWake?: (event: unknown) => void): EmbeddedConnection;
    stop(deferWatchCleanup?: (cleanup: () => void) => void): Promise<void>;
    hasBackgroundTask(taskId: string): boolean;
    serverVersion?: string;
    serverIdentity?: string;
    coordinationStatus?(): { protocol: number; minimumProtocol: number; storageSchema: number; operationRecordVersion: number; capabilities: readonly string[] };
    activeExecutionOwners?(): NonNullable<RuntimeProfileStatus["embedded"]>["owners"];
    capabilityActivity?(): NonNullable<RuntimeProfileStatus["embedded"]>["activity"];
    sharedSubagentRefusal?: string;
    supervisorAvailable?: boolean;
    attachSubagentRecipient?(recipient: EmbeddedSubagentRecipient): () => void;
    handoff?: {
        version: 1;
        phase: "staged" | "serving" | "retained";
        busy(): boolean;
        whenIdle(): Promise<void>;
        pauseAdmissions(): () => void;
        stageRecipient(recipient: EmbeddedSubagentRecipient): () => void;
        activate(previousInstanceId: string): void;
        taskOwner(kind: "background" | "subagent", id: string): { instanceId: string; terminal: boolean } | undefined;
        onRetirable(retire: () => void): void;
    };
};
export type EmbeddedSubagentScope = { workspace: string; sessionId: string; branchIds: readonly string[];
    /** Stable only while this scope grows by appending entries. */
    branchEpoch?: object };
export type EmbeddedSubagentGoalResult = { id: string; branchId: string; outcome: string; goalId: string; endedAt: number };
export type EmbeddedSubagentRecipient = {
    scope(): EmbeddedSubagentScope | undefined;
    /** Return false while a reserved attempt is still publishing its metadata. */
    activity?(runs: readonly { id: string; branchId: string }[], complete?: boolean,
        observation?: { workspace: string; sessionId: string; revision: string }, results?: readonly EmbeddedSubagentGoalResult[]): boolean;
    reconcile(receipt: (id: string, entryId: string, includesBranch?: (branchId: string) => boolean) =>
        "recorded" | "already-recorded" | "unconfirmed", generation?: string): void;
    enqueue(event: { id: string; label: string; status: string; claim(): boolean }): void | false | (() => void);
};
export interface EmbeddedConnection {
    ready: Promise<{ instanceId: string; capabilities?: string[]; build?: { contentId?: string } }>;
    request(type: string, params?: Record<string, unknown>, options?: { trackLaunchOutcome?: boolean }): Promise<any>;
    onChange(listener: () => void): () => void;
    subscribe(scope: Record<string, unknown>): Promise<unknown>;
    get(scope: Record<string, unknown>): Promise<any>;
    readonly snapshot?: any;
    readonly closed: boolean;
    close(): void;
}

export type VerifiedEmbeddedCandidate = {
    generation: string;
    /** Called with the current host's original startup mode and policy already selected. */
    stage(): Promise<EmbeddedHost>;
    /** Recheck the current install, Doctor decision and local evidence immediately before commit. */
    revalidate(serving: EmbeddedHost, candidate: EmbeddedHost): Promise<boolean>;
};
export type EmbeddedHandoffCause = "serving-unavailable" | "replacement-start-failed" | "replacement-incompatible"
    | "subscription-restore-failed" | "subscription-changed" | "recipient-changed" | "candidate-unverified" | "activation-failed";
export type EmbeddedHandoffResult =
    | { status: "switched" | "already-serving"; generation: string; instanceId: string }
    | { status: "deferred"; ready: Promise<void> }
    | { status: "blocked"; cause: EmbeddedHandoffCause; reason: string }
    | { status: "restart-required"; reason: string };

class EmbeddedObservation {
    private current: EmbeddedConnection;
    private off: () => void;
    private listeners = new Set<() => void>();
    private scope?: Record<string, unknown>;
    private revision = 0;
    private pending = 0;
    private disposed = false;
    private release: () => void;

    constructor(host: EmbeddedHost, release: () => void) {
        this.release = release;
        this.current = host.connect();
        this.off = this.watch(this.current);
    }

    private watch(connection: EmbeddedConnection) {
        return connection.onChange(() => { if (this.current === connection && !this.disposed) this.publish(); });
    }
    publish() { for (const listener of this.listeners) { try { listener(); } catch { /* Observers cannot own the route. */ } } }
    get closed() { return this.disposed || this.current.closed; }
    get ready() { return this.current.ready; }
    get snapshot() { return this.current.snapshot; }
    get(scope: Record<string, unknown>) { return this.current.get(scope); }
    onChange(listener: () => void) { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; }

    async subscribe(scope: Record<string, unknown>) {
        const revision = ++this.revision;
        const accepted = structuredClone(scope);
        this.pending++;
        try {
            const snapshot = await this.current.subscribe(accepted);
            if (revision === this.revision) this.scope = accepted;
            return snapshot;
        } finally { this.pending--; }
    }

    async stage(host: EmbeddedHost) {
        if (this.pending || this.closed) throw new Error("Embedded subscription changed during handoff");
        const revision = this.revision;
        const current = host.connect();
        try {
            const hello = await current.ready;
            if (hello.instanceId !== host.instanceId || !hello.capabilities?.includes("runtime-subscriptions-v1"))
                throw new Error("Embedded replacement subscription capability could not be verified");
            if (this.scope) {
                await current.subscribe(this.scope);
                // Initial subscribe can acknowledge before the index is authoritative.
                const deadline = performance.now() + 5000;
                while (current.snapshot?.status === "rebuilding" && performance.now() < deadline) {
                    await new Promise(resolve => setTimeout(resolve, 20));
                }
                if (current.snapshot?.status !== "ready") throw new Error(current.snapshot?.reason ?? "Embedded replacement snapshot unavailable");
            }
            return { valid: () => this.disposed || (revision === this.revision && !this.closed && !current.closed),
                close: () => current.close(), commit: () => {
                    if (this.disposed) { current.close(); return; }
                    const previous = this.current;
                    this.off();
                    this.current = current;
                    this.off = this.watch(current);
                    previous.close();
                } };
        } catch (error) { current.close(); throw error; }
    }

    close() {
        if (this.disposed) return;
        this.disposed = true;
        this.off();
        this.listeners.clear();
        this.release();
        this.current.close();
    }
}

const key = Symbol.for("pi-better-harness.foreground-profile.v1");
const profiles = (globalThis as typeof globalThis & { [key]?: Map<string, StartupProfile> })[key] ??= new Map();
const readJson = (path: string) => JSON.parse(readFileSync(path, "utf8"));
function canonicalRoot(agentDir: string) {
    // Pi normally creates this directory before loading extensions. A missing
    // root must not cause observational reads to create it.
    try { return realpathSync(agentDir); }
    catch { return resolve(agentDir); }
}

function failure(stage: string, error: unknown, reason: RuntimeFailure["reason"] = "outcome-unknown"): RuntimeFailure {
    return { reason, stage, message: error instanceof Error ? error.message : String(error), admission: "not-submitted" };
}

class StartupProfile {
    readonly agentDir: string;
    readonly modes: Modes;
    private readonly settingsFailure?: RuntimeFailure;
    private readonly participants = new Map<RuntimeComponent, Participant>();
    private readonly late = new Set<RuntimeComponent>();
    private readonly lateNotified = new Set<RuntimeComponent>();
    private pending?: Promise<Decision>;
    private current: Decision = { managed: { status: "pending" }, backends: {} };
    private notified = false;
    private embeddedFactory?: { generation?: string; start(): Promise<EmbeddedHost> };
    private embeddedHost?: EmbeddedHost;
    private embeddedGeneration?: string;
    private retained = new Map<string, EmbeddedHost>();
    private observations = new Set<EmbeddedObservation>();
    private subagentRecipient?: { recipient: EmbeddedSubagentRecipient; detach?: () => void };
    private switching?: Promise<EmbeddedHandoffResult>;
    private paused = false;
    private stopped = false;
    private embeddedFailure?: RuntimeFailure;
    private embeddedCompatibilityRefusal?: EmbeddedCompatibilityRefusal;

    constructor(agentDir: string) {
        this.agentDir = agentDir;
        try { this.modes = readRuntimeModeSnapshot(agentDir, readJson); }
        catch (error) {
            this.settingsFailure = failure("runtime-settings", error, "unsafe-trust-boundary");
            this.modes = { global: "auto", subagents: resolveRuntimeMode(undefined, undefined),
                backgroundTasks: resolveRuntimeMode(undefined, undefined), subagentsLegacy: false };
        }
        Object.freeze(this.modes.subagents);
        Object.freeze(this.modes.backgroundTasks);
        Object.freeze(this.modes);
    }

    join(component: RuntimeComponent, participant: Participant) {
        if (this.participants.has(component)) return;
        if (this.pending) this.late.add(component);
        else this.participants.set(component, participant);
    }

    offerEmbedded(factory: NonNullable<StartupProfile["embeddedFactory"]>) {
        if (!this.pending && !this.embeddedFactory) this.embeddedFactory = factory;
    }

    embedded() { return this.embeddedHost; }

    servingEmbedded() {
        const host = this.embeddedHost;
        return host && { generation: this.embeddedGeneration, instanceId: host.instanceId, serverIdentity: host.serverIdentity };
    }

    connectEmbeddedObservation() {
        if (!this.embeddedHost || this.stopped) throw new Error("Embedded runtime is unavailable");
        const client = new EmbeddedObservation(this.embeddedHost, () => this.observations.delete(client));
        this.observations.add(client);
        return client;
    }

    attachEmbeddedSubagentRecipient(recipient: EmbeddedSubagentRecipient) {
        this.subagentRecipient?.detach?.();
        const attachment = { recipient, detach: this.embeddedHost?.attachSubagentRecipient?.(recipient) };
        this.subagentRecipient = attachment;
        return () => {
            if (this.subagentRecipient !== attachment) return;
            attachment.detach?.();
            this.subagentRecipient = undefined;
        };
    }

    embeddedRoute(kind: "background" | "subagent", options: { admission?: boolean; taskId?: string } = {}) {
        if (this.stopped || (options.admission && this.paused)) throw new Error("not_accepted: Embedded admission is paused for handoff");
        const host = this.embeddedHost;
        if (!host || !options.taskId || !this.retained.size) return host;
        const owner = host.handoff?.taskOwner(kind, options.taskId);
        if (!owner || owner.terminal || owner.instanceId === host.instanceId) return host;
        // The selected host must still authorize the exact session and branch grant.
        return this.retained.get(owner.instanceId) ?? host;
    }

    handoffEmbedded(candidate: VerifiedEmbeddedCandidate): Promise<EmbeddedHandoffResult> {
        if (this.switching) return Promise.resolve({ status: "deferred", ready: this.switching.then(() => {}) });
        const pending = Promise.resolve().then(() => this.switchEmbedded(candidate));
        this.switching = pending;
        void pending.finally(() => { this.switching = undefined; }).catch(() => {});
        return pending;
    }

    private async switchEmbedded(candidate: VerifiedEmbeddedCandidate): Promise<EmbeddedHandoffResult> {
        await this.pending;
        const previous = this.embeddedHost;
        if (!previous || this.stopped) return { status: "blocked", cause: "serving-unavailable", reason: "No serving Embedded runtime" };
        if (previous.handoff?.version !== 1) return { status: "restart-required", reason: "Serving Embedded runtime predates handoff" };
        if (candidate.generation === this.embeddedGeneration)
            return { status: "already-serving", generation: candidate.generation, instanceId: previous.instanceId };
        if (previous.handoff.busy()) return { status: "deferred", ready: previous.handoff.whenIdle() };
        let next: EmbeddedHost | undefined;
        let committed = false;
        let resume: (() => void) | undefined;
        let cause: EmbeddedHandoffCause = "replacement-start-failed";
        const connections: Awaited<ReturnType<EmbeddedObservation["stage"]>>[] = [];
        try {
            next = await candidate.stage();
            const replacement = next.handoff;
            cause = "replacement-incompatible";
            if (replacement?.version !== 1 || replacement.phase !== "staged" || next.root !== previous.root || next.pid !== previous.pid
                || next.instanceId === previous.instanceId || Boolean(next.attachSubagentRecipient) !== Boolean(previous.attachSubagentRecipient)
                || next.supervisorAvailable !== previous.supervisorAvailable)
                throw new Error("Embedded replacement scope or capabilities differ");
            cause = "activation-failed";
            this.paused = true;
            resume = previous.handoff.pauseAdmissions();
            cause = "subscription-restore-failed";
            const restored = new Set(this.observations);
            const results = await Promise.allSettled([...restored].map(observer => observer.stage(next!)));
            for (const result of results) if (result.status === "fulfilled") connections.push(result.value);
            for (const result of results) if (result.status === "rejected") throw result.reason;
            const recipient = this.subagentRecipient;
            cause = "activation-failed";
            const detach = recipient && replacement.stageRecipient(recipient.recipient);
            cause = "candidate-unverified";
            if (!await candidate.revalidate(previous, next)) throw new Error("Embedded candidate verification is no longer current");
            cause = "subscription-changed";
            if (this.stopped || [...this.observations].some(observer => !restored.has(observer)) || connections.some(connection => !connection.valid()))
                throw new Error("Embedded subscription scope changed while staging");
            cause = "recipient-changed";
            if (recipient !== this.subagentRecipient) throw new Error("Embedded recipient changed while staging");
            cause = "activation-failed";
            if (previous.handoff.busy()) return { status: "deferred", ready: previous.handoff.whenIdle() };
            replacement.activate(previous.instanceId);
            committed = true;
            this.retained.set(previous.instanceId, previous);
            this.embeddedHost = next;
            this.embeddedGeneration = candidate.generation;
            for (const connection of connections) connection.commit();
            if (recipient) recipient.detach = detach;
            previous.handoff.onRetirable(() => {
                this.retained.delete(previous.instanceId);
                void previous.stop().catch(() => {});
            });
            for (const observer of this.observations) observer.publish();
            return { status: "switched", generation: candidate.generation, instanceId: next.instanceId };
        } catch (error) {
            return { status: "blocked", cause, reason: String(error) };
        } finally {
            this.paused = false;
            resume?.();
            if (!committed && next?.handoff?.phase === "staged") {
                for (const connection of connections) connection.close();
                await next.stop().catch(() => {});
            }
        }
    }

    async stopEmbedded(deferWatchCleanup?: (cleanup: () => void) => void) {
        this.stopped = true;
        await this.pending;
        await this.switching;
        for (const observer of this.observations) observer.close();
        await Promise.all([this.embeddedHost, ...this.retained.values()].map(host => host?.stop(deferWatchCleanup)));
    }

    start(): Promise<Decision> {
        return this.pending ??= this.initialize().then(({ managed, backends, refusals }) => {
            if (managed.status === "unavailable") Object.freeze(managed.failure);
            for (const refusal of Object.values(refusals ?? {})) Object.freeze(refusal);
            return this.current = Object.freeze({ managed: Object.freeze(managed), backends: Object.freeze(backends),
                ...(refusals && { refusals: Object.freeze(refusals) }) });
        });
    }

    private async initialize(): Promise<Decision> {
        const backends: Partial<Record<RuntimeComponent, RuntimeBackend>> = {};
        if (this.settingsFailure) return { managed: { status: "unavailable", failure: this.settingsFailure }, backends };
        let demand = components.filter(component => {
            if (!this.participants.has(component)) return false;
            if (this.modes[component].effectiveMode !== "direct") return true;
            backends[component] = "direct";
            return false;
        });
        const refusals: Partial<Record<RuntimeComponent, RuntimeFailure>> = {};
        if (this.embeddedFactory && demand.includes("backgroundTasks") && this.modes.backgroundTasks.effectiveMode === "auto") {
            try {
                this.embeddedHost = await this.embeddedFactory.start();
                this.embeddedGeneration = this.embeddedFactory.generation;
                backends.backgroundTasks = "embedded";
            } catch (error) {
                const unsupported = (error as NodeJS.ErrnoException)?.code === "EMBEDDED_UNSUPPORTED";
                const compatibility = (error as { sharedBackgroundRefusal?: EmbeddedCompatibilityRefusal })?.sharedBackgroundRefusal;
                this.embeddedCompatibilityRefusal = compatibility;
                this.embeddedFailure = failure("embedded-coordination", error, compatibility ? "unsupported-capability" : unsupported ? "infrastructure-unavailable" : "unsafe-trust-boundary");
                if (!unsupported) refusals.backgroundTasks = this.embeddedFailure;
            }
            if (backends.backgroundTasks === "embedded" || refusals.backgroundTasks) {
                demand = demand.filter(component => component !== "backgroundTasks");
                if (demand.includes("subagents") && this.modes.subagents.effectiveMode === "auto") {
                    if (this.embeddedHost?.attachSubagentRecipient) backends.subagents = "embedded";
                    else refusals.subagents = this.embeddedFailure ?? failure("embedded-subagent-coordination",
                        this.embeddedHost?.sharedSubagentRefusal ?? "Shared Subagent authority is unavailable. Use explicit Direct for live-session work.", "unsupported-capability");
                    demand = demand.filter(component => component !== "subagents");
                }
            }
        }
        const first = demand[0] && this.participants.get(demand[0]);
        if (!first) return { managed: { status: "not-requested" }, backends, refusals };

        const signal = AbortSignal.timeout(startupTimeoutMs);
        try {
            const { ensureRuntimeInBackground } = await import(first.client.href);
            const owner: RuntimeOwner = await ensureRuntimeInBackground({ agentDir: this.agentDir, signal, retain: true });
            if (owner?.agentDir !== this.agentDir || typeof owner.serverDir !== "string" || !owner.instanceId)
                throw new Error("The installed runtime client cannot verify its owner. Reinstall matching task and Server packages.");
            for (const component of demand) backends[component] = "managed";
            return { managed: { status: "available", owner: Object.freeze(owner) }, backends, refusals };
        } catch (error) {
            const unavailable = managedStartupFailure(error);
            const refusal = unavailable ?? failure("runtime-startup", signal.aborted
                ? "Managed startup exceeded 60 seconds. Inspect the existing owner with Runtime Doctor before restarting Pi." : error);
            if (unavailable && !signal.aborted) {
                await Promise.all(demand.filter(component => this.modes[component].effectiveMode === "auto").map(async component => {
                    try {
                        await this.participants.get(component)!.verifyState();
                        signal.throwIfAborted();
                        backends[component] = "direct";
                    } catch (error) {
                        refusals[component] = signal.aborted ? failure("runtime-startup", error, "cancelled")
                            : failure("shared-runtime-state", error, "unsafe-trust-boundary");
                    }
                }));
            }
            return { managed: { status: "unavailable", failure: refusal }, backends, refusals };
        }
    }

    snapshot() { return this.current; }
    restartRequired(component: RuntimeComponent) { return this.late.has(component); }

    componentUnavailable(component: RuntimeComponent): Error {
        if (this.restartRequired(component)) return new Error("This task component loaded after runtime initialization. Start a new Pi process to enable it.");
        const refusal = this.current.refusals?.[component];
        return refusal ? new Error(refusal.message) : managedUnavailable(this.current.managed);
    }

    capabilityStatus(): RuntimeProfileStatus {
        const { managed, backends } = this.current;
        const supervisor = supervisorFeatureEnabled();
        const capabilities = [
            ["Supervisor", supervisor && (managed.status === "available" || this.embeddedHost?.supervisorAvailable === true)],
            ["Supervisor recipient", supervisor && (managed.status === "available" || backends.backgroundTasks === "embedded")],
            ["Subagent launches", !!backends.subagents],
            ["Saved Subagent conversation continuation", backends.subagents === "managed" || backends.subagents === "embedded"],
            ["Workflow assignments and worker continuation", backends.subagents === "managed"],
            ["Background Tasks launches", !!backends.backgroundTasks],
            ["Durable waits and delivery watches", backends.backgroundTasks === "managed"],
        ] as const;
        return { managed: managed.status, ...(managed.status === "unavailable" && { failure: managed.failure }),
            ...(this.embeddedFactory && { embedded: { generation: this.embeddedGeneration ?? this.embeddedFactory.generation,
                pid: this.embeddedHost?.pid, instanceId: this.embeddedHost?.instanceId,
                coordination: this.embeddedHost ? "shared" : "unavailable", refusal: this.embeddedFailure,
                compatibilityRefusal: this.embeddedCompatibilityRefusal, serverVersion: this.embeddedHost?.serverVersion,
                serverIdentity: this.embeddedHost?.serverIdentity,
                contract: this.embeddedHost?.coordinationStatus?.(), owners: this.embeddedHost?.activeExecutionOwners?.(),
                activity: this.embeddedHost?.capabilityActivity?.() } as const }),
            enabled: capabilities.filter(([, enabled]) => enabled).map(([name]) => name),
            unavailable: capabilities.filter(([, enabled]) => !enabled).map(([name]) => name) };
    }

    startupNotice(component: RuntimeComponent): string | undefined {
        if (this.restartRequired(component) && !this.lateNotified.has(component)) {
            this.lateNotified.add(component);
            return this.componentUnavailable(component).message;
        }
        const refusal = this.current.refusals?.[component];
        if (refusal && !this.lateNotified.has(component)) {
            this.lateNotified.add(component);
            return `${refusal.message} Run /harness-doctor for details.`;
        }
        if (this.notified || this.current.managed.status !== "unavailable") return;
        this.notified = true;
        const local = components.filter(component => this.current.backends[component] === "direct")
            .map(component => component === "subagents" ? "Subagents" : "Background Tasks");
        const fallback = local.length ? ` ${local.join(" and ")} use Direct for eligible launches.` : "";
        return `Managed runtime unavailable (${this.current.managed.failure.stage}).${fallback} Run /harness-doctor, then start a new Pi process after repair.`;
    }

    status(component: RuntimeComponent): RuntimeModeStatus {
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

export function foregroundProfile(agentDir: string, component?: RuntimeComponent, participant?: Participant): StartupProfile {
    const root = canonicalRoot(agentDir);
    let profile = profiles.get(root);
    if (!profile) { profile = new StartupProfile(root); profiles.set(root, profile); }
    if (component && participant) profile.join(component, participant);
    return profile;
}

/** Inspect an existing decision without registering demand or reading settings. */
export function observedProfile(agentDir: string) { return profiles.get(canonicalRoot(agentDir)); }

export function isHostedRuntime(events: { emit(channel: string, data: unknown): void } | undefined) {
    let hosted = false;
    events?.emit("pi-better-runtime:hosted", { accept: () => { hosted = true; } });
    return hosted;
}

export function managedUnavailable(managed: Managed): Error {
    const reason = managed.status === "unavailable" ? managed.failure.message
        : managed.status === "pending" ? "Runtime startup is pending. Try again after initialization."
        : "Managed execution was not requested at startup. Select Managed or Auto and start a new Pi process.";
    return new Error(`Managed capability unavailable. ${reason}`);
}

/** Cancel the calling operation's wait. The process still owns its one startup. */
export async function waitForProfile(profile: StartupProfile, signal?: AbortSignal): Promise<Decision> {
    signal?.throwIfAborted();
    const pending = profile.start();
    if (!signal) return pending;
    return new Promise((resolve, reject) => {
        const abort = () => reject(signal.reason);
        signal.addEventListener("abort", abort, { once: true });
        void pending.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
    });
}

// All bundled clients share the last verified successor of a startup owner.
const successorKey = Symbol.for("pi-better-harness.verified-successors.v1");
const successors = (globalThis as typeof globalThis & { [successorKey]?: WeakMap<RuntimeOwner, string> })[successorKey] ??= new WeakMap();

export function verifyRuntimeOwner(expected: RuntimeOwner | undefined, serverDir: string, instanceId: unknown, buildId?: string) {
    if (!expected) return;
    const previous = successors.get(expected) ?? expected.instanceId;
    if (expected.serverDir === serverDir && previous === instanceId) return;
    if (expected.serverDir === serverDir && typeof instanceId === "string" && buildId) {
        try {
            const journal = readJson(join(serverDir, "activation.json"));
            const candidate = ["adopted", "ready"].includes(journal.phase) && journal.candidateOwner?.token === instanceId
                && journal.desiredBuild?.contentId === buildId && journal.runtime?.build?.contentId === buildId;
            const serving = ["staged", "prepared"].includes(journal.phase) && journal.previousOwner?.token === instanceId
                && journal.previousBuild?.contentId === buildId;
            if (journal.version === 1 && journal.agentDir === expected.agentDir && journal.serverDir === serverDir && (candidate || serving)) {
                let token = previous;
                const seen = new Set<string>();
                while (token !== journal.previousOwner?.token && /^[0-9a-f-]{36}$/i.test(token) && !seen.has(token)) {
                    seen.add(token);
                    const receipt = readJson(join(serverDir, "owner-handoffs", token));
                    if (receipt.agentDir !== expected.agentDir || receipt.serverDir !== serverDir || receipt.previous !== token) break;
                    token = receipt.successor;
                }
                if (token === journal.previousOwner?.token && typeof token === "string") {
                    successors.set(expected, instanceId);
                    return;
                }
            }
        } catch { /* Missing or incomplete handoff evidence cannot authorize a different owner. */ }
    }
    throw Object.assign(new Error("Managed runtime owner changed without a verified handoff to this connection."), { code: "RUNTIME_OWNER_CHANGED" });
}
