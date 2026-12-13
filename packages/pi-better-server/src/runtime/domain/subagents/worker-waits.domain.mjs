// Generated fixed launch domain from packages/pi-better-subagents/worker-waits.ts. Do not edit directly.
import { randomUUID } from "node:crypto";
import { managedWorkerBridge } from "./managed-worker-bridge.domain.mjs";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { OPERATIONS_ATTEMPT_ID_ENV, OPERATIONS_CHILD_ID_ENV, OPERATIONS_DEADLINE_AT_ENV, OPERATIONS_CONVERSATION_ID_ENV, OPERATIONS_ENABLED_ENV, OPERATIONS_ENDPOINT_ENV, OPERATIONS_RUN_ID_ENV, OPERATIONS_TOKEN_ENV, OPERATIONS_WRITER_LEASE_ID_ENV, WAIT_OPERATIONS_TOOL, assertWaitToolDependencies, createToolDescriptor, extractResultTaskIds, normalizeWaitForOperationsResult, normalizeToolDescriptors, OperationBridgeError, } from "./operation-bridge-types.domain.mjs";
import { createOperationBridgeHost, } from "./worker-operations-host.domain.mjs";
import { captureParkCheckpoint, verifyParkCheckpoint } from "./park-checkpoint.domain.mjs";
import { findSavedConversation, readConversationLease } from "./continuation.domain.mjs";
import { commitAssignmentTerminal, readOutcome, coordinatorPath } from "./assignment-outcomes.domain.mjs";
import { openStore } from "./shared-operation-coordinator/index.domain.mjs";
import { recordAssignmentReport, recordAssignmentReportRejection } from "./assignment-report.domain.mjs";
import { currentSandboxPermissions } from "./permission-policy.domain.mjs";
import { effectiveStatus, isPendingPark, listParkRecordCandidates, scanParkRecords, listPendingParkedRuns, readMeta, readParkRecord, processStartToken, updateParkRecord, writeParkRecord, writeMeta, } from "./registry.domain.mjs";
import { processExists } from "./spawn.domain.mjs";
import { realProcessProbe } from "./health.domain.mjs";
import { stopRun } from "./stop.domain.mjs";
import { assertObservationStorage, pendingObservations, retainObservation, resolveObservation } from "./outage-observations.domain.mjs";
export const OBSERVED_WAITS_SERVICE_CHANNEL = "pi-better-background-tasks:observed-waits-service";
export const OBSERVED_WAITS_SERVICE_REQUEST_CHANNEL = "pi-better-background-tasks:observed-waits-service-request";
export const OBSERVED_WAITS_SERVICE_VERSION = 2;
export const WORKER_OPERATIONS_RPC_CHANNEL = "pi-better-background-tasks:observed-waits";
export const WORKER_OPERATIONS_RPC_VERSION = 1;
export class WorkerOperationsRefusal extends Error {
    code;
    constructor(code, message) {
        super(message);
        this.name = "WorkerOperationsRefusal";
        this.code = code;
    }
}
export class WorkerOperationsUnavailable extends Error {
    constructor(message) {
        super(message);
        this.name = "WorkerOperationsUnavailable";
    }
}
export function createWorkerOperationsRpc(pi, options = {}) {
    const budgetFor = (override) => Math.max(50, Math.min(120_000, override ?? options.timeoutMs ?? 30_000));
    const call = (method, params, overrideMs) => {
        const bus = serviceBusOf(pi);
        if (!bus) {
            return Promise.reject(new WorkerOperationsUnavailable("This Pi runtime exposes no extension event bus, so worker operations are unavailable."));
        }
        const budget = budgetFor(overrideMs);
        return new Promise((resolve, reject) => {
            let settled = false;
            const finish = (action) => {
                if (settled)
                    return;
                settled = true;
                clearTimeout(timer);
                action();
            };
            const timer = setTimeout(() => {
                finish(() => reject(new WorkerOperationsUnavailable(`The Background observed-waits host did not answer ${method} within ${budget} ms. No wait, checkpoint or resume was recorded.`)));
            }, budget);
            timer.unref?.();
            const request = {
                version: WORKER_OPERATIONS_RPC_VERSION,
                id: `ow_${randomUUID()}`,
                method,
                params,
                reply: (reply) => {
                    if (!reply || typeof reply !== "object") {
                        finish(() => reject(new WorkerOperationsUnavailable("The observed-waits host returned a malformed reply.")));
                        return;
                    }
                    const value = reply;
                    if (value.ok === true) {
                        finish(() => resolve(value.value && typeof value.value === "object" ? value.value : {}));
                        return;
                    }
                    finish(() => reject(new WorkerOperationsRefusal(typeof value.code === "string" ? value.code : "refused", typeof value.reason === "string" && value.reason ? value.reason : "The observed-waits host refused the request.")));
                },
            };
            try {
                bus.emit(WORKER_OPERATIONS_RPC_CHANNEL, request);
            }
            catch (error) {
                finish(() => reject(new WorkerOperationsUnavailable(`The observed-waits request failed: ${error instanceof Error ? error.message : String(error)}`)));
            }
        });
    };
    return { call };
}
export const OPERATION_RESUME_ADMISSION_EVENT = "pi-better-goal:operation-resume-admission";
const serviceMirrors = new WeakMap();
function serviceBusOf(pi) {
    const events = pi?.events;
    if (!events || typeof events !== "object")
        return undefined;
    const candidate = events;
    if (typeof candidate.on !== "function" || typeof candidate.emit !== "function")
        return undefined;
    return candidate;
}
function isPublishedService(value) {
    if (!value || typeof value !== "object")
        return false;
    const candidate = value;
    return candidate.version === OBSERVED_WAITS_SERVICE_VERSION
        && candidate.available === true
        && typeof candidate.launchForWorker === "function"
        && typeof candidate.statusForWorker === "function"
        && typeof candidate.logForWorker === "function"
        && typeof candidate.registerWorkerWait === "function"
        && typeof candidate.checkpointWorkerWait === "function"
        && typeof candidate.failWorkerPark === "function"
        && typeof candidate.acknowledgeForWorker === "function"
        && typeof candidate.listWorkerWaits === "function"
        && typeof candidate.cancelWorkerWait === "function"
        && typeof candidate.ownsTask === "function"
        && typeof candidate.registerContinuationAdapter === "function"
        && (candidate.holdFailedResumeForWorker === undefined || typeof candidate.holdFailedResumeForWorker === "function");
}
function mirrorOf(pi) {
    const bus = serviceBusOf(pi);
    if (!bus)
        return undefined;
    let mirror = serviceMirrors.get(bus);
    if (!mirror) {
        mirror = {};
        serviceMirrors.set(bus, mirror);
        bus.on(OBSERVED_WAITS_SERVICE_CHANNEL, (data) => {
            const current = serviceMirrors.get(bus);
            if (!current)
                return;
            if (data && typeof data === "object" && data.version !== OBSERVED_WAITS_SERVICE_VERSION) {
                current.service = undefined;
                current.reason = "The Background host does not support observed-waits service v2 assignment continuation";
                return;
            }
            if (isPublishedService(data)) {
                current.service = data;
                current.reason = undefined;
                return;
            }
            if (data && typeof data === "object"
                && data.version === OBSERVED_WAITS_SERVICE_VERSION
                && data.available === false) {
                current.service = undefined;
                const reason = data.reason;
                current.reason = typeof reason === "string" ? reason : "the Background operation host is unavailable";
            }
        });
    }
    return { mirror, bus };
}
export function getWorkerOperationService(pi) {
    const resolved = mirrorOf(pi);
    if (!resolved)
        return undefined;
    try {
        resolved.bus.emit(OBSERVED_WAITS_SERVICE_REQUEST_CHANNEL, { version: OBSERVED_WAITS_SERVICE_VERSION });
    }
    catch {
        return undefined;
    }
    return resolved.mirror.service;
}
export function workerOperationsUnavailableReason(pi) {
    const resolved = mirrorOf(pi);
    if (!resolved)
        return "this Pi runtime exposes no extension event bus";
    if (!resolved.mirror.service) {
        try {
            resolved.bus.emit(OBSERVED_WAITS_SERVICE_REQUEST_CHANNEL, { version: OBSERVED_WAITS_SERVICE_VERSION });
        }
        catch { }
    }
    return resolved.mirror.reason;
}
export function captureWorkerPolicy(input) {
    const sandbox = input.sandbox && input.taskPolicy
        ? {
            root: input.taskPolicy.root,
            ...(input.taskPolicy.permissions ? { permissions: input.taskPolicy.permissions } : {}),
            ...(input.taskPolicy.denyWrite ? { denyWrite: [...input.taskPolicy.denyWrite] } : {}),
        }
        : null;
    return {
        version: 1,
        mandatoryPermissions: input.mandatoryPermissions === true,
        sandbox,
        tools: [...input.tools],
        clean: input.clean,
        deadlineAt: input.deadlineAt ?? null,
        authorityReference: input.authorityReference,
        workspace: input.workspace,
    };
}
export function assertAssignmentPermissionScope(captured, current, allowNarrowing = false) {
    if (!captured)
        throw new PreSpawnResumeError("Captured assignment permissions are missing");
    const requiresAuthority = captured.mandatoryPermissions === true
        || (captured.mandatoryPermissions === undefined && captured.sandbox !== null);
    if (requiresAuthority && !current.mandatoryPermissions) {
        throw new PreSpawnResumeError("Expected mandatory permission authority is unavailable");
    }
    const normalize = (value) => {
        if (Array.isArray(value))
            return value.map(normalize);
        if (value && typeof value === "object")
            return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, entry]) => [key, normalize(entry)]));
        return value;
    };
    const oldSandbox = captured.sandbox;
    const newSandbox = current.sandbox;
    if (oldSandbox?.denyWrite?.some((path) => !newSandbox?.denyWrite?.includes(path))) {
        throw new PreSpawnResumeError("Current permissions would remove captured assignment protected paths");
    }
    if (allowNarrowing && oldSandbox && newSandbox && oldSandbox.root === newSandbox.root && oldSandbox.permissions && newSandbox.permissions) {
        const old = oldSandbox.permissions, next = newSandbox.permissions;
        const access = ["off", "read", "write", "read-write"];
        const files = ["projectFiles", "outsideProject", "storedCredentials"].every(key => access.includes(next[key]) && access.indexOf(next[key]) <= access.indexOf(old[key]));
        const commands = (!next.commands || old.commands) && (!next.network || old.network)
            && (next.shell === false || old.shell !== false);
        const oldCap = old.commandTimeoutSeconds ?? Infinity, nextCap = next.commandTimeoutSeconds ?? Infinity;
        if (files && commands && nextCap <= oldCap)
            return;
    }
    const authority = (sandbox) => sandbox ? { root: sandbox.root, permissions: sandbox.permissions } : null;
    if (JSON.stringify(normalize(authority(oldSandbox))) !== JSON.stringify(normalize(authority(newSandbox)))) {
        throw new PreSpawnResumeError("Current permissions would change the captured assignment scope");
    }
}
export const DEFAULT_WORKER_BRIDGE_TOOLS = [
    "bg_task_spawn",
    "bg_task_watch",
    "bg_task_status",
    "bg_task_log",
    WAIT_OPERATIONS_TOOL,
    "acknowledge_operation_result",
];
export function planWorkerBridgeTools(input) {
    const excluded = new Set(input.excluded.map((name) => name.trim()).filter(Boolean));
    const allow = new Set(input.allow.map((name) => name.trim()).filter(Boolean));
    const withheld = [];
    const tools = [];
    for (const name of DEFAULT_WORKER_BRIDGE_TOOLS) {
        if (excluded.has(name)) {
            withheld.push({ name, reason: "excluded by the launch's exclude_tools" });
            continue;
        }
        if (input.clean) {
            withheld.push({ name, reason: "clean mode disables ambient operation capabilities" });
            continue;
        }
        if (input.explicitTools && !allow.has(name)) {
            withheld.push({ name, reason: "not in the launch's explicit tools list" });
            continue;
        }
        const backgroundTool = name !== WAIT_OPERATIONS_TOOL && name !== "acknowledge_operation_result";
        if (backgroundTool && input.productionSchemas && !input.productionSchemas.has(name)) {
            withheld.push({ name, reason: "the parent Background extension publishes no production schema for this tool" });
            continue;
        }
        tools.push(name);
    }
    if (tools.includes(WAIT_OPERATIONS_TOOL)
        && (!tools.includes("acknowledge_operation_result") || !tools.some(name => name === "bg_task_status" || name === "bg_task_log"))
        && !(input.explicitTools && allow.has(WAIT_OPERATIONS_TOOL))) {
        tools.splice(tools.indexOf(WAIT_OPERATIONS_TOOL), 1);
        withheld.push({ name: WAIT_OPERATIONS_TOOL, reason: "the authorized tools cannot read and acknowledge terminal evidence" });
    }
    const has = (name) => tools.includes(name);
    const capabilities = {
        background: { spawn: has("bg_task_spawn"), watch: has("bg_task_watch"), status: has("bg_task_status"), log: has("bg_task_log") },
        wait: has(WAIT_OPERATIONS_TOOL), acknowledge: has("acknowledge_operation_result"), parking: has(WAIT_OPERATIONS_TOOL),
    };
    assertWaitToolDependencies(capabilities, tools);
    return {
        tools,
        withheld,
        capabilities,
    };
}
export function resolveProductionSchemas(pi, names = DEFAULT_WORKER_BRIDGE_TOOLS) {
    const inventory = pi.getAllTools?.() ?? [];
    const schemas = new Map();
    const missing = [];
    for (const name of names) {
        if (name === WAIT_OPERATIONS_TOOL || name === "acknowledge_operation_result") {
            schemas.set(name, createToolDescriptor(name));
            continue;
        }
        const tool = inventory.find((entry) => entry?.name === name);
        if (!tool || !tool.parameters || typeof tool.parameters !== "object") {
            missing.push(name);
            continue;
        }
        schemas.set(name, {
            name,
            label: tool.label && typeof tool.label === "string" ? tool.label : createToolDescriptor(name).label,
            description: typeof tool.description === "string" && tool.description ? tool.description : createToolDescriptor(name).description,
            parameters: tool.parameters,
        });
    }
    return { schemas, missing };
}
function canonical(path) {
    try {
        return realpathSync.native(path);
    }
    catch {
        return path;
    }
}
export const recipeCheckpointEvidenceValidator = (input) => {
    const meta = readMeta(input.runId);
    const recipe = meta?.recipe;
    if (!recipe) {
        throw new Error(`Cannot verify a park checkpoint for ${input.runId}: its trusted launch recipe is missing.`);
    }
    if (recipe.sessionId !== input.conversationId) {
        throw new Error(`Cannot verify a park checkpoint for ${input.runId}: the launch recipe belongs to conversation ${recipe.sessionId}, not ${input.conversationId}.`);
    }
    if (canonical(recipe.cwd) !== canonical(input.workspace)) {
        throw new Error(`Cannot verify a park checkpoint for ${input.runId}: the launch recipe belongs to workspace ${recipe.cwd}, not ${input.workspace}.`);
    }
    const lookup = findSavedConversation({
        sessionDir: recipe.sessionDir,
        sessionId: recipe.sessionId,
        expectedCwd: recipe.cwd,
    });
    switch (lookup.kind) {
        case "ok":
            break;
        case "missing":
            throw new Error(`Cannot verify a park checkpoint for ${input.runId}: its saved conversation is gone.`);
        case "ambiguous":
            throw new Error(`Cannot verify a park checkpoint for ${input.runId}: its saved conversation is ambiguous (${lookup.paths.length} files).`);
        case "invalid":
        case "mismatch":
            throw new Error(`Cannot verify a park checkpoint for ${input.runId}: ${lookup.detail}`);
    }
    if (canonical(lookup.conversation.path) !== canonical(input.evidence.sessionFile)) {
        throw new Error(`Cannot verify a park checkpoint for ${input.runId}: the evidence names ${input.evidence.sessionFile}, not this conversation's saved session ${lookup.conversation.path}.`);
    }
    if (input.evidence.sessionId !== recipe.sessionId) {
        throw new Error(`Cannot verify a park checkpoint for ${input.runId}: the evidence names another session id.`);
    }
    const captured = captureParkCheckpoint({
        sessionId: recipe.sessionId,
        sessionFile: lookup.conversation.path,
        toolCallId: input.evidence.toolCallId,
        waitId: input.waitId,
        generation: input.generation,
    });
    verifyParkCheckpoint(captured);
    if (captured.prefixSha256 !== input.evidence.prefixSha256
        || captured.prefixBytes !== input.evidence.prefixBytes
        || captured.entryId !== input.evidence.entryId) {
        throw new Error(`Cannot verify a park checkpoint for ${input.runId}: the reported evidence does not describe the persisted session.`);
    }
    return captured;
};
export class WorkerOperationsHostUnavailable extends Error {
    constructor(reason) {
        super(reason);
        this.name = "WorkerOperationsHostUnavailable";
    }
}
function scopeOf(registration) {
    return {
        runId: registration.runId,
        conversationId: registration.conversationId,
        ...(registration.assignment && registration.attemptId ? { assignmentAttemptId: registration.attemptId } : {}),
        workspace: registration.workspace,
        authorityReference: registration.authorityReference,
        branchId: registration.branchId ?? null,
        goalId: registration.goalId ?? null,
    };
}
export function createWorkerOperationsHost(options) {
    const durable = options.managedRoot ? managedWorkerBridge(options.managedRoot) : undefined;
    const created = {};
    const hosting = {};
    const starting = {};
    const capability = { available: false };
    const runs = new Map();
    const waitNotes = new Map();
    const rpc = options.rpc ?? createWorkerOperationsRpc(options.pi);
    const validate = options.checkpointEvidenceValidator ?? recipeCheckpointEvidenceValidator;
    const ensureHost = async () => {
        if (created.host)
            return created.host;
        if (!hosting.promise) {
            const factory = options.hostFactory ?? createOperationBridgeHost;
            hosting.promise = factory({
                ...(durable ? { socketPath: durable.socketPath, pipeName: durable.pipeName } : {}),
                ...(options.logger ? { logger: options.logger } : {}),
                ...(options.now ? { now: options.now } : {}),
            }).then((host) => { created.host = host; return host; })
                .finally(() => { hosting.promise = undefined; });
        }
        return hosting.promise;
    };
    const start = async () => {
        if (starting.promise)
            return starting.promise;
        starting.promise = (async () => {
            const service = getWorkerOperationService(options.pi);
            if (!service) {
                capability.available = false;
                return false;
            }
            await ensureHost();
            capability.service = service;
            capability.available = true;
            for (const registration of durable?.restore() ?? [])
                await register(registration);
            return true;
        })();
        return starting.promise;
    };
    const requireService = () => {
        if (!capability.service) {
            throw new WorkerOperationsHostUnavailable("The Background observed-waits service is not available, so this worker cannot be given supervised operation tools or parking. Install pi-better-background-tasks, or launch without them.");
        }
        return capability.service;
    };
    const register = async (registration) => {
        assertWaitToolDependencies(registration.capabilities, registration.tools);
        const supervised = registration.tools.some((name) => name !== "report_assignment_result");
        if (supervised && !capability.available) {
            const ready = await start();
            if (!ready)
                throw new WorkerOperationsHostUnavailable(workerOperationsUnavailableReason(options.pi) ?? "The Background observed-waits service is not available.");
        }
        const service = supervised ? requireService() : undefined;
        const host = await ensureHost();
        const scope = scopeOf(registration);
        runs.set(registration.runId, scope);
        const owner = {
            kind: "worker-conversation",
            sessionId: registration.conversationId,
            workspace: registration.workspace,
            branchId: registration.branchId ?? null,
            goalId: registration.goalId ?? null,
        };
        const registered = supervised ? await rpc.call("register-run", {
            runId: registration.runId,
            conversationId: registration.conversationId,
            attemptId: registration.attemptId,
            workspace: registration.workspace,
            authorityReference: registration.authorityReference,
            policy: registration.policy,
            tools: [...registration.tools],
            capabilities: registration.capabilities,
            assignmentOutcomesVersion: 1,
            assignmentTaskOwnership: registration.assignment !== undefined,
            owner,
            ...(registration.writerLeaseId ? { writerLeaseId: registration.writerLeaseId } : {}),
        }) : { assignmentOutcomesVersion: 1 };
        const missingOwnership = supervised && registration.assignment !== undefined && registered.assignmentTaskOwnership !== true;
        if (registered.assignmentOutcomesVersion !== 1 || missingOwnership) {
            runs.delete(registration.runId);
            try {
                await rpc.call("release-run", { runId: registration.runId, reason: "assignment outcome capability mismatch" });
            }
            catch { }
            throw new WorkerOperationsRefusal("service-unavailable", missingOwnership
                ? "Background host did not acknowledge assignment task ownership; upgrade the standalone packages together."
                : "Background host does not support durable assignment outcomes v1; upgrade the standalone packages together.");
        }
        const ownsTask = (taskId) => {
            try {
                return service?.ownsTask(scope, taskId) ?? false;
            }
            catch {
                return false;
            }
        };
        const handlers = {};
        let onToolRejected;
        if (registration.capabilities.reportAssignment && registration.assignment) {
            const assertReportAuthority = (context) => {
                const live = host.getRun(registration.runId);
                const meta = readMeta(registration.runId);
                if (!live || live.revoked || live.tokenGeneration !== context.tokenGeneration || context.signal.aborted
                    || !runs.has(registration.runId) || !meta || meta.status !== "running" || meta.park
                    || meta.sessionId !== registration.conversationId
                    || JSON.stringify(meta.assignment) !== JSON.stringify(registration.assignment) || readOutcome(meta))
                    throw new Error("Assignment report writer is no longer authoritative.");
                if (!processExists(meta.pid) || (meta.pidStartTime && processStartToken(meta.pid) !== meta.pidStartTime))
                    throw new Error("Assignment report writer has exited or changed identity.");
                if (registration.writerLeaseId) {
                    const lease = readConversationLease(registration.conversationId);
                    if (!lease || lease.attemptId !== meta.id || lease.token !== registration.writerLeaseId)
                        throw new Error("Assignment report writer lease changed.");
                }
                if (meta.operations?.resumeLaunchToken) {
                    const store = openStore({ path: coordinatorPath() });
                    try {
                        const claims = store.listResumeClaims({ state: "published" });
                        if (!claims.some((c) => {
                            const wait = store.getWait({ waitId: c.waitId, generation: c.generation });
                            return c.attemptId === meta.id && c.launchToken === meta.operations.resumeLaunchToken
                                && wait && wait.cancelEpoch === c.cancelEpoch && !["cancelled", "held"].includes(wait.phase);
                        }))
                            throw new Error("Assignment resume writer fence changed.");
                    }
                    finally {
                        store.close();
                    }
                }
                return meta;
            };
            handlers.report_assignment_result = async (params, context) => {
                let permissions;
                try {
                    permissions = currentSandboxPermissions(options.pi);
                }
                catch (error) {
                    recordAssignmentReportRejection(reasonOf(error), () => assertReportAuthority(context));
                    throw error;
                }
                return recordAssignmentReport(registration.runId, params, () => assertReportAuthority(context), permissions);
            };
            onToolRejected = (error, context) => {
                if (context.tool === "report_assignment_result")
                    recordAssignmentReportRejection(error.message, () => assertReportAuthority(context));
            };
        }
        const execute = (tool, params) => rpc.call("execute-tool", {
            runId: registration.runId,
            conversationId: registration.conversationId,
            tool,
            params,
        });
        if (registration.capabilities.background.spawn) {
            handlers.bg_task_spawn = async (params) => execute("bg_task_spawn", params);
        }
        if (registration.capabilities.background.watch) {
            handlers.bg_task_watch = async (params) => execute("bg_task_watch", params);
        }
        if (registration.capabilities.background.status) {
            handlers.bg_task_status = async (params) => execute("bg_task_status", params);
        }
        if (registration.capabilities.background.log) {
            handlers.bg_task_log = async (params) => execute("bg_task_log", params);
        }
        if (registration.capabilities.wait && registration.capabilities.parking) {
            handlers.wait_for_operations = async (params) => {
                const taskIds = Array.isArray(params.task_ids)
                    ? params.task_ids.filter((value) => typeof value === "string")
                    : [];
                if (taskIds.length === 0) {
                    throw new WorkerOperationsRefusal("task-invalid", "wait_for_operations needs at least one task id");
                }
                const note = typeof params.continuation_note === "string" ? params.continuation_note : "";
                if (!note) {
                    throw new WorkerOperationsRefusal("task-invalid", "wait_for_operations needs a continuation note");
                }
                const view = await rpc.call("wait-admission", {
                    runId: registration.runId,
                    conversationId: registration.conversationId,
                    taskIds,
                    continuationNote: note,
                    attemptId: registration.attemptId,
                    owner,
                });
                if (!view.park) {
                    throw new WorkerOperationsRefusal("wait-invalid", "the Background host did not register a park wait for this worker");
                }
                waitNotes.set(`${view.waitId}:${view.generation}`, note);
                const normalized = normalizeWaitForOperationsResult({ ...view, park: true, taskIds: view.taskIds.length ? view.taskIds : taskIds });
                if (!normalized.ok) {
                    throw new WorkerOperationsRefusal("wait-invalid", `wait admission returned an invalid result: ${normalized.message}`);
                }
                return { ...view, ...normalized.result, park: true };
            };
        }
        if (registration.capabilities.acknowledge) {
            handlers.acknowledge_operation_result = async (params) => {
                const waitId = typeof params.wait_id === "string" ? params.wait_id : "";
                const generation = typeof params.generation === "number" ? params.generation : 0;
                const disposition = params.disposition;
                if (!waitId || !generation || typeof disposition !== "string" || !["continue", "blocked", "assignment-complete"].includes(disposition)) {
                    throw new WorkerOperationsRefusal("schema-invalid", "acknowledge_operation_result needs wait_id, generation and a disposition");
                }
                const view = await rpc.call("acknowledge", {
                    runId: registration.runId,
                    conversationId: registration.conversationId,
                    waitId,
                    generation,
                    terminalRevisions: params.terminal_revisions,
                    disposition: disposition,
                    note: typeof params.note === "string" ? params.note : "",
                    owner,
                });
                const parked = await parkedWaitByGeneration(waitId, generation);
                if (parked)
                    updateParkRecord(parked.runId, { phase: "consumed" });
                return view;
            };
        }
        if (registration.capabilities.parking) {
            handlers.checkpoint = async (params) => {
                const waitId = typeof params.wait_id === "string" ? params.wait_id : "";
                const generation = typeof params.generation === "number" ? params.generation : 0;
                const evidence = params.evidence;
                if (!waitId || !generation || !evidence || typeof evidence !== "object") {
                    throw new WorkerOperationsRefusal("checkpoint-invalid", "checkpoint needs wait_id, generation and evidence");
                }
                let captured;
                try {
                    captured = await validate({
                        runId: registration.runId,
                        conversationId: registration.conversationId,
                        waitId,
                        generation,
                        evidence,
                        workspace: registration.workspace,
                    });
                }
                catch (error) {
                    throw new OperationBridgeError("checkpoint-invalid", reasonOf(error));
                }
                const note = waitNotes.get(`${waitId}:${generation}`);
                assertObservationStorage();
                const at = options.now?.() ?? Date.now();
                const staged = await rpc.call("checkpoint", {
                    runId: registration.runId,
                    conversationId: registration.conversationId,
                    waitId,
                    generation,
                    toolCallId: captured.toolCallId,
                    attemptId: registration.attemptId,
                    evidence: captured,
                });
                if (staged.phase !== "parking" && staged.staged !== true) {
                    throw new WorkerOperationsRefusal("checkpoint-invalid", `the Background host reported ${String(staged.phase)} for a staged park checkpoint`);
                }
                writeParkRecord(registration.runId, {
                    version: 1,
                    waitId,
                    generation,
                    observedCoordinator: (() => {
                        try {
                            const wait = capability.service?.listWorkerWaits({ runId: registration.runId,
                                conversationId: registration.conversationId, workspace: registration.workspace,
                                authorityReference: registration.authorityReference }).find((entry) => entry.waitId === waitId && entry.generation === generation);
                            return wait ? { cancelEpoch: wait.cancelEpoch, dependencies: wait.dependencies.map((entry) => ({
                                    operationId: entry.operationId, terminalRevision: entry.terminalRevision
                                })) } : undefined;
                        }
                        catch {
                            return undefined;
                        }
                    })(),
                    phase: "parking",
                    attemptId: registration.attemptId,
                    ...(note ? { continuationNote: note } : {}),
                    ...(registration.owner ? {
                        ownerSessionId: registration.owner.sessionId,
                        ownerWorkspace: registration.owner.workspace,
                        ownerBranchId: registration.owner.branchId,
                        ownerGoalId: registration.owner.goalId,
                    } : {}),
                    checkpoint: {
                        sessionId: captured.sessionId,
                        sessionFile: captured.sessionFile,
                        toolCallId: captured.toolCallId,
                        entryId: captured.entryId,
                        prefixBytes: captured.prefixBytes,
                        prefixSha256: captured.prefixSha256,
                    },
                    parkedAt: at,
                    updatedAt: at,
                });
                return { checkpointed: true, staged: true, phase: "parking", waitId, generation };
            };
            handlers.park_failed = async (params) => {
                const waitId = typeof params.wait_id === "string" ? params.wait_id : "";
                const generation = typeof params.generation === "number" ? params.generation : 0;
                const reason = typeof params.reason === "string" && params.reason ? params.reason : "the worker could not certify its park checkpoint";
                if (!waitId || !generation) {
                    throw new WorkerOperationsRefusal("schema-invalid", "park_failed needs wait_id and generation");
                }
                const view = await rpc.call("park-failed", {
                    runId: registration.runId,
                    conversationId: registration.conversationId,
                    waitId,
                    generation,
                    reason,
                });
                updateParkRecord(registration.runId, { phase: phaseOf(String(view.phase)), heldReason: reason });
                return { held: true, phase: view.phase };
            };
        }
        const handle = host.registerRun({
            ...(registration.token ? { token: registration.token } : {}),
            runId: registration.runId,
            conversationId: registration.conversationId,
            workspace: registration.workspace,
            authorityReference: registration.authorityReference,
            capabilities: registration.capabilities,
            tools: normalizeToolDescriptors(registration.schemas, registration.capabilities),
            ownership: (taskId) => ownsTask(taskId),
            handlers,
            onToolRejected,
        });
        durable?.save(registration, handle.token);
        return {
            runId: registration.runId,
            conversationId: registration.conversationId,
            token: handle.token,
            endpoint: host.endpoint,
            capabilities: registration.capabilities,
            tools: registration.tools,
            childExtensionArgs: ["--extension", options.childExtensionPath],
            env: childEnvironment(handle.token, host.endpoint, registration),
            descriptorFingerprint: handle.descriptor.fingerprint,
        };
    };
    const release = (runId, reason) => {
        durable?.remove(runId);
        runs.delete(runId);
        try {
            created.host?.unregisterRun(runId);
        }
        catch { }
        if (capability.service)
            void rpc.call("release-run", { runId, reason }).catch(() => { });
    };
    const close = async () => {
        try {
            await hosting.promise;
        }
        catch { }
        const host = created.host;
        created.host = undefined;
        starting.promise = undefined;
        capability.available = false;
        capability.service = undefined;
        runs.clear();
        waitNotes.clear();
        if (!host)
            return;
        await host.close();
    };
    return {
        get available() {
            return capability.available;
        },
        get service() {
            return capability.service;
        },
        rpc,
        start,
        register,
        release,
        getRun: (runId) => created.host?.getRun(runId),
        close,
    };
}
export function childEnvironment(token, endpoint, registration) {
    return {
        [OPERATIONS_ENABLED_ENV]: "1",
        [OPERATIONS_ENDPOINT_ENV]: endpoint,
        [OPERATIONS_TOKEN_ENV]: token,
        [OPERATIONS_RUN_ID_ENV]: registration.runId,
        [OPERATIONS_CONVERSATION_ID_ENV]: registration.conversationId,
        [OPERATIONS_ATTEMPT_ID_ENV]: registration.attemptId,
        [OPERATIONS_CHILD_ID_ENV]: `${registration.runId}:${randomUUID()}`,
        ...(registration.policy ? { [OPERATIONS_DEADLINE_AT_ENV]: String(registration.policy.deadlineAt ?? 0) } : {}),
    };
}
export function childWriterLeaseEnv(leaseId) {
    return leaseId ? { [OPERATIONS_WRITER_LEASE_ID_ENV]: leaseId } : {};
}
export function phaseOf(phase) {
    switch (phase) {
        case "parking":
        case "waiting":
        case "ready":
        case "resuming":
        case "held":
        case "consumed":
        case "cancelled":
            return phase;
        default:
            return "held";
    }
}
export function isCleanParkExit(meta) {
    if (!meta)
        return false;
    if (meta.exitCode !== 0)
        return false;
    if (meta.failureReason !== undefined)
        return false;
    if (meta.lifecycleClassification === "incomplete_no_terminal_event")
        return false;
    if (meta.lifecycleClassification === "incomplete_open_tools")
        return false;
    if (meta.lifecycleClassification === "failed_model_error")
        return false;
    return meta.status === "completed";
}
export function evaluateParkDisposition(input) {
    const record = readParkRecord(input.runId);
    if (!record)
        return { parked: false };
    if (!isPendingPark(record)) {
        return { parked: false, reason: `wait ${record.waitId} generation ${record.generation} is ${record.phase}` };
    }
    if (record.phase === "held" || record.phase === "resuming") {
        return { parked: false, record, reason: record.heldReason ?? `the wait is ${record.phase}` };
    }
    if (!input.cleanExit) {
        return { parked: false, record, reason: "the child did not exit cleanly" };
    }
    if (!record.checkpoint)
        return { parked: false, record, reason: "no verified park checkpoint was recorded" };
    const verify = input.verifyCheckpoint ?? verifyParkCheckpoint;
    try {
        verify({
            version: 1,
            sessionId: record.checkpoint.sessionId,
            sessionFile: record.checkpoint.sessionFile,
            toolCallId: record.checkpoint.toolCallId,
            waitId: record.waitId,
            generation: record.generation,
            entryId: record.checkpoint.entryId,
            prefixBytes: record.checkpoint.prefixBytes,
            prefixSha256: record.checkpoint.prefixSha256,
        });
    }
    catch (error) {
        return { parked: false, record, reason: `checkpoint no longer verifies: ${reasonOf(error)}` };
    }
    return { parked: true, record };
}
export function backgroundScopeForMeta(meta, record) {
    const operations = meta.operations;
    const conversationId = operations?.conversationId ?? meta.sessionId;
    const workspace = operations?.workspace ?? meta.cwd;
    if (!conversationId || !workspace)
        return null;
    return {
        runId: meta.id,
        conversationId,
        workspace,
        authorityReference: operations?.authorityReference ?? `worker:${meta.id}`,
        branchId: record.ownerBranchId ?? null,
        goalId: record.ownerGoalId ?? null,
    };
}
export async function finalizeWorkerParkAfterExit(input) {
    const meta = readMeta(input.runId);
    const record = readParkRecord(input.runId);
    if (!meta || !record)
        return { outcome: "skipped" };
    const service = input.service;
    const hold = (reason) => {
        updateParkRecord(input.runId, { phase: "held", heldReason: reason });
        return { outcome: "held", reason };
    };
    const unverified = (reason) => {
        let detail = `Coordinator state is unverified; ${reason}`;
        try {
            retainObservation(meta, record);
        }
        catch (error) {
            detail = `Degraded supervision: observation not retained (${reasonOf(error)}); new parking requires durable storage.`;
        }
        updateParkRecord(input.runId, { heldReason: detail });
        return { outcome: "held", reason: detail };
    };
    if (!service)
        return unverified("the Background operation service is unavailable; park finalization awaits compatible supervision");
    const scope = backgroundScopeForMeta(meta, record);
    if (!scope)
        return hold("this run records no conversation workspace for its park wait");
    const writerGone = input.writerPidGone ?? !processExists(meta.pid);
    const cleanExit = isCleanParkExit(meta) || (input.interrupted === true && writerGone);
    const disposition = evaluateParkDisposition({ runId: input.runId, cleanExit });
    if (!disposition.parked) {
        const reason = disposition.reason ?? "the attempt did not park cleanly";
        try {
            const view = service.failWorkerPark(scope, { waitId: record.waitId, generation: record.generation, reason });
            const phase = phaseOf(view.phase);
            updateParkRecord(input.runId, { phase, heldReason: phase === "cancelled" ? reason : undefined });
            return { outcome: phase === "cancelled" ? "cancelled" : "held", reason, wait: view };
        }
        catch (error) {
            return hold(`${reason}; releasing the wait failed: ${reasonOf(error)}`);
        }
    }
    const proof = {
        checkpointRecorded: record.checkpoint !== undefined,
        writerLeaseReleased: input.writerLeaseReleased,
        writerPidGone: input.writerPidGone ?? !processExists(meta.pid),
    };
    if (!proof.checkpointRecorded || !proof.writerLeaseReleased || !proof.writerPidGone) {
        const missing = [
            proof.checkpointRecorded ? undefined : "the checkpoint was not recorded",
            proof.writerLeaseReleased ? undefined : "the writer lease was not released",
            proof.writerPidGone ? undefined : "the original writer process is still alive",
        ].filter(Boolean).join("; ");
        return hold(`the parked wait needs proven exit: ${missing}`);
    }
    try {
        const view = await service.checkpointWorkerWait(scope, {
            waitId: record.waitId,
            generation: record.generation,
            proof,
        });
        updateParkRecord(input.runId, {
            phase: phaseOf(view.phase),
            heldReason: view.phase === "held" ? "the Background host held the wait after checkout" : undefined,
        });
        return { outcome: "parked", wait: view, proof };
    }
    catch (error) {
        try {
            service.listWorkerWaits(scope);
        }
        catch {
            return unverified(`park finalization could not be verified (${reasonOf(error)})`);
        }
        return hold(`the Background host refused the park checkpoint: ${reasonOf(error)}`);
    }
}
const GOAL_SESSION_ENTRY = "pi-better-goal";
const LEGACY_GOAL_SESSION_ENTRY = "pi-codex-goal";
export function readGoalBinding(ctx) {
    if (!ctx)
        return { goalId: null, branchId: null };
    try {
        const branch = ctx.sessionManager.getBranch();
        let goalId = null;
        for (const entry of branch) {
            if (entry?.type !== "custom")
                continue;
            if (entry.customType !== GOAL_SESSION_ENTRY && entry.customType !== LEGACY_GOAL_SESSION_ENTRY)
                continue;
            const data = entry.data;
            if (!data || typeof data !== "object")
                continue;
            if (data.kind === "clear")
                goalId = null;
            if (data.kind === "set") {
                const goal = data.goal;
                goalId = typeof goal?.goalId === "string" ? goal.goalId : goalId;
            }
        }
        const last = branch.at(-1);
        return { goalId, branchId: typeof last?.id === "string" ? last.id : null };
    }
    catch {
        return { goalId: null, branchId: null };
    }
}
export function branchContains(ctx, anchor) {
    try {
        return ctx.sessionManager.getBranch().some((entry) => entry.id === anchor);
    }
    catch {
        return false;
    }
}
export function ownerBindingFromContext(ctx) {
    const { goalId, branchId } = readGoalBinding(ctx);
    let sessionId;
    try {
        sessionId = ctx.sessionManager.getSessionId();
    }
    catch {
        sessionId = "";
    }
    return { sessionId, workspace: ctx.cwd, branchId, goalId };
}
export async function requestResumeAdmission(pi, owner, options = {}) {
    const bus = serviceBusOf(pi);
    if (!bus) {
        return { allowed: false, reason: "No Goal admission channel is available; a resume needs an active owning parent.", revision: -1 };
    }
    const timeoutMs = Math.max(50, Math.min(60_000, options.timeoutMs ?? 10_000));
    const answer = await new Promise((resolve) => {
        let settled = false;
        const finish = (value) => {
            if (settled)
                return;
            settled = true;
            clearTimeout(timer);
            resolve(value);
        };
        let timer = setTimeout(() => finish(null), timeoutMs);
        timer.unref?.();
        let pending = false;
        const request = {
            version: 1,
            owner: {
                sessionId: owner.sessionId,
                workspace: owner.workspace,
                branchId: owner.branchId,
                goalId: owner.goalId,
            },
            pending: () => {
                if (pending || settled || options.pendingTimeoutMs === undefined)
                    return;
                pending = true;
                clearTimeout(timer);
                const budget = Math.max(timeoutMs, Math.min(60_000, options.pendingTimeoutMs));
                timer = setTimeout(() => finish({ allowed: false, reason: `Workflow admission did not answer within ${budget} ms`, revision: 0 }), budget);
                timer.unref?.();
            },
            reply: (gate) => {
                if (!gate || typeof gate.allowed !== "boolean") {
                    finish({ allowed: false, reason: "Goal returned a malformed resume admission", revision: -1 });
                    return;
                }
                finish(gate.allowed
                    ? { allowed: true, revision: typeof gate.revision === "number" ? gate.revision : 0,
                        ...(typeof gate.isCurrent === "function" ? { isCurrent: gate.isCurrent } : {}) }
                    : {
                        allowed: false,
                        reason: typeof gate.reason === "string" && gate.reason ? gate.reason : "Goal refused the resume",
                        revision: typeof gate.revision === "number" ? gate.revision : 0,
                    });
            },
        };
        try {
            bus.emit(OPERATION_RESUME_ADMISSION_EVENT, request);
        }
        catch {
            finish({ allowed: false, reason: "The Goal admission channel failed", revision: -1 });
        }
    });
    if (answer)
        return answer;
    return {
        allowed: false,
        reason: "No Goal admission answer arrived; a resume needs an active owning parent and Goal gate.",
        revision: -1,
    };
}
function parkedEntry(meta, record) {
    return {
        runId: meta.id,
        conversationId: meta.sessionId,
        attemptId: meta.id,
        waitId: record.waitId,
        generation: record.generation,
        phase: record.phase,
        meta,
        record,
    };
}
export function parkedWaits() {
    return listPendingParkedRuns().map(meta => parkedEntry(meta, meta.park));
}
export function parkedWaitForRun(runId) {
    const meta = readMeta(runId);
    const record = meta && readParkRecord(runId);
    return meta && record && isPendingPark(record) ? parkedEntry(meta, record) : null;
}
export async function parkedWaitByGeneration(waitId, generation) {
    for await (const { meta, record } of scanParkRecords()) {
        if (record.waitId !== waitId || record.generation !== generation)
            continue;
        return parkedEntry(meta, record);
    }
    return null;
}
export function manualResumeRefusal(parked) {
    return `Cannot continue ${parked.runId} manually: it is parked on wait ${parked.waitId} generation ${parked.generation} (${parked.phase}) and will resume automatically when its dependency settles. ` +
        `To take over, run subagent_stop ${parked.runId} first; that cancels the pending automatic resume.`;
}
export function createOwnedAttemptStopper(options = {}) {
    const parentPid = options.parentPid ?? process.pid;
    const stop = options.stop ?? ((attemptId) => stopRun(attemptId));
    return (input) => {
        const meta = readMeta(input.attemptId);
        if (!meta)
            return "aborted";
        if (meta.spawnPid !== parentPid)
            return "foreign";
        if (input.launchToken && meta.operations?.resumeLaunchToken !== input.launchToken)
            return "foreign";
        const outcome = stop(input.attemptId);
        return outcome.action === "stopped" || outcome.action === "finalized" ? "stopped" : "aborted";
    };
}
export class PreSpawnResumeError extends Error {
    constructor(message) {
        super(message);
        this.name = "PreSpawnResumeError";
    }
}
export function releaseChild(guard, spawn) {
    if (typeof guard === "function")
        guard();
    return spawn();
}
export class FinalDispatchRefusal extends PreSpawnResumeError {
    constructor(message) {
        super(message);
        this.name = "FinalDispatchRefusal";
    }
}
export async function assertFinalResumeDispatch(input) {
    const refusal = (message) => {
        throw new FinalDispatchRefusal(message);
    };
    const assertIdentity = (_phase) => {
        const ctx = input.context();
        if (!ctx)
            refusal("No compatible supervisor host is available");
        if (canonical(ctx.cwd) !== canonical(input.owner.workspace)) {
            refusal("The supervisor workspace is incompatible with the assignment");
        }
        if (input.service()?.assignmentContinuation !== 1) {
            refusal("The Background host does not support assignment-local continuation");
        }
    };
    const durableGuard = () => {
        const service = input.service();
        if (!service)
            refusal("The Background operation service is unavailable at dispatch; the continuation was not started");
        const scope = backgroundScopeForMeta(input.park.meta, input.park.record);
        if (!scope)
            refusal("The parked attempt records no worker conversation scope; the continuation was not started");
        let view;
        try {
            view = service.listWorkerWaits(scope, { pendingOnly: true })
                .find((entry) => entry.waitId === input.park.waitId && entry.generation === input.park.generation);
        }
        catch (error) {
            refusal(`The durable wait could not be read at dispatch: ${reasonOf(error)}`);
        }
        if (!view) {
            refusal("The durable wait is gone at dispatch (consumed or cancelled); the continuation was not started");
        }
        if (view.phase !== "resuming") {
            refusal(`The durable wait is ${view.phase} at dispatch, not resuming; the continuation was not started`);
        }
        if (view.cancelEpoch !== input.claim.cancelEpoch) {
            refusal("The wait was cancelled or replaced at dispatch; the continuation was not started");
        }
    };
    const guard = () => {
        assertIdentity("dispatch");
        if (!input.permissionsUnchanged()) {
            refusal("The worker's permissions changed before dispatch; the continuation was not started");
        }
        if (!input.capacityAvailable()) {
            refusal("Capacity changed before dispatch; the continuation was not started");
        }
        durableGuard();
        input.extraCheck?.();
        assertIdentity("release");
    };
    assertIdentity("preparation");
    if (!input.permissionsUnchanged()) {
        refusal("The worker's permissions changed while the resume was being prepared; the continuation was not started");
    }
    if (!input.capacityAvailable()) {
        refusal("Capacity changed while the resume was being prepared; the continuation was not started");
    }
    const snapshot = await input.rpc.call("wait-snapshot", {
        waitId: input.park.waitId,
        generation: input.park.generation,
    });
    if (snapshot.phase !== "resuming") {
        refusal(`The durable wait is ${String(snapshot.phase)}, not resuming; the continuation was not started`);
    }
    if (Number(snapshot.cancelEpoch ?? -1) !== input.claim.cancelEpoch) {
        refusal("The wait was cancelled or replaced while the resume was being prepared; the continuation was not started");
    }
    const active = snapshot.claim;
    if (!active || active.state !== "published" || active.attemptId !== input.claim.attemptId) {
        refusal("The published resume claim no longer names this attempt; the continuation was not started");
    }
    await input.rpc.call("publish-resume", {
        runId: input.park.runId,
        waitId: input.park.waitId,
        generation: input.park.generation,
        claimId: input.claim.claimId,
        claimToken: input.claim.claimToken,
        attemptId: input.claim.attemptId,
        launchToken: input.claim.launchToken,
    });
    guard();
    return guard;
}
export function createResumeOrchestration(options) {
    const inFlight = new Set();
    const now = options.now ?? (() => Date.now());
    const hold = (park, reason) => {
        updateParkRecord(park.runId, { phase: "held", heldReason: reason });
        try {
            options.service()?.failWorkerPark(backgroundScopeForMeta(park.meta, park.record) ?? {
                runId: park.runId,
                conversationId: park.conversationId,
                workspace: park.meta.operations?.workspace ?? park.meta.cwd,
                authorityReference: park.meta.operations?.authorityReference ?? `worker:${park.runId}`,
            }, { waitId: park.waitId, generation: park.generation, reason });
        }
        catch { }
        if (park.meta.assignment)
            commitAssignmentTerminal({ ...park.meta, status: "failed", failureReason: reason }, true);
        try {
            if (!options.notifyWhen || options.notifyWhen(park.meta))
                options.notify?.(`Subagent ${park.runId} wait ${park.waitId} is held: ${reason}`, "warning");
        }
        catch { }
        return "held";
    };
    const resumeInScope = async (park) => {
        const key = `${park.waitId}:${park.generation}`;
        if (inFlight.has(key))
            return "skipped";
        inFlight.add(key);
        let capacity;
        let reserved = false;
        try {
            capacity = typeof options.capacity === "function" ? options.capacity(park) : options.capacity;
            if (park.record.phase === "resuming" || park.record.phase === "held")
                return "skipped";
            const ctx = options.context(park);
            if (!ctx)
                return "skipped";
            const current = ownerBindingFromContext(ctx);
            if (park.record.ownerWorkspace && canonical(park.record.ownerWorkspace) !== canonical(current.workspace))
                return "skipped";
            const prior = readMeta(park.runId);
            if (prior && prior.status === "running" && processExists(prior.pid))
                return "skipped";
            const service = options.service();
            if (!service)
                return "skipped";
            if (service.assignmentContinuation !== 1)
                return hold(park, "The Background host does not support assignment-local continuation");
            if (!park.meta.operations?.policy)
                return hold(park, "The captured assignment permission policy is missing; migration refused");
            if (park.meta.operations.policy.deadlineAt !== null && park.meta.operations.policy.deadlineAt <= now())
                return hold(park, "The assignment-local deadline expired");
            const scope = backgroundScopeForMeta(park.meta, park.record);
            if (!scope)
                return "skipped";
            if (!park.record.ownerSessionId && !park.meta.callbackOrigin?.sessionId) {
                return hold(park, "The captured assignment recipient is missing; migration refused");
            }
            if (!capacity.tryReserve())
                return "skipped";
            reserved = true;
            if (!capacity.recheck()) {
                capacity.release();
                reserved = false;
                return "skipped";
            }
            const owner = {
                sessionId: park.record.ownerSessionId ?? park.meta.callbackOrigin.sessionId,
                workspace: park.record.ownerWorkspace ?? park.meta.callbackOrigin?.cwd ?? current.workspace,
                branchId: park.record.ownerBranchId ?? null,
                goalId: park.record.ownerGoalId ?? null,
            };
            const admission = { revision: 0 };
            await options.rpc.call("register-run", {
                runId: park.runId,
                conversationId: scope.conversationId,
                attemptId: park.runId,
                workspace: scope.workspace,
                authorityReference: scope.authorityReference,
                policy: {
                    version: 1,
                    sandbox: park.meta.operations?.policy?.sandbox ?? null,
                    tools: park.meta.operations?.policy?.tools ?? [],
                    clean: park.meta.operations?.policy?.clean === true,
                    deadlineAt: park.meta.operations?.policy?.deadlineAt ?? null,
                    authorityReference: scope.authorityReference,
                    workspace: scope.workspace,
                },
                tools: park.meta.operations?.tools ?? [],
                capabilities: {},
                owner: {
                    kind: "worker-conversation",
                    sessionId: scope.conversationId,
                    workspace: scope.workspace,
                    branchId: owner.branchId,
                    goalId: owner.goalId,
                },
            });
            const snapshot = await options.rpc.call("wait-snapshot", {
                waitId: park.waitId,
                generation: park.generation,
            });
            if (snapshot.phase !== "ready") {
                capacity.release();
                reserved = false;
                if (snapshot.phase === "waiting" || snapshot.phase === "parking" || snapshot.phase === "resuming") {
                    if (snapshot.phase !== park.phase)
                        updateParkRecord(park.runId, { phase: phaseOf(String(snapshot.phase)) });
                    return "skipped";
                }
                updateParkRecord(park.runId, { phase: phaseOf(String(snapshot.phase)) });
                return "skipped";
            }
            if (snapshot.claim) {
                capacity.release();
                reserved = false;
                return "skipped";
            }
            const expectedCancelEpoch = typeof snapshot.cancelEpoch === "number" ? snapshot.cancelEpoch : 0;
            const claim = await options.rpc.call("claim-resume", {
                runId: park.runId,
                waitId: park.waitId,
                generation: park.generation,
                expectedCancelEpoch,
                lease: { ownerId: options.leaseOwnerId ?? `subagents:${process.pid}`, pid: process.pid, processStartToken: processStartToken(process.pid) ? Buffer.from(processStartToken(process.pid)).toString("base64url") : undefined },
                reservedCheckpointId: park.record.checkpoint?.entryId ?? park.waitId,
            });
            const claimId = String(claim.claimId ?? "");
            const claimToken = String(claim.claimToken ?? "");
            const assignedRunId = `sa_${now().toString(36)}_${randomUUID().replace(/-/g, "").slice(0, 8)}`;
            const launchToken = `slt_${randomUUID()}`;
            if (!claimId || !claimToken) {
                capacity.release();
                reserved = false;
                return hold(park, "the Background host returned no usable resume claim");
            }
            try {
                await options.rpc.call("publish-resume", {
                    runId: park.runId,
                    waitId: park.waitId,
                    generation: park.generation,
                    claimId,
                    claimToken,
                    attemptId: assignedRunId,
                    launchToken,
                });
            }
            catch (error) {
                capacity.release();
                reserved = false;
                try {
                    await options.rpc.call("release-resume", {
                        runId: park.runId,
                        waitId: park.waitId,
                        generation: park.generation,
                        claimId,
                        claimToken,
                        outcome: "ready",
                        reason: reasonOf(error),
                    });
                }
                catch { }
                return hold(park, reasonOf(error));
            }
            updateParkRecord(park.runId, {
                phase: "resuming",
                resumedAt: now(),
                resumedBy: assignedRunId,
                resumeLaunchToken: launchToken,
                resumeClaimId: claimId,
                resumeClaimToken: claimToken,
                heldReason: undefined,
            });
            try {
                await options.launch({
                    park,
                    assignedRunId,
                    launchToken,
                    claim: {
                        claimId,
                        claimToken,
                        cancelEpoch: expectedCancelEpoch,
                        attemptId: assignedRunId,
                        launchToken,
                    },
                    admissionRevision: admission.revision,
                });
            }
            catch (error) {
                const reason = reasonOf(error);
                updateParkRecord(park.runId, { phase: "held", heldReason: reason });
                if (park.meta.assignment)
                    commitAssignmentTerminal({ ...park.meta, status: "lost", failureReason: `Published launch could not be proved: ${reason}` }, true);
                return "held";
            }
            capacity.commit();
            reserved = false;
            void options.rpc.call("release-run", { runId: park.runId, reason: "resumed into a new attempt" }).catch(() => { });
            return "resumed";
        }
        catch (error) {
            return hold(park, reasonOf(error));
        }
        finally {
            if (reserved)
                capacity?.release();
            inFlight.delete(key);
        }
    };
    const resume = (park) => options.dispatch
        ? options.dispatch(park, () => resumeInScope(park)).catch(error => hold(park, reasonOf(error)))
        : resumeInScope(park);
    const adapter = {
        version: 1,
        id: `subagents-continuation:${randomUUID()}`,
        async onWaitReady(event) {
            let park;
            if (event.parkedAttemptId !== undefined) {
                const meta = readMeta(event.parkedAttemptId);
                const record = meta && readParkRecord(meta.id);
                if (!meta || meta.sessionId !== event.owner.sessionId || !record
                    || record.waitId !== event.waitId || record.generation !== event.generation)
                    return "deferred";
                park = parkedEntry(meta, record);
            }
            else {
                park = await parkedWaitByGeneration(event.waitId, event.generation);
            }
            if (!park)
                return "delivered";
            const outcome = await resume(park);
            return outcome === "skipped" ? "deferred" : "delivered";
        },
        async onWaitCancelled(event) {
            const park = await parkedWaitByGeneration(event.waitId, event.generation);
            if (!park || park.record.phase === "cancelled")
                return;
            const cancellation = await stopPublishedAttempt(park, event.reason, options.stopAttempt, options.now);
            updateParkRecord(park.runId, {
                phase: "cancelled",
                cancelReason: cancellation === "stopped"
                    ? `${event.reason} (the published continuation ${park.record.resumedBy} was stopped)`
                    : cancellation === "foreign"
                        ? `${event.reason} (the published continuation could not be attributed to this parent and was left running)`
                        : event.reason,
                cancelledAt: now(),
            });
        },
    };
    return {
        resume,
        adapter,
        stop() {
            try {
                options.service()?.unregisterContinuationAdapter(adapter.id);
            }
            catch { }
        },
    };
}
function reasonOf(error) {
    return error instanceof Error ? error.message : String(error);
}
export async function cancelParkedWait(service, park, reason, options = {}) {
    const scope = backgroundScopeForMeta(park.meta, park.record);
    const at = (options.now ?? Date.now)();
    if (park.meta.assignment) {
        const outcome = commitAssignmentTerminal({ ...park.meta, status: "killed" });
        if (outcome?.outcome !== "cancelled")
            throw new Error("The assignment already has a non-cancelled terminal outcome; cancellation was not committed.");
        const cancellation = await stopPublishedAttempt(park, reason, options.stopAttempt, options.now);
        updateParkRecord(park.runId, { phase: "cancelled", cancelReason: cancellation === "foreign" ? `${reason} (published writer termination remains unproven)` : reason, cancelledAt: at });
        return;
    }
    if (service && scope) {
        let view;
        try {
            view = service.cancelWorkerWait(scope, { waitId: park.waitId, generation: park.generation, reason });
        }
        catch (error) {
            updateParkRecord(park.runId, {
                phase: "held",
                cancelReason: `${reason} (the durable cancellation failed: ${reasonOf(error)})`,
            });
            throw new Error(`Durable cancellation failed: ${reasonOf(error)}`);
        }
        if (view.phase !== "cancelled")
            throw new Error(`Durable cancellation was not confirmed (wait is ${view.phase}).`);
        const settled = readParkRecord(park.runId);
        if (settled?.phase === "cancelled" && settled.cancelReason)
            return;
        const cancellation = await stopPublishedAttempt(park, reason, options.stopAttempt, options.now);
        updateParkRecord(park.runId, {
            phase: phaseOf(view.phase),
            cancelReason: cancellation === "stopped"
                ? `${reason} (the published continuation ${park.record.resumedBy} was stopped)`
                : cancellation === "foreign"
                    ? `${reason} (the published continuation could not be attributed to this parent and was left running)`
                    : reason,
            cancelledAt: at,
        });
        return;
    }
    throw new Error("Durable cancellation unavailable: the original worker scope and observed-waits service are required.");
}
async function stopPublishedAttempt(park, reason, stopAttempt, now) {
    const attemptId = park.record.resumedBy;
    if (!attemptId)
        return "none";
    const meta = readMeta(attemptId);
    if (!meta) {
        updateParkRecord(park.runId, { phase: "cancelled", cancelReason: reason, cancelledAt: (now ?? Date.now)() });
        return "aborted";
    }
    if (!stopAttempt)
        return "foreign";
    try {
        return await stopAttempt({
            attemptId,
            launchToken: park.record.resumeLaunchToken,
            waitId: park.waitId,
            generation: park.generation,
            reason,
        });
    }
    catch {
        return "foreign";
    }
}
export function writerPresence(meta, probe = realProcessProbe) {
    if (!Number.isInteger(meta.pid) || meta.pid <= 0)
        return "absent";
    if (!probe.pidExists(meta.pid))
        return "absent";
    if (meta.pidStartTime === undefined)
        return "unverified";
    const token = probe.startToken?.(meta.pid);
    if (token === undefined)
        return "unverified";
    return token === meta.pidStartTime ? "alive" : "absent";
}
export async function recoverStagedPark(park, service, options = {}) {
    const writer = writerPresence(park.meta, options.probe ?? realProcessProbe);
    if (writer === "alive") {
        if (park.meta.status === "running")
            return "skipped";
        updateParkRecord(park.runId, {
            phase: "held",
            heldReason: `the staged park cannot be finalized while writer pid ${park.meta.pid} is still alive (${park.meta.status})`,
        });
        return "held";
    }
    if (writer === "unverified") {
        updateParkRecord(park.runId, {
            phase: "held",
            heldReason: `the recorded writer pid ${park.meta.pid} is alive but its process identity cannot be verified, so its exit is unproven`,
        });
        return "held";
    }
    const lease = readConversationLease(park.meta.sessionId);
    const leaseStart = lease ? processStartToken(lease.pid) : undefined;
    const leaseLive = lease !== undefined
        && (options.writerLeaseLocked?.(park.meta.sessionId)
            ?? (processExists(lease.pid) && (lease.start === undefined || leaseStart === undefined || lease.start === leaseStart)));
    if (leaseLive) {
        updateParkRecord(park.runId, {
            phase: "held",
            heldReason: "the staged park cannot be finalized while a live conversation writer lease is held",
        });
        return "held";
    }
    const scope = backgroundScopeForMeta(park.meta, park.record);
    if (!scope) {
        updateParkRecord(park.runId, { phase: "held", heldReason: "the staged park records no worker conversation workspace" });
        return "held";
    }
    const result = await finalizeWorkerParkAfterExit({
        runId: park.runId,
        service,
        writerLeaseReleased: true,
        writerPidGone: true,
        interrupted: true,
    });
    if (result.outcome !== "parked")
        return "held";
    if (result.wait?.phase === "ready")
        return "ready";
    return "parked";
}
export function parkedWaitsForResumedAttempt(attemptId) {
    return listParkRecordCandidates(undefined, record => record.resumedBy === attemptId)
        .map(meta => parkedEntry(meta, meta.park));
}
export function isTerminalAttempt(meta) {
    const status = effectiveStatus(meta);
    return status !== "running" && status !== "orphaned";
}
export function conversationWriterLeaseLive(sessionId, probe = { pidExists: processExists, startToken: processStartToken }) {
    const lease = readConversationLease(sessionId);
    if (!lease)
        return false;
    if (!probe.pidExists(lease.pid))
        return false;
    if (lease.start === undefined)
        return true;
    const current = probe.startToken?.(lease.pid);
    return current === undefined || current === lease.start;
}
export async function settleResumedAttemptExit(input) {
    if (input.priorPark) {
        const { runId, waitId, generation } = input.priorPark;
        const meta = readMeta(runId);
        const record = meta && readParkRecord(runId);
        if (!meta || !record || record.waitId !== waitId || record.generation !== generation || record.resumedBy !== input.attemptId) {
            return { outcome: "ignored" };
        }
        return settleResumedAttemptExitForParks(input, [parkedEntry(meta, record)]);
    }
    const candidates = [];
    for await (const { meta, record } of scanParkRecords()) {
        if (record.resumedBy === input.attemptId)
            candidates.push(parkedEntry(meta, record));
    }
    return settleResumedAttemptExitForParks(input, candidates);
}
async function settleResumedAttemptExitForParks(input, candidates) {
    if (candidates.length === 0)
        return { outcome: "ignored" };
    const attempt = readMeta(input.attemptId);
    const at = (input.now ?? Date.now)();
    let result = { outcome: "ignored" };
    for (const park of candidates) {
        if ((park.record.phase === "consumed" && park.record.resumeClaimId && park.record.resumeExitReconciledClaimId === park.record.resumeClaimId)
            || (park.record.phase === "cancelled" && !park.meta.assignment)) {
            result = { outcome: "ignored", waitPhase: park.record.phase };
            continue;
        }
        let interpreted = park.record.phase === "consumed";
        const exitReason = `the published resume attempt ${input.attemptId} exited (${input.status ?? attempt?.status ?? "unknown"})`;
        let reason = input.reason ?? `${exitReason}${interpreted ? "" : " without interpreting the wait"}`;
        const holdLocally = (cause, outcome = "deferred") => {
            updateParkRecord(park.runId, { phase: interpreted ? "consumed" : park.record.phase === "cancelled" ? "cancelled" : "held", heldReason: `${reason}; ${cause}` });
            const report = attempt ?? park.meta;
            if (!interpreted && input.service && report.assignment) {
                commitAssignmentTerminal({ ...report, status: "lost", failureReason: `${reason}; ${cause}` }, true);
            }
            result = { outcome, reason };
        };
        const retainUnverified = (cause) => {
            let detail = `Coordinator state is unverified; ${cause}. Awaiting compatible supervision.`;
            try {
                retainObservation(park.meta, park.record, attempt);
            }
            catch (error) {
                detail = `Degraded supervision: observation could not be retained (${reasonOf(error)}); new parking requires durable storage.`;
            }
            updateParkRecord(park.runId, { heldReason: detail });
            input.notify?.(`Subagent ${park.runId}: ${detail}`, "warning");
            result = { outcome: "deferred", reason: detail };
        };
        const recordedToken = park.record.resumeLaunchToken;
        const attemptToken = attempt?.operations?.resumeLaunchToken;
        if (recordedToken && attemptToken && recordedToken !== attemptToken) {
            updateParkRecord(park.runId, {
                phase: park.record.phase === "cancelled" ? "cancelled" : "held",
                heldReason: `attempt ${input.attemptId} does not match the launch token published for this wait; the wait was left for its owner`,
            });
            input.notify?.(`Subagent ${park.runId}: resume attempt ${input.attemptId} does not match the published launch token; the wait is held for inspection.`, "warning");
            result = { outcome: "foreign" };
            continue;
        }
        if (!input.service) {
            retainUnverified("the Background operation service is unavailable");
            continue;
        }
        const scope = backgroundScopeForMeta(park.meta, park.record);
        if (!scope) {
            holdLocally("the parked attempt records no worker conversation scope");
            continue;
        }
        let wait;
        try {
            wait = input.service.listWorkerWaits(scope).find((w) => w.waitId === park.waitId && w.generation === park.generation);
            interpreted = wait?.phase === "consumed" || interpreted;
            if (interpreted && !input.reason)
                reason = exitReason;
        }
        catch (error) {
            retainUnverified(`the coordinator could not verify the wait (${reasonOf(error)})`);
            continue;
        }
        if (typeof input.service.holdFailedResumeForWorker !== "function") {
            holdLocally("this Background host has no proven-exit hold capability yet");
            continue;
        }
        const claimId = park.record.resumeClaimId;
        const claimToken = park.record.resumeClaimToken;
        if (!claimId || !claimToken) {
            holdLocally("the resume claim identity was not recorded with the attempt, so the durable claim cannot be matched");
            continue;
        }
        if (!attempt) {
            holdLocally("the published continuation's metadata is missing; its writer identity and exit cannot be proved");
            continue;
        }
        const writer = writerPresence(attempt);
        const writerPidGone = writer === "absent";
        if (!writerPidGone) {
            holdLocally(`writer pid ${attempt?.pid} is still alive, so its exit is unproven`);
            continue;
        }
        if (writer === "unverified" && attempt) {
            holdLocally(`the recorded writer pid ${attempt.pid} is alive but its process identity cannot be verified`);
            continue;
        }
        const writerLeaseReleased = input.writerLeaseReleased
            ?? !conversationWriterLeaseLive(attempt?.sessionId ?? park.conversationId);
        if (!writerLeaseReleased) {
            holdLocally("a live conversation writer lease still holds the history, so writer exit is unproven");
            continue;
        }
        try {
            const reconcileOnly = interpreted || park.record.phase === "cancelled" || wait?.phase === "held";
            if (!reconcileOnly && attempt.assignment && !input.service.repairFailedResumeForWorker) {
                holdLocally("this Background host does not support bounded autonomous repair");
                continue;
            }
            if (!reconcileOnly && park.meta.operations?.policy?.deadlineAt != null && park.meta.operations.policy.deadlineAt <= at) {
                holdLocally("the assignment-local deadline expired");
                continue;
            }
            const exitInput = {
                waitId: park.waitId,
                generation: park.generation,
                claimId,
                claimToken,
                attemptId: input.attemptId,
                launchToken: park.record.resumeLaunchToken ?? attemptToken ?? "",
                proof: { writerPidGone: writerPidGone && writer !== "unverified", writerLeaseReleased },
                reason,
            };
            let held;
            if (!reconcileOnly && input.service.repairFailedResumeForWorker && attempt.assignment) {
                if (!park.record.checkpoint)
                    throw new Error("Required saved checkpoint is missing");
                verifyParkCheckpoint({ ...park.record.checkpoint, version: 1, waitId: park.waitId, generation: park.generation });
                if (!wait)
                    throw new Error("Required authoritative wait history is missing");
                held = input.service.repairFailedResumeForWorker(scope, { ...exitInput,
                    checkpointId: `park:${park.record.attemptId}`,
                    expectedCancelEpoch: wait.cancelEpoch });
            }
            else {
                held = input.service.holdFailedResumeForWorker(scope, exitInput);
            }
            const phase = phaseOf(held.phase);
            updateParkRecord(park.runId, {
                phase: park.record.phase === "cancelled" ? "cancelled" : phase,
                resumeExitReconciledClaimId: claimId,
                ...(phase === "consumed" ? { heldReason: undefined } : {}),
                ...(phase === "held" && park.record.phase !== "cancelled" ? { heldReason: reason } : {}),
            });
            if (phase !== "consumed")
                input.notify?.(`Subagent ${park.runId}: ${reason}. The reconciled wait is ${phase}.`, "warning");
            result = { outcome: "settled", waitPhase: phase, reason };
        }
        catch (error) {
            let durablePhase;
            try {
                durablePhase = input.service.listWorkerWaits(scope)
                    .find((entry) => entry.waitId === park.waitId && entry.generation === park.generation)?.phase;
            }
            catch { }
            if (!durablePhase) {
                retainUnverified(`the coordinator could not verify the exit (${reasonOf(error)})`);
                continue;
            }
            if (durablePhase === "consumed" || durablePhase === "cancelled") {
                updateParkRecord(park.runId, { phase: phaseOf(durablePhase) });
                result = { outcome: "ignored", waitPhase: durablePhase };
                continue;
            }
            holdLocally(`the durable hold was refused (${reasonOf(error)})`);
            if (durablePhase)
                result = { ...result, waitPhase: durablePhase };
        }
    }
    void at;
    return result;
}
export async function reconcileParkedWaits(service, outerOptions) {
    let resumed = 0;
    let held = 0;
    let skipped = 0;
    const options = outerOptions;
    const scopedOptions = (meta) => ({ ...outerOptions,
        notify: outerOptions.notifyWhen && !outerOptions.notifyWhen(meta) ? undefined : outerOptions.notify });
    if (service?.outageReconciliation === 1) {
        try {
            for (const report of pendingObservations()) {
                const options = scopedOptions(report.meta);
                try {
                    const scope = backgroundScopeForMeta(report.meta, report.record);
                    if (!scope)
                        continue;
                    const current = service.listWorkerWaits(scope).find((wait) => wait.waitId === report.record.waitId && wait.generation === report.observedRevision.generation);
                    if (!current) {
                        if (report.meta.assignment && commitAssignmentTerminal({ ...report.meta, status: "lost",
                            failureReason: "Required authoritative wait history is missing after coordinator recovery; writer termination remains unproven." }, true)) {
                            if (!readMeta(report.meta.id))
                                writeMeta(report.meta, { ifAbsent: true });
                            resolveObservation(report);
                        }
                        continue;
                    }
                    const cached = readParkRecord(report.meta.id);
                    const cancelled = (cached ?? report.record).phase === "cancelled";
                    if ((cancelled || current.phase === "consumed") && report.attempt && current.publishedClaimId === report.record.resumeClaimId) {
                        if (!readMeta(report.meta.id))
                            writeMeta(report.meta, { ifAbsent: true });
                        if (!cached)
                            writeParkRecord(report.meta.id, report.record, { ifAbsent: true });
                        if (!readMeta(report.attempt.id))
                            writeMeta(report.attempt, { ifAbsent: true });
                        const replay = await settleResumedAttemptExit({ attemptId: report.attempt.id, service,
                            ...(options.notify ? { notify: options.notify } : {}) });
                        if (replay.outcome !== "deferred")
                            resolveObservation(report);
                        continue;
                    }
                    if ((current.phase === "resuming" && current.publishedClaimId !== report.record.resumeClaimId)
                        || (report.coordinatorEvidence && current.cancelEpoch !== report.coordinatorEvidence.cancelEpoch)) {
                        resolveObservation(report);
                        continue;
                    }
                    if (current.phase === "consumed" || current.phase === "cancelled") {
                        const local = readParkRecord(report.meta.id);
                        if (local?.waitId === current.waitId && local.generation === current.generation) {
                            updateParkRecord(report.meta.id, { phase: local.phase === "cancelled" ? "cancelled" : phaseOf(current.phase), heldReason: undefined });
                        }
                        resolveObservation(report);
                        continue;
                    }
                    if (!readMeta(report.meta.id))
                        writeMeta(report.meta, { ifAbsent: true });
                    if (!readParkRecord(report.meta.id))
                        writeParkRecord(report.meta.id, report.record, { ifAbsent: true });
                    if (report.attempt && !readMeta(report.attempt.id))
                        writeMeta(report.attempt, { ifAbsent: true });
                    const local = readParkRecord(report.meta.id);
                    if (local?.resumeClaimId !== report.record.resumeClaimId
                        || local?.resumeLaunchToken !== report.record.resumeLaunchToken) {
                        resolveObservation(report);
                        continue;
                    }
                    if (current.phase === "resuming" && report.attempt) {
                        const replay = await settleResumedAttemptExit({ attemptId: report.attempt.id, service,
                            ...(options.notify ? { notify: options.notify } : {}) });
                        if (replay.outcome === "deferred")
                            continue;
                    }
                    updateParkRecord(report.meta.id, { heldReason: undefined });
                    resolveObservation(report);
                }
                catch (error) {
                    options.notify?.(`Subagent ${report.meta.id}: retained outage observation could not be reconciled (${reasonOf(error)}).`, "warning");
                }
            }
        }
        catch (error) {
            options.notify?.(`Degraded supervision: outage replay unavailable (${reasonOf(error)}).`, "warning");
        }
    }
    const candidates = [];
    const needsReconciliation = (record) => isPendingPark(record) || (record.phase === "consumed"
        && !!record.resumedBy && !!record.resumeClaimId && record.resumeExitReconciledClaimId !== record.resumeClaimId);
    for await (const { meta, record } of scanParkRecords(undefined, needsReconciliation)) {
        candidates.push(parkedEntry(meta, record));
    }
    candidates.sort((a, b) => a.record.parkedAt - b.record.parkedAt);
    for (const park of candidates) {
        const options = scopedOptions(park.meta);
        try {
            if (park.record.phase === "resuming" || park.record.phase === "consumed") {
                const attemptId = park.record.resumedBy ?? "";
                const attempt = attemptId ? readMeta(attemptId) : undefined;
                if (!attemptId || !attempt) {
                    if (park.record.phase === "consumed") {
                        skipped += 1;
                        continue;
                    }
                    updateParkRecord(park.runId, {
                        phase: "held",
                        heldReason: `Resume attempt ${attemptId || "(unknown)"} was published but launch and writer identity remain unproven.`,
                    });
                    if (park.meta.assignment)
                        commitAssignmentTerminal({ ...park.meta, status: "lost", failureReason: "Published continuation metadata is missing; launch and writer termination remain unproven." }, true);
                    options.notify?.(`Subagent ${park.runId}: resume attempt ${attemptId || "(unknown)"} has no verifiable launch metadata. The writer fence is retained.`, "warning");
                    held += 1;
                    continue;
                }
                const consumedWriterGone = park.record.phase === "consumed" && attempt.pid > 0 && writerPresence(attempt) === "absent";
                if (isTerminalAttempt(attempt) || consumedWriterGone) {
                    const settled = await settleResumedAttemptExitForParks({
                        attemptId,
                        service,
                        status: effectiveStatus(attempt),
                        ...(options.notify ? { notify: options.notify } : {}),
                    }, [park]);
                    if (settled.outcome === "settled" && settled.waitPhase !== "consumed")
                        held += 1;
                    else
                        skipped += 1;
                    continue;
                }
                if (park.record.phase === "consumed") {
                    skipped += 1;
                    continue;
                }
            }
            if (!service) {
                let reason = "Coordinator state is unverified; awaiting compatible supervision.";
                try {
                    retainObservation(park.meta, park.record);
                }
                catch (error) {
                    reason = `Degraded supervision: ${reasonOf(error)}. New parking requires durable storage.`;
                    options.notify?.(reason, "warning");
                }
                updateParkRecord(park.runId, { heldReason: reason });
                skipped += 1;
                continue;
            }
            const scope = backgroundScopeForMeta(park.meta, park.record);
            if (!scope) {
                skipped += 1;
                continue;
            }
            const wait = service.listWorkerWaits(scope)
                .find((entry) => entry.waitId === park.waitId && entry.generation === park.generation);
            if (!wait) {
                retainObservation(park.meta, park.record);
                updateParkRecord(park.runId, { heldReason: "Coordinator generation is unverified; retained observation awaits reconciliation." });
                skipped += 1;
                continue;
            }
            if (wait.phase === "consumed" || wait.phase === "cancelled") {
                updateParkRecord(park.runId, { phase: phaseOf(wait.phase), heldReason: undefined });
                if (wait.phase === "consumed" && park.record.resumedBy) {
                    await settleResumedAttemptExitForParks({ attemptId: park.record.resumedBy, service,
                        ...(options.notify ? { notify: options.notify } : {}) }, [park]);
                }
                skipped += 1;
                continue;
            }
            if (wait.phase === "resuming" || (wait.phase === "held" && park.record.resumedBy)) {
                const attemptId = park.record.resumedBy ?? "";
                const attempt = attemptId ? readMeta(attemptId) : undefined;
                if (!attempt || isTerminalAttempt(attempt)) {
                    const settled = await settleResumedAttemptExitForParks({
                        attemptId: attemptId || park.runId,
                        service,
                        status: attempt ? effectiveStatus(attempt) : "missing",
                        ...(options.notify ? { notify: options.notify } : {}),
                    }, [park]);
                    if (settled.outcome === "settled" || settled.outcome === "deferred")
                        held += 1;
                    else
                        skipped += 1;
                    continue;
                }
                skipped += 1;
                continue;
            }
            if (wait.phase === "ready") {
                const outcome = await options.resume(park);
                if (outcome === "resumed")
                    resumed += 1;
                else if (outcome === "held")
                    held += 1;
                else
                    skipped += 1;
                continue;
            }
            if (wait.phase === "parking") {
                const recovered = await recoverStagedPark(park, service);
                if (recovered === "parked" || recovered === "ready")
                    resumed += 1;
                else if (recovered === "held")
                    held += 1;
                else
                    skipped += 1;
                continue;
            }
            if (phaseOf(wait.phase) !== park.phase)
                updateParkRecord(park.runId, { phase: phaseOf(wait.phase) });
            skipped += 1;
        }
        catch (error) {
            try {
                retainObservation(park.meta, park.record, park.record.resumedBy ? readMeta(park.record.resumedBy) : undefined);
            }
            catch (storageError) {
                options.notify?.(`Degraded supervision: observation not retained (${reasonOf(storageError)}).`, "warning");
            }
            updateParkRecord(park.runId, { heldReason: `Coordinator state is unverified (${reasonOf(error)}).` });
            options.notify?.(`Subagent ${park.runId}: wait reconciliation failed (${reasonOf(error)}).`, "warning");
            held += 1;
        }
    }
    return { resumed, held, skipped };
}
export function resumePrompt(park) {
    const note = park.record.continuationNote ?? "Continue the assignment you were working on.";
    return [
        "Your previous execution attempt parked while it waited on background operations, and they have now all reached a terminal outcome.",
        `Durable wait: ${park.waitId} generation ${park.generation}.`,
        "Read the terminal evidence for every task listed in that wait (bg_task_status / bg_task_log), interpret it yourself, and then acknowledge the result with acknowledge_operation_result naming the exact terminal revisions you read.",
        "Then continue the original assignment. The evidence decides what to do; it does not by itself mean the assignment succeeded.",
        `Next reasoning step recorded when you parked: ${note}`,
    ].join("\n");
}
export function childBridgeExtensionPath(packageDir) {
    return join(packageDir, "child-operations.ts");
}
export function launchedTaskIds(result) {
    return extractResultTaskIds(result);
}
