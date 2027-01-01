// Generated fixed launch domain from packages/pi-better-subagents/index.ts. Do not edit directly.
import { withHarnessCommands } from "./shared-harness-commands.domain.mjs";
import { taskDeadline } from "./shared-operation-coordinator/src/task-lifetime.domain.mjs";
import { shouldRestoreWorkObservation } from "./shared-work-client.mjs";
import { appendTimingWake, removeTimingReceipt, receiptTimingWake, timingWakeReceipt } from "./timing-notifications.domain.mjs";
import { embeddedRecipientTranscript, savedSubagentReceiptReader } from "./embedded-recipient.domain.mjs";
import { captureLaunchContext } from "./launch-context.domain.mjs";
import { captureForegroundModels, foregroundModels, newCatalogLaunch, withForegroundModels } from "./foreground-model-view.domain.mjs";
import { DirectOwner, ensureOwnedDirectory } from "./direct-owner.domain.mjs";
import { AsyncLocalStorage } from "node:async_hooks";
import { directStorage, sharedSubagentStorage } from "./session-store.domain.mjs";
import { subagentRuntimeMode, writeExecutionMode } from "./config.domain.mjs";
import { RUNTIME_MODE_STATUS_REQUEST, canFallbackToDirect, isExecutionOverride } from "./shared-runtime-mode.domain.mjs";
import { foregroundProfile, isHostedRuntime, waitForProfile } from "./shared-runtime-profile.domain.mjs";
import { FOREGROUND_EXECUTION_POLICY_TEXT } from "./shared-execution-policy.domain.mjs";
import { verifyManagedFallbackState } from "./managed-launch-client.domain.mjs";
import { createAssignmentProjector, projectAssignment } from "./assignment-projection.mjs";
import { historicalWaits, attentionRevision, attentionDismissed, dismissAttention } from "./historical-attention.domain.mjs";
import { registerAssignmentAttempt, commitAssignmentTerminal, readOutcome, receiptOutcome, outcomeTranscriptReceipt, inspectOutcome, createOutcomeHost, closeOutcomeHost, claimOutcome } from "./assignment-outcomes.domain.mjs";
import { currentSandboxPermissions } from "./permission-policy.domain.mjs";
import { assertWaitToolDependencies, createToolDescriptor, OPERATION_BRIDGE_ENV_KEYS, OPERATIONS_ENABLED_ENV } from "./operation-bridge-types.domain.mjs";
import { requestResumeAdmission } from "./worker-waits.domain.mjs";
import { Worker } from "node:worker_threads";
import { existsSync, writeFileSync, mkdirSync, renameSync, statSync } from "node:fs";
import * as PiCodingAgent from "@earendil-works/pi-coding-agent";
import * as PiTui from "@earendil-works/pi-tui";
import { CustomEditor } from "@earendil-works/pi-coding-agent";
import { initializeNavigatorPanels } from "./shared-navigator-panels.domain.mjs";
import { workObservation, onWorkObservation, workObservationStarted, workObservationFailure, hasWorkObservationContext, configureWorkObservation, configureDirectObservation, embeddedWorkObservation, warmWorkRuntime, activateWorkObservation, stopWorkObservation, observedAssignment, observedList, requestWorkDetail, observeWorkDetail, TERMINAL_NAVIGATOR_RETENTION_MS } from "./work-observation.domain.mjs";
import { withAssignmentObservations } from "./assignment-projection.mjs";
import { formatNavigatorHealthFacts } from "./health-surface.mjs";
import { localNavigatorLogs } from "./navigator-logs.domain.mjs";
import { matchesKey, Key, truncateToWidth } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { disposeBackgroundWorkNavigator, ensureBackgroundWorkNavigator, isNavigatorUiAvailable, refreshBackgroundWorkNavigator, refreshNavigatorScope, registerBackgroundWorkProvider, observeNavigatorLaunch, renderRegisteredWorkDetail, } from "./shared-navigator.domain.mjs";
import { childRuntimeCommand, spawnDetached } from "./spawn.domain.mjs";
import { parseRun, parseRunForLifecycle, resetParseRunCursor } from "./parse.domain.mjs";
import { finalizeRun as finalizeRunCore, reconcileInterruptedRun } from "./finalization.domain.mjs";
import { completeOwnedExit } from "./owned-exit.domain.mjs";
import { selectSessionByName } from "./session-selection.domain.mjs";
import { isWithinWorkspace } from "./workspace-scope.domain.mjs";
import { BUILTIN_TOOLS } from "./extensions.domain.mjs";
import { ORDINARY_TOOL_PROVIDERS, activeChildProviders, ordinaryChildConfig, addEditablePatch, loadConfig, writeDelegationMode, writeSubagentSettings, isConcurrencyCap, normalizeConcurrencyCap, normalizeLaunchMode, normalizeTools, resolveExtensionPath, configPath, selfDir, SAFE_DEFAULT_TOOLS, SAFE_CLEAN_TOOLS } from "./config.domain.mjs";
import { settingsHeight } from "./shared-harness-menu.domain.mjs";
import { createSubagentSettingsPage } from "./settings-page.domain.mjs";
import { deliverSubagentPrompt, effectiveSubagentSettings, subagentPromptSettings, subagentSettingsTool } from "./effective-settings.domain.mjs";
import { STEER_FILE_ENV, readSteerReceipt } from "./child-steer.domain.mjs";
import { continuationTimingParams, configuredMaxMinutes, decideTiming, describeTiming, DEFAULT_TIMING_MINUTES, emptyProgress, foldProgress, formatTimingLimits, isTimingMinutes, isProgressRelevantLine, resolveRunTiming, steerText, stuckAlertText, TIMING_ENV, timingParameterSchemas, toolWaitAlertText, validatedTimingMinutes, } from "./timing.domain.mjs";
import { readAppendedLines } from "./log-cursor.domain.mjs";
import { launchWorkflowAssignment } from "./workflow-assignment.domain.mjs";
import { DELEGATION_MODES, DELEGATION_MODE_REQUEST, isDelegationMode, normalizeDelegationMode } from "./delegation.domain.mjs";
import { resolveExtensions, extensionArgs } from "./extensions.domain.mjs";
import { prepareTaskRuntime, applyDirectApplicationLoadout, DEFAULT_TASK_PERMISSIONS, RUN_APPLICATION, SDK_BUILTIN_TOOLS } from "./task-policy.domain.mjs";
import { worktreePolicyNotice } from "./worktree-feedback.domain.mjs";
import { canonicalizePath, compileWritePolicy, describeSandboxSupport, takeRecoverySnapshot } from "./shared-sandbox-core.domain.mjs";
import { TASK_BUILTINS } from "./shared-task-sandbox.domain.mjs";
import { describeTaskTools, planTaskTools, selectEffectiveTaskTools } from "./subagent-tools.domain.mjs";
import { announceExecutionAdapter, describeSubagentProcessPolicy, effectiveWorkerProcessAccess, observeSandboxPermissions, resolveCommandSettings, resolveSubagentPermissions, } from "./permission-policy.domain.mjs";
import { basename, dirname, isAbsolute, join, sep } from "node:path";
import { baseDir, taskWorkspaceDir, sessionsDir, runDir, recordTaskRuntimeProvenance, recordLaunchAttempt, clearLaunchAttempt, logPathFor, promptPathFor, nextRunId, writeMeta, readMeta, isRunStorageBusy, listMetas, listActiveMetasForParent, shutdownChildIds, listMetasForOrigin, listMetasForParent, onMetaChanged, effectiveStatus, isFinalResultStatus, ownedByThisParent as ownedByFrontend, navigatorVisibleRuns, dismissRun, } from "./registry.domain.mjs";
import { captureProcessIdentity, extractChildEventFactsFromLog, loadHealthThresholdsFromConfig, isAbandonedByParent, needsMonitoring, observeRunHealth, realProcessProbe, reconcileRun, resetChildEventLogCursor, } from "./health.domain.mjs";
import { assignBatchJobNames, batchLaunchOutputSchema, batchLaunchResult, mergeJobOptions, nextBatchId, normalizeSessionSelector, planBatchLaunches, validateBatchPlan, } from "./batch.mjs";
import { formatCapacityRejectMessage, getSharedCapacityGate, } from "./capacity.mjs";
import { buildHealthCallbackDelivery } from "./completion.domain.mjs";
import { cancelCallbackBatch, getCallbackBatcher, packCallbackBatch, setCallbackBatchContext } from "./shared-callback-batcher.domain.mjs";
let managementPort;
let directNavigatorOwner;
const ownedByThisParent = (meta) => managementPort ? managementPort.owns(meta) : ownedByFrontend(meta);
const supervisedMetas = () => managementPort ? managementPort.supervised() : listMetasForParent(process.pid);
import { completionCallbackFields, failureAttentionFields, healthCallbackFields } from "./callback-fields.domain.mjs";
import { collectRunFailures, failurePath, markFailureAttentionDelivered, pendingFailureAttention } from "./failures.domain.mjs";
import { failureAttentionHandled, observeFailures } from "./shared-failure-observations.domain.mjs";
import { subagentListTool, subagentOutputTool, subagentResultTool, subagentStopTool, } from "./tools.domain.mjs";
import { stopRun } from "./stop.domain.mjs";
import { assembleOrphanedResult, assembleSubagentResult } from "./output-payload.domain.mjs";
import { waitForSubagentResult } from "./serial-wait.domain.mjs";
import { WIDGET_CLEAR, fmtElapsed, fmtSpend, fmtTokens, shortModel, isSpendCacheFresh, resolveHealthLogExtraction, withinRefreshFloor, } from "./widget.domain.mjs";
import { executeNavigatorClose, pendingNavigatorPark, buildNavigatorDetail, } from "./navigator.domain.mjs";
import { enforceRegistrySizeCapOnce, runDailyCleanupOnce } from "./cleanup.domain.mjs";
import { managedRuntimeRoot, selectContinuationRuntime } from "./continuation-runtime.domain.mjs";
import { ContinuationError, acquireConversationLease, assertContinuationExtensions, buildLaunchRecipe, planContinuation, } from "./continuation.domain.mjs";
import { createHash, randomUUID } from "node:crypto";
import { assertThinkingLevel, parseModelThinking } from "./thinking.domain.mjs";
import { absolutizeSkillPaths, configuredSkillExposure, describeSkillExposure, normalizeSkillExposure, resolveSkillExposure, skillLaunchArgs, } from "./skills.domain.mjs";
import { createAgentOperations } from "./agent-operations.domain.mjs";
import { createAgentSessionSettings } from "./agent-session-settings.domain.mjs";
import { clarifyCatalogRequest, createLaunchEnricher, blankCatalogSelector, hasCatalogSelector, loadLaunchSnapshot, readConsoleCatalog, noteCatalogHost, prepareCatalogJob, catalogDefaultNote, tiersForLaunch, } from "./catalog-runtime.domain.mjs";
import { registerSubagentsGoalProvider } from "./goal-provider.domain.mjs";
import { DEFAULT_WORKER_BRIDGE_TOOLS, PreSpawnResumeError, assertAssignmentPermissionScope, assertFinalResumeDispatch, releaseChild, cancelParkedWait, branchContains, captureWorkerPolicy, createOwnedAttemptStopper, childBridgeExtensionPath, childWriterLeaseEnv, createResumeOrchestration, createWorkerOperationsHost, finalizeWorkerParkAfterExit, manualResumeRefusal, ownerBindingFromContext, parkedWaitForRun, planWorkerBridgeTools, reconcileParkedWaits, resolveProductionSchemas, resumePrompt, settleResumedAttemptExit, } from "./worker-waits.domain.mjs";
import { defaultUserRoot } from "./catalog-store.domain.mjs";
import { suggestCatalogSetup } from "./catalog-setup.domain.mjs";
import { restrictContextFilesToWorktree } from "./shared-worktree-context.domain.mjs";
import { noteCatalogHostContext, closeCatalogHost } from "./catalog-host-admission.domain.mjs";
const SUBAGENT_MODE_ACTIONS = [
    { value: "execution direct", label: "execution direct", description: "Use foreground-owned workers for new launches" },
    { value: "execution managed", label: "execution managed", description: "Use the managed runtime for new launches" },
    { value: "execution auto", label: "execution auto", description: "Try managed first, then direct if the runtime is unavailable" },
    { value: "execution inherit", label: "execution inherit", description: "Use the Harness runtime default" },
    { value: "history", label: "history", description: "Inspect or cancel waits from other sessions" },
    { value: "history dismiss", label: "history dismiss", description: "Dismiss unchanged historical attention notices" },
    { value: "settings", label: "settings", description: "Open delegation, concurrency, and timing settings" },
    { value: "cap", label: "cap <number>", description: "Set a positive concurrent subagent limit for this session" },
    { value: "tool-wait", label: "tool-wait <minutes>", description: "Set the session tool-wait alert time; 0 turns it off" },
    { value: "stuck", label: "stuck <minutes>", description: "Set the session no-progress alert time; 0 turns it off" },
    { value: "reset", label: "reset", description: "Reset session mode, cap, and timing alerts to saved defaults" },
    { value: "mode manual", label: "mode manual", description: "Delegate only when explicitly requested" },
    { value: "mode adaptive", label: "mode adaptive", description: "Delegate substantial independent work" },
    { value: "mode coordinator", label: "mode coordinator", description: "Delegate role-owned work by default" },
    { value: "save", label: "save", description: "Save the current mode, cap, and timing alerts as defaults" },
];
export function subagentsArgumentCompletions(argumentPrefix) {
    const prefix = argumentPrefix.trimStart().toLowerCase();
    const matches = SUBAGENT_MODE_ACTIONS.filter((action) => action.value.startsWith(prefix));
    return matches.length > 0 ? [...matches] : null;
}
const SUBAGENT_TOOLS = [
    "subagent_spawn",
    "subagent_spawn_batch",
    "subagent_list",
    "subagent_settings",
    "subagent_output",
    "subagent_stop",
    "subagent_result",
    "agents_catalog",
];
const projectConfigDirName = typeof PiCodingAgent.CONFIG_DIR_NAME === "string"
    ? PiCodingAgent.CONFIG_DIR_NAME
    : ".pi";
const CATALOG_GUIDELINES = [
    "With an agent or role, omit model and thinking to launch on its default model and effort, which agents_catalog shows. Name a model or effort only for a stated reason, such as a task or workflow instruction, and never copy one from another role's runs.",
    "When a task, workflow, or skill instruction names a model or effort, translate that authoritative choice into the structured model and thinking arguments before spawning. The runtime does not parse prose, quoted model names, or comparisons, and copying a model into the child prompt does not change the launch.",
    "Optional agent, role, and alias select a catalog definition. Pass one named agent id (agent: \"agent.payments\") or one role by its short name (role: \"developer\"); the role.developer form also works. Pass an array of role names when one run was given more than one role: that call asks to choose one or split, and without a UI choice it returns clarification-needed and starts no child. Naming both an agent and a role does the same. One job's choice does not change another job. A named agent displays its defined name. A direct role displays the label allocated from the local run registry. Calls without agent or role keep the existing name and model chain.",
    "Catalog model and effort are resolved before the child starts. An unavailable explicit model or unsupported explicit effort does not launch and does not fall back. The catalog grants no tools, sandbox modes, extensions, or permissions.",
];
const SUBAGENT_ORCHESTRATION_GUIDELINES = [
    "Follow the Harness execution policy for concurrency; the active delegation mode determines whether to use subagents, not whether independent background commands can overlap.",
    "When a structured plan is active, follow the current delegation mode. Track delegated and foreground deliverables only when delegation is permitted and actually underway; continue unblocked foreground work and integrate results before marking work complete.",
    "Do not treat launching a subagent as completion of the parent milestone; relevant terminal results must be inspected and integrated before verification or completion.",
];
let uiCtx;
let activeCallbackOrigin;
let ticker;
let widgetNavActive = false;
let widgetNavSelectedId;
const spendCache = new Map();
const healthLogCache = new Map();
function logStatOf(id) {
    try {
        const st = statSync(logPathFor(id));
        return { size: st.size, mtimeMs: Math.trunc(st.mtimeMs) };
    }
    catch {
        return { size: 0 };
    }
}
function logSizeOf(id) {
    return logStatOf(id).size;
}
function callbackOriginFromContext(ctx) {
    let sessionId;
    try {
        sessionId = ctx.sessionManager?.getSessionId();
    }
    catch {
        sessionId = undefined;
    }
    return { cwd: ctx.cwd, sessionId, branchId: ctx.sessionManager?.getLeafId?.() ?? null };
}
function verifiedOriginFromContext(ctx) {
    if (!ctx?.sessionManager || typeof ctx.cwd !== "string")
        return undefined;
    try {
        const sessionId = ctx.sessionManager.getSessionId();
        return sessionId ? { cwd: ctx.cwd, sessionId } : undefined;
    }
    catch {
        return undefined;
    }
}
const NO_ACTIVE_SESSION_REASON = "active session identity is unavailable";
function callbackSuppressionReason(meta, active = activeCallbackOrigin) {
    const origin = meta.callbackOrigin;
    if (origin) {
        if (!active)
            return NO_ACTIVE_SESSION_REASON;
        if (origin.cwd !== active.cwd)
            return `origin cwd ${origin.cwd} does not match active cwd ${active.cwd}`;
        if (origin.sessionId && origin.sessionId !== active.sessionId) {
            return `origin session ${origin.sessionId} does not match active session ${active.sessionId ?? "unknown"}`;
        }
        const recipient = meta.assignment?.recipient;
        if (recipient && (recipient.sessionId !== active.sessionId || recipient.workspace !== active.cwd)) {
            return `origin session ${recipient.sessionId} does not match the active recipient scope`;
        }
        if (recipient?.branchId && (!uiCtx || !branchContains(uiCtx, recipient.branchId))) {
            return `origin branch ${recipient.branchId} is not active`;
        }
        if (meta.operations?.resumeLaunchToken && meta.operations.branchId
            && (!uiCtx || !branchContains(uiCtx, meta.operations.branchId))) {
            return `origin branch ${meta.operations.branchId} is not active`;
        }
        return undefined;
    }
    if (active && meta.cwd !== active.cwd) {
        return `legacy run cwd ${meta.cwd} does not match active cwd ${active.cwd}`;
    }
    return undefined;
}
function belongsToActiveNavigatorSession(meta) {
    const active = activeCallbackOrigin;
    if (!active)
        return false;
    return belongsToOrigin(meta, active);
}
function belongsToOrigin(meta, active) {
    const origin = meta.callbackOrigin;
    if (origin) {
        if (origin.cwd !== active.cwd)
            return false;
        if (origin.sessionId || active.sessionId)
            return origin.sessionId === active.sessionId;
        return true;
    }
    if (active.sessionId)
        return false;
    return meta.cwd === active.cwd;
}
function hasSelfProcessIdentity(meta) {
    return meta.pid === process.pid || meta.pgid === process.pid;
}
const directlySupervisedRunIds = new Set();
function interruptCurrentSessionSubagents(reason, ctx) {
    const origin = callbackOriginFromContext(ctx);
    const now = Date.now();
    const interrupted = [];
    for (const id of shutdownChildIds()) {
        try {
            const meta = readMeta(id);
            if (!meta || (meta.status !== "running" && meta.status !== "orphaned"))
                continue;
            if (meta.id !== id || meta.management || !ownedByThisParent(meta))
                continue;
            if (!belongsToOrigin(meta, origin) || hasSelfProcessIdentity(meta))
                continue;
            meta.supervisionInterruptedAt = now;
            meta.supervisionInterruptedReason = reason;
            writeMeta(meta);
            interrupted.push(meta);
        }
        catch { }
        spendCache.delete(id);
        healthLogCache.delete(id);
        resetChildEventLogCursor(id);
    }
    return interrupted;
}
function warnInterruptedSubagents(ctx, interrupted, reason) {
    if (interrupted.length === 0)
        return;
    const count = interrupted.length;
    const label = count === 1 ? "1 subagent run is" : `${count} subagent runs are`;
    const ids = interrupted.slice(0, 3).map((meta) => meta.id).join(", ") + (count > 3 ? ", …" : "");
    const verb = reason === "reload" ? "reload" : "session shutdown";
    const guidance = reason === "reload"
        ? "The reloaded session resumes supervision and reports the result; use subagent_stop to end it instead."
        : "They keep running detached and stay readable with subagent_result/subagent_output; use subagent_stop to end one.";
    try {
        ctx.ui.notify(`Subagent ${label} still running (${ids}) — ${verb} no longer kills delegated work. ${guidance}`, "warning");
    }
    catch { }
}
let sessionTornDown = false;
let outcomeHost = createOutcomeHost();
const outcomeAdmission = new Map();
const outcomeEnqueuing = new Set();
let outcomeRetry;
const pendingRecipientRecovery = new Map();
const inactiveRecipients = new Set();
const observedRecipientRows = new Map();
function cancelOutcomeRetry() {
    if (outcomeRetry)
        clearTimeout(outcomeRetry);
    outcomeRetry = undefined;
}
function scheduleOutcomeRetry(pi) {
    if (sessionTornDown || !hasWorkObservationContext() || pendingRecipientRecovery.size === inactiveRecipients.size) {
        cancelOutcomeRetry();
    }
    else if (!outcomeRetry) {
        outcomeRetry = setTimeout(() => {
            outcomeRetry = undefined;
            recoverAssignmentOutcomes(pi);
        }, 1000);
        outcomeRetry.unref();
    }
}
function trackRecipientRecovery(id, kind) {
    let pending = pendingRecipientRecovery.get(id);
    if (!pending)
        pendingRecipientRecovery.set(id, pending = new Set());
    pending.add(kind);
}
function finishRecipientRecovery(id, kind) {
    const pending = pendingRecipientRecovery.get(id);
    pending?.delete(kind);
    if (!pending?.size) {
        pendingRecipientRecovery.delete(id);
        inactiveRecipients.delete(id);
        if (pendingRecipientRecovery.size === inactiveRecipients.size)
            cancelOutcomeRetry();
    }
}
function isConversationIdentityReason(reason) {
    return reason === NO_ACTIVE_SESSION_REASON
        || reason.startsWith("origin session ")
        || reason.startsWith("origin branch ")
        || reason.startsWith("origin cwd ")
        || reason.startsWith("legacy run cwd ");
}
function markCompletionCallbackSuppressed(id, reason, now = Date.now()) {
    if (sessionTornDown && reason === NO_ACTIVE_SESSION_REASON)
        return;
    const meta = readMeta(id);
    if (!meta)
        return;
    writeMeta(meta, { patch: current => {
            if (current.completionCallbackSentAt !== undefined || current.completionCallbackSuppressedAt !== undefined)
                return;
            if ((current.supervisionInterruptedAt !== undefined || current.operations?.resumeLaunchToken)
                && isConversationIdentityReason(reason))
                return;
            return { completionCallbackSuppressedAt: now, completionCallbackSuppressedReason: reason };
        } });
}
function markCompletionCallbackSent(id, now) {
    const meta = readMeta(id);
    if (!meta)
        return;
    writeMeta(meta, { patch: current => current.completionCallbackSentAt === undefined && current.completionCallbackSuppressedAt === undefined
            ? { completionCallbackSentAt: now } : undefined,
    });
}
function enqueueCompletionCallback(pi, id) {
    const meta = readMeta(id);
    if (meta?.assignment) {
        try {
            const outcome = commitAssignmentTerminal(meta);
            if (managementPort)
                return;
            if (outcome) {
                void enqueueAssignmentOutcome(pi, meta);
                return;
            }
            return;
        }
        catch (error) {
            try {
                uiCtx?.ui?.notify(`Assignment outcome could not commit: ${String(error)}`, "warning");
            }
            catch { }
            return;
        }
    }
    if (managementPort)
        return;
    if (!meta
        || meta.callback === false
        || meta.completionCallbackPendingAt === undefined
        || meta.completionCallbackSentAt !== undefined
        || meta.completionCallbackSuppressedAt !== undefined)
        return;
    const state = collectRunFailures(id, meta.cwd, true);
    const due = pendingFailureAttention(state, Date.now(), { terminal: true });
    getCallbackBatcher(pi).enqueue({
        ...completionCallbackFields(meta, state, due?.incidents ?? []),
        callback: true,
        isDelivered: AsyncLocalStorage.bind(() => {
            const current = readMeta(id);
            return current?.completionCallbackSentAt !== undefined
                || current?.completionCallbackSuppressedAt !== undefined;
        }),
        getSuppressionReason: AsyncLocalStorage.bind(() => {
            const current = readMeta(id);
            if (!current)
                throw new Error("Subagent metadata is unavailable; defer completion");
            return callbackSuppressionReason(current);
        }),
        onDelivered: AsyncLocalStorage.bind((at) => {
            const state = collectRunFailures(id, meta.cwd, true);
            const due = pendingFailureAttention(state, at, { terminal: true });
            if (due) {
                markFailureAttentionDelivered(failurePath(id), due, at);
                if (due.incidents.some((incident) => pendingFailureAttention(collectRunFailures(id, meta.cwd, true), at, { terminal: true })?.incidents.includes(incident)))
                    return;
            }
            markCompletionCallbackSent(id, at);
        }),
        onSuppressed: AsyncLocalStorage.bind((reason, at) => markCompletionCallbackSuppressed(id, reason, at)),
    });
}
async function enqueueAssignmentOutcome(pi, meta) {
    if (outcomeEnqueuing.has(meta.id))
        return;
    outcomeEnqueuing.add(meta.id);
    try {
        await tryEnqueueAssignmentOutcome(pi, meta);
    }
    catch (error) {
        try {
            deferOutcome(meta, `Outcome reconciliation failed: ${String(error)}`);
        }
        catch { }
    }
    finally {
        outcomeEnqueuing.delete(meta.id);
    }
}
function deferOutcome(meta, reason) {
    const current = readMeta(meta.id);
    if (!current || current.outcomeDeliveryDeferredReason === reason)
        return;
    current.outcomeDeliveryDeferredReason = reason;
    writeMeta(current);
}
async function tryEnqueueAssignmentOutcome(pi, meta) {
    const outcome = readOutcome(meta);
    const ctx = uiCtx;
    if (!outcome || outcome.deliveryReceipt || outcome.disposition)
        return;
    if (!ctx || meta.callback === false || typeof ctx.sessionManager?.getBranch !== "function") {
        deferOutcome(meta, meta.callback === false ? "Assignment callbacks are disabled."
            : "Recorded parent transcript is unavailable; automatic reconciliation will retry.");
        return;
    }
    const active = ownerBindingFromContext(ctx);
    if (active.sessionId !== outcome.recipient.sessionId || active.workspace !== outcome.recipient.workspace
        || (outcome.recipient.branchId && !ctx.sessionManager.getBranch().some((entry) => entry.id === outcome.recipient.branchId))) {
        deferOutcome(meta, "Recorded parent session, workspace or branch is inactive; automatic reconciliation will retry.");
        return;
    }
    const prior = outcomeTranscriptReceipt(ctx.sessionManager.getBranch(), outcome.eventId);
    if (prior) {
        receiptOutcome(meta, prior);
        return;
    }
    const deliveryHost = outcomeHost;
    const workflowBudgetMs = 25_000;
    const gate = await requestResumeAdmission(pi, active, {
        timeoutMs: active.goalId || outcome.recipient.goalId ? workflowBudgetMs : 50,
        pendingTimeoutMs: workflowBudgetMs,
    });
    outcomeAdmission.set(outcome.eventId, () => gate.allowed ? gate.isCurrent?.() !== false : !active.goalId && !outcome.recipient.goalId && gate.revision === -1);
    if (!gate.allowed && (active.goalId || outcome.recipient.goalId || gate.revision !== -1)) {
        if (sessionTornDown || outcomeHost !== deliveryHost || uiCtx !== ctx || callbackSuppressionReason(meta)
            || (outcome.recipient.branchId && !ctx.sessionManager.getBranch().some(entry => entry.id === outcome.recipient.branchId))) {
            deferOutcome(meta, "Recorded parent delivery scope changed; automatic reconciliation will retry.");
            return;
        }
        if (!ctx.isIdle()) {
            deferOutcome(meta, "Waiting for an idle parent to append the outcome without starting a turn.");
            return;
        }
        if (!claimOutcome(meta, deliveryHost)) {
            deferOutcome(meta, "Outcome dispatch is owned by another host; automatic reconciliation will retry.");
            return;
        }
        const details = { completionEventIds: [outcome.eventId] };
        const packed = packCallbackBatch([{
                source: "subagent", id: outcome.eventId, inspectId: meta.id, receiptId: outcome.eventId,
                label: meta.name ?? meta.id, status: outcome.outcome, outcome: outcome.reason,
                detailTool: "subagent_result", callback: true,
            }]);
        try {
            await pi.sendMessage({ customType: "background-completion-batch", display: true,
                content: `${packed.text}\nAutomatic continuation: ${gate.reason}`, details }, { triggerTurn: false });
        }
        catch (error) {
            details.completionEventIds.length = 0;
            throw error;
        }
        const entry = outcomeTranscriptReceipt(ctx.sessionManager.getBranch(), outcome.eventId);
        if (!entry)
            throw new Error("Awaiting durable recipient transcript receipt.");
        receiptOutcome(meta, entry);
        markCompletionCallbackSent(meta.id, Date.now());
        deferOutcome(meta);
        try {
            ctx.ui?.notify(`${meta.name ?? meta.id}: ${outcome.outcome}. Automatic continuation: ${gate.reason}. Inspect subagent_result.`, outcome.outcome === "failed" ? "warning" : "info");
        }
        catch { }
        return;
    }
    if (sessionTornDown || outcomeHost !== deliveryHost || !uiCtx || callbackSuppressionReason(meta)
        || !outcomeAdmission.get(outcome.eventId)?.()) {
        deferOutcome(meta, "Parent delivery authority changed; automatic reconciliation will retry.");
        return;
    }
    if (!claimOutcome(meta, outcomeHost)) {
        deferOutcome(meta, "Outcome dispatch is owned by another host; automatic reconciliation will retry.");
        return;
    }
    deferOutcome(meta);
    getCallbackBatcher(pi).enqueue({
        source: "subagent", id: outcome.eventId, inspectId: meta.id, receiptId: outcome.eventId,
        label: meta.name ?? meta.id,
        status: outcome.outcome, outcome: outcome.reason, detailTool: "subagent_result", callback: true,
        isDelivered: () => Boolean(readOutcome(meta)?.deliveryReceipt),
        getSuppressionReason: () => {
            if (outcomeHost !== deliveryHost || !uiCtx || callbackSuppressionReason(meta))
                throw new Error("Recorded parent is inactive; retain outcome.");
            if ((outcome.recipient.branchId && !uiCtx.sessionManager.getBranch().some((entry) => entry.id === outcome.recipient.branchId)) || !outcomeAdmission.get(outcome.eventId)?.())
                throw new Error("Parent delivery authority changed; retain outcome.");
            return undefined;
        },
        onDelivered: (at) => {
            const entry = uiCtx && outcomeTranscriptReceipt(uiCtx.sessionManager.getBranch(), outcome.eventId);
            if (!entry)
                throw new Error("Awaiting durable recipient transcript receipt.");
            receiptOutcome(meta, entry);
            markCompletionCallbackSent(meta.id, at);
        },
    });
}
function recoverAssignmentOutcomes(pi) {
    try {
        recoverPendingRecipients(pi);
    }
    finally {
        scheduleOutcomeRetry(pi);
    }
}
function recoverPendingRecipients(pi) {
    for (const [id, pending] of pendingRecipientRecovery) {
        if (inactiveRecipients.has(id))
            continue;
        const meta = readMeta(id);
        if (!meta) {
            pendingRecipientRecovery.delete(id);
            continue;
        }
        if (callbackSuppressionReason(meta)?.startsWith("origin branch ")) {
            inactiveRecipients.add(id);
            if (pending.has("assignment"))
                void enqueueAssignmentOutcome(pi, meta);
            continue;
        }
        if (pending.has("timing")) {
            replayTimingWakes(pi, meta);
            if (!meta.timing?.pendingWakes?.some(wake => !timingWakeReceipt(id, wake.key)))
                finishRecipientRecovery(id, "timing");
        }
        if (pending.has("health")) {
            if ((meta.status !== "orphaned" && meta.status !== "lost") || isHealthCallbackHandled(meta, meta.status))
                finishRecipientRecovery(id, "health");
            else
                deliverHealthCallback(pi, meta, meta.status, Date.now());
        }
        if (pending.has("failure"))
            deliverFailureAttention(pi, meta, Date.now());
        if (pending.has("completion")) {
            if (meta.completionCallbackSentAt !== undefined || meta.completionCallbackSuppressedAt !== undefined)
                finishRecipientRecovery(id, "completion");
            else
                enqueueCompletionCallback(pi, id);
        }
        if (pending.has("assignment")) {
            try {
                const outcome = readOutcome(meta);
                if (outcome?.deliveryReceipt || outcome?.disposition)
                    finishRecipientRecovery(id, "assignment");
                else if (outcome)
                    void enqueueAssignmentOutcome(pi, meta);
            }
            catch { }
        }
    }
}
function observeRecipientNotifications(pi) {
    const observation = workObservation();
    if (sessionTornDown || observation?.status !== "ready")
        return;
    const ids = new Set();
    for (const row of observation.rows) {
        const meta = row.meta;
        ids.add(meta.id);
        const revision = JSON.stringify(row);
        if (observedRecipientRows.get(meta.id) === revision)
            continue;
        observedRecipientRows.set(meta.id, revision);
        inactiveRecipients.delete(meta.id);
        if (meta.timing?.pendingWakes?.length)
            trackRecipientRecovery(meta.id, "timing");
        if (!meta.assignment && meta.completionCallbackPendingAt !== undefined && meta.completionCallbackSentAt === undefined && meta.completionCallbackSuppressedAt === undefined
            && (meta.management || ownedByThisParent(meta) || (meta.supervisionInterruptedAt !== undefined && isAbandonedByParent(meta, realProcessProbe))))
            trackRecipientRecovery(meta.id, "completion");
        if ((meta.status === "orphaned" || meta.status === "lost") && !isHealthCallbackHandled(meta, meta.status))
            trackRecipientRecovery(meta.id, "health");
        if (meta.assignment && ["completed", "failed", "killed", "lost"].includes(meta.status))
            trackRecipientRecovery(meta.id, "assignment");
        if (row.failurePending || ["running", "orphaned", "lost"].includes(meta.status))
            deliverFailureAttention(pi, meta, Date.now());
    }
    for (const id of observedRecipientRows.keys())
        if (!ids.has(id))
            observedRecipientRows.delete(id);
    recoverAssignmentOutcomes(pi);
}
function recoverCompletionCallbacks(pi) {
    observeRecipientNotifications(pi);
}
function deliverFailureAttention(pi, meta, now) {
    if (managementPort)
        return;
    if (!pi || meta.callback === false || callbackSuppressionReason(meta))
        return;
    if ((meta.status === "orphaned" || meta.status === "lost") && !isHealthCallbackHandled(meta, meta.status))
        return;
    const state = collectRunFailures(meta.id, meta.cwd, meta.status !== "running" && meta.status !== "orphaned");
    const pending = pendingFailureAttention(state, now, { deferObservationGaps: meta.status === "running" });
    if (!pending) {
        finishRecipientRecovery(meta.id, "failure");
        return;
    }
    if ((meta.status !== "running" && meta.status !== "orphaned" && meta.completionCallbackPendingAt !== undefined
        && meta.completionCallbackSentAt === undefined && meta.completionCallbackSuppressedAt === undefined))
        return;
    trackRecipientRecovery(meta.id, "failure");
    void getCallbackBatcher(pi).deliverUrgent({
        ...failureAttentionFields(meta, state, pending),
        isDelivered: () => failureAttentionHandled(collectRunFailures(meta.id, meta.cwd), pending.incidents),
        getSuppressionReason: () => {
            const current = readMeta(meta.id);
            if (!current)
                throw new Error("Subagent metadata is unavailable; defer failure notification");
            return callbackSuppressionReason(current);
        },
        onDelivered: (at) => { markFailureAttentionDelivered(failurePath(meta.id), pending, at); finishRecipientRecovery(meta.id, "failure"); },
    });
}
function markHealthCallbackSuppressed(meta, status, reason, now) {
    if (isConversationIdentityReason(reason))
        return;
    writeMeta(meta, { patch: current => {
            if (isHealthCallbackHandled(current, status))
                return;
            return status === "orphaned"
                ? { orphanedCallbackSuppressedAt: now, orphanedCallbackSuppressedReason: reason }
                : { lostCallbackSuppressedAt: now, lostCallbackSuppressedReason: reason };
        } });
}
function isHealthCallbackHandled(meta, status) {
    return status === "orphaned"
        ? meta.orphanedCallbackSentAt !== undefined || meta.orphanedCallbackSuppressedAt !== undefined
        : meta.lostCallbackSentAt !== undefined || meta.lostCallbackSuppressedAt !== undefined;
}
function spendFor(id, now) {
    const cached = spendCache.get(id);
    if (withinRefreshFloor(cached, now)) {
        return { usage: cached.usage, tool: cached.tool };
    }
    const logSize = logSizeOf(id);
    if (isSpendCacheFresh(cached, now, logSize)) {
        return { usage: cached.usage, tool: cached.tool };
    }
    const r = parseRun(id);
    const snap = {
        usage: r.usage,
        tool: r.toolCalls.length ? r.toolCalls[r.toolCalls.length - 1] : null,
        refreshedAt: now,
        logSize,
    };
    spendCache.set(id, snap);
    return { usage: snap.usage, tool: snap.tool };
}
function observeWidgetHealth(meta, now, displayStatus) {
    try {
        const cached = healthLogCache.get(meta.id);
        const { size: logSize, mtimeMs } = withinRefreshFloor(cached, now)
            ? { size: cached.logSize, mtimeMs: cached.mtimeMs }
            : logStatOf(meta.id);
        const resolved = resolveHealthLogExtraction(cached, { logSize, mtimeMs, now }, () => extractChildEventFactsFromLog(meta.id, { now }));
        if (!resolved.hit) {
            healthLogCache.set(meta.id, {
                facts: resolved.facts,
                rawLog: resolved.rawLog,
                logSize,
                mtimeMs,
                refreshedAt: now,
            });
        }
        const status = displayStatus ?? meta.status;
        return observeRunHealth({
            status,
            now,
            facts: resolved.facts,
            rawLog: resolved.rawLog,
            thresholds: loadHealthThresholdsFromConfig(),
            startedAt: meta.startedAt,
        });
    }
    catch {
        return undefined;
    }
}
function syncWidgetNavSelection(running) {
    if (!widgetNavActive)
        return;
    if (running.length === 0) {
        widgetNavActive = false;
        widgetNavSelectedId = undefined;
        return;
    }
    if (!widgetNavSelectedId || !running.some((m) => m.id === widgetNavSelectedId)) {
        widgetNavSelectedId = running[running.length - 1]?.id;
    }
}
function renderWidget() {
    const ctx = uiCtx;
    if (!ctx)
        return;
    try {
        if (!ctx.hasUI)
            return;
    }
    catch {
        if (uiCtx === ctx)
            uiCtx = undefined;
        return;
    }
    updateNavigatorFooter(ctx);
    try {
        ctx.ui.setWidget("subagents", WIDGET_CLEAR);
    }
    catch { }
    spendCache.clear();
    healthLogCache.clear();
    resetChildEventLogCursor();
    resetParseRunCursor();
    stopTicker();
}
function ensureTicker() {
    if (!uiCtx?.hasUI)
        return;
    renderWidget();
}
function stopTicker() {
    if (ticker) {
        clearInterval(ticker);
        ticker = undefined;
    }
}
const HEALTH_TICK_MS = 15_000;
let healthTicker;
let managedHealthClose;
let healthPi;
let recoverWorkerWaitsAfterExit;
function deliverHealthCallback(pi, meta, status, now) {
    if (managementPort)
        return;
    if (!pi)
        return;
    if (isHealthCallbackHandled(meta, status))
        return;
    if (callbackSuppressionReason(meta))
        return;
    const callback = meta.callback !== false;
    const label = meta.name ? `${meta.name} (${meta.id})` : meta.id;
    const failureState = collectRunFailures(meta.id, meta.cwd, status === "lost");
    const attention = pendingFailureAttention(failureState, now, { terminal: status === "lost" });
    const delivery = buildHealthCallbackDelivery({ id: meta.id, label, status, callback });
    if (!delivery) {
        const current = readMeta(meta.id);
        if (!current || current.status !== status || isHealthCallbackHandled(current, status) || callbackSuppressionReason(current))
            return;
        meta = current;
        if (!uiCtx?.hasUI)
            return;
        const notice = status === "orphaned"
            ? `Subagent ${label} lost supervision - related processes may still be alive (orphaned).`
            : `Subagent ${label} is lost - no related process remains and no terminal result was observed.`;
        try {
            uiCtx.ui.notify(notice, "warning");
        }
        catch {
            return;
        }
        writeMeta(meta, { patch: current => {
                if (current.status !== status || isHealthCallbackHandled(current, status) || callbackSuppressionReason(current))
                    return;
                return status === "orphaned" ? { orphanedCallbackSentAt: now } : { lostCallbackSentAt: now };
            } });
        return;
    }
    void getCallbackBatcher(pi).deliverUrgent({
        ...healthCallbackFields(meta, status, failureState, delivery.content, attention?.incidents ?? []),
        isDelivered: () => {
            const current = readMeta(meta.id);
            if (!current)
                throw new Error("Subagent metadata is unavailable; defer health notification");
            return isHealthCallbackHandled(current, status);
        },
        getSuppressionReason: () => {
            const current = readMeta(meta.id);
            if (!current)
                throw new Error("Subagent metadata is unavailable; defer health notification");
            return callbackSuppressionReason(current);
        },
        onDelivered: (at) => {
            const current = readMeta(meta.id);
            if (!current || isHealthCallbackHandled(current, status))
                return;
            if (attention) {
                markFailureAttentionDelivered(failurePath(meta.id), attention, at);
                if (attention.incidents.some((incident) => pendingFailureAttention(collectRunFailures(meta.id, meta.cwd), at, { terminal: true })?.incidents.includes(incident)))
                    return;
            }
            writeMeta(current, { patch: current => {
                    if (isHealthCallbackHandled(current, status))
                        return;
                    return status === "orphaned" ? { orphanedCallbackSentAt: at } : { lostCallbackSentAt: at };
                } });
        },
        onSuppressed: (reason, at) => {
            const current = readMeta(meta.id);
            if (!current || isHealthCallbackHandled(current, status))
                return;
            markHealthCallbackSuppressed(current, status, reason, at);
        },
    });
}
const progressCache = new Map();
function steerPathFor(id) {
    return join(runDir(id), "steer.json");
}
function childSteerExtensionPath() {
    return join(selfDir(), "child-steer.ts");
}
function readProgress(meta) {
    let entry = progressCache.get(meta.id);
    const read = readAppendedLines(logPathFor(meta.id), entry?.cursor);
    if (!entry || read.restarted) {
        entry = { state: emptyProgress(meta.startedAt, meta.timing?.openCalls ?? meta.timing?.inFlight) };
    }
    if (read.error === undefined)
        entry.cursor = read.cursor;
    for (const line of read.lines) {
        if (!isProgressRelevantLine(line))
            continue;
        let event;
        try {
            event = JSON.parse(line);
        }
        catch {
            continue;
        }
        if (event && typeof event === "object")
            foldProgress(entry.state, event);
    }
    progressCache.set(meta.id, entry);
    return entry.state;
}
function patchTiming(id, patch) {
    const current = readMeta(id);
    if (!current?.timing)
        return undefined;
    current.timing = { ...current.timing, ...patch };
    for (const key of Object.keys(patch)) {
        if (patch[key] === undefined)
            delete current.timing[key];
    }
    writeMeta(current);
    return current;
}
function requestSteer(meta, now) {
    const path = steerPathFor(meta.id);
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify({ id: `deadline:${meta.id}`, text: steerText(meta.timing, meta.startedAt), at: now }));
    renameSync(tmp, path);
}
function timingLabel(meta) {
    return meta.name ? `${meta.name} (${meta.id})` : meta.id;
}
function fmtWindow(ms) {
    const minutes = Math.round(ms / 60_000);
    return minutes >= 1 ? `${minutes}m` : `${Math.max(1, Math.round(ms / 1000))}s`;
}
function sameOpenCalls(a, b) {
    return a !== undefined && a.length === b.length && a.every((call, index) => {
        const next = b[index];
        return next !== undefined && call.id === next.id && call.since === next.since
            && call.name === next.name && call.command === next.command;
    });
}
function deliverTimingWake(pi, meta, kind, key, content, isHandled, markHandled) {
    if (meta.purpose === "supervision") {
        markHandled(Date.now());
        return;
    }
    if (managementPort) {
        foldTimingWakeReceipts(readMeta(meta.id) ?? meta);
        if (isHandled(readMeta(meta.id) ?? meta))
            return;
        const receipt = timingWakeReceipt(meta.id, key);
        if (receipt !== undefined) {
            markHandled(receipt);
            return;
        }
        const current = readMeta(meta.id);
        const pending = (current?.timing?.pendingWakes ?? []).filter(wake => timingWakeReceipt(meta.id, wake.key) === undefined);
        const next = appendTimingWake(pending, { kind, key, content });
        if (next !== pending)
            patchTiming(meta.id, { pendingWakes: next });
        return;
    }
    if (callbackSuppressionReason(meta))
        return;
    try {
        uiCtx?.ui.notify(content, "warning");
    }
    catch { }
    if (!pi || meta.callback === false) {
        markHandled(Date.now());
        return;
    }
    void getCallbackBatcher(pi).deliverUrgent({
        source: "subagent",
        receiptId: `timing:${meta.id}:${key}`,
        id: meta.id,
        label: timingLabel(meta),
        status: key,
        customType: `subagent-${kind}`,
        content,
        detailTool: "subagent_result",
        isDelivered: () => {
            const current = readMeta(meta.id);
            if (!current)
                throw new Error("Subagent metadata is unavailable; defer timing notification");
            return isHandled(current);
        },
        getSuppressionReason: () => {
            const current = readMeta(meta.id);
            if (!current)
                throw new Error("Subagent metadata is unavailable; defer timing notification");
            return callbackSuppressionReason(current);
        },
        onDelivered: (at) => markHandled(at),
        onSuppressed: () => { },
    });
}
function replayTimingWakes(pi, meta) {
    if (managementPort || callbackSuppressionReason(meta))
        return;
    meta = readMeta(meta.id) ?? meta;
    for (const wake of meta.timing?.pendingWakes ?? []) {
        if (timingWakeHandled(meta, wake.key))
            continue;
        const eventId = `timing:${meta.id}:${wake.key}`;
        const entries = uiCtx?.sessionManager?.getBranch?.() ?? [];
        const receipt = entries.some((entry) => {
            const message = entry.type === "custom_message" ? entry : entry.type === "message" && entry.message?.role === "custom" ? entry.message : undefined;
            return message?.customType === `subagent-${wake.kind}` && message.details?.urgentEventId === eventId;
        });
        if (receipt) {
            receiptTimingWake(meta.id, wake.key, Date.now());
            continue;
        }
        deliverTimingWake(pi, meta, wake.kind, wake.key, wake.content, () => timingWakeHandled(readMeta(meta.id) ?? meta, wake.key), at => receiptTimingWake(meta.id, wake.key, at));
    }
}
function timingWakeHandled(meta, key) {
    if (timingWakeReceipt(meta.id, key) !== undefined)
        return true;
    if (key === "deadline")
        return meta.timing?.deadlineWakeSentAt !== undefined;
    if (key.startsWith("tool-wait:"))
        return (meta.timing?.toolWaitAlerted ?? []).includes(key.slice(10));
    if (key.startsWith("stuck:"))
        return meta.timing?.stuckWakeSentAt !== undefined && (meta.timing.stuckAnchorAt ?? 0) >= Number(key.slice(6));
    return false;
}
function foldTimingWakeReceipts(meta) {
    const pending = meta.timing?.pendingWakes ?? [];
    const acknowledged = pending.filter(wake => wake.key !== "timing-overflow" && timingWakeReceipt(meta.id, wake.key) !== undefined);
    if (!acknowledged.length || !meta.timing)
        return;
    const patch = { ...meta.timing, pendingWakes: pending.filter(wake => !acknowledged.includes(wake)) };
    for (const wake of acknowledged) {
        const at = timingWakeReceipt(meta.id, wake.key);
        if (wake.kind === "deadline")
            patch.deadlineWakeSentAt = at;
        if (wake.kind === "stuck") {
            patch.stuckWakeSentAt = at;
            patch.stuckAnchorAt = Math.max(patch.stuckAnchorAt ?? 0, Number(wake.key.slice(6)));
        }
        if (wake.kind === "tool-wait")
            patch.toolWaitAlerted = [...new Set([...(patch.toolWaitAlerted ?? []), wake.key.slice(10)])];
    }
    patchTiming(meta.id, patch);
    for (const wake of acknowledged)
        removeTimingReceipt(meta.id, wake.key);
}
function stopForTiming(pi, id, reason, now) {
    if (!patchTiming(id, { stopReason: reason, stoppedAt: now }))
        return false;
    const outcome = stopRun(id, { now: () => now });
    if (outcome.action !== "stopped") {
        patchTiming(id, { stopReason: undefined, stoppedAt: undefined });
        progressCache.delete(id);
        if (pi && outcome.action === "finalized")
            enqueueCompletionCallback(pi, id);
        return outcome.action === "finalized";
    }
    const current = readMeta(id);
    if (current) {
        writeMeta(current, { patch: latest => latest.callback !== false && latest.completionCallbackPendingAt === undefined
                && latest.completionCallbackSentAt === undefined && latest.completionCallbackSuppressedAt === undefined
                ? { completionCallbackPendingAt: now } : undefined,
        });
    }
    progressCache.delete(id);
    if (current && !callbackSuppressionReason(current)) {
        const note = describeTiming({ ...current, status: current.status });
        try {
            uiCtx?.ui.notify(`Subagent ${timingLabel(current)} ${note?.short ?? `stopped: ${reason}`}.`, "warning");
        }
        catch { }
    }
    if (pi)
        enqueueCompletionCallback(pi, id);
    renderWidget();
    return true;
}
function enforceTiming(pi, meta, now) {
    const timing = meta.timing;
    if (!timing)
        return false;
    if ((meta.status === "running" || meta.status === "orphaned") && now >= (timing.lifetimeAt ?? taskDeadline(meta.startedAt))) {
        return stopForTiming(pi, meta.id, "ceiling", now);
    }
    if (timing.stopReason)
        return false;
    if (meta.status === "orphaned") {
        return timing.ceilingAt !== undefined && now >= timing.ceilingAt ? stopForTiming(pi, meta.id, "ceiling", now) : false;
    }
    if (meta.status !== "running")
        return false;
    const needsProgress = timing.stuckMs !== undefined || timing.toolWaitMs !== undefined || timing.deadlineAt !== undefined;
    const progress = needsProgress ? readProgress(meta) : undefined;
    const patch = {};
    if (progress?.lastProgressAt !== undefined && progress.lastProgressAt > (timing.lastProgressAt ?? 0))
        patch.lastProgressAt = progress.lastProgressAt;
    if (progress) {
        const openCalls = [...progress.open.entries()].map(([id, call]) => ({
            id, since: call.startedAt,
            ...(call.name ? { name: call.name } : {}),
            ...(call.command !== undefined ? { command: call.command.slice(0, 200) } : {}),
        }));
        const first = openCalls[0];
        const openId = first?.id;
        const since = progress.inFlightSince ?? first?.since ?? progress.lastEventAt ?? meta.startedAt;
        if (openCalls.length > 0) {
            if (!sameOpenCalls(timing.openCalls, openCalls))
                patch.openCalls = openCalls;
        }
        else if (timing.openCalls !== undefined) {
            patch.openCalls = undefined;
        }
        if (openId === undefined) {
            if (timing.inFlight !== undefined)
                patch.inFlight = undefined;
        }
        else if (timing.inFlight?.id !== openId || timing.inFlight.since !== since) {
            patch.inFlight = { id: openId, since };
        }
        const openIds = new Set(openCalls.map((call) => call.id));
        const alerted = (timing.toolWaitAlerted ?? []).filter((id) => openIds.has(id));
        if (alerted.length !== (timing.toolWaitAlerted ?? []).length) {
            patch.toolWaitAlerted = alerted.length > 0 ? alerted : undefined;
        }
    }
    if (timing.steerRequestedAt !== undefined && timing.steerDeliveredAt === undefined) {
        const receipt = readSteerReceipt(steerPathFor(meta.id));
        if (receipt?.id === `deadline:${meta.id}`)
            patch.steerDeliveredAt = Math.min(now, Math.max(receipt.at, timing.steerRequestedAt));
    }
    if (Object.keys(patch).length)
        meta = patchTiming(meta.id, patch) ?? meta;
    const actions = decideTiming(meta.timing, progress, now);
    if (actions.stop)
        return stopForTiming(pi, meta.id, actions.stop, now);
    if (actions.steer) {
        try {
            requestSteer(meta, now);
            meta = patchTiming(meta.id, { steerRequestedAt: now }) ?? meta;
        }
        catch { }
    }
    if (actions.deadlineWake && meta.timing?.steerRequestedAt !== undefined) {
        const t = meta.timing;
        const limit = t.deadlineAt !== undefined ? fmtWindow(t.deadlineAt - meta.startedAt) : "soft";
        deliverTimingWake(pi, meta, "deadline", "deadline", `Subagent ${timingLabel(meta)} reached its ${limit} soft deadline. The harness told it to stop starting new work, ` +
            `commit what is done, and report. The message reaches it after its current tool call; if it has not finished ${fmtWindow(t.graceMs)} after that, ` +
            `the harness stops it (reason: deadline).`, (current) => current.timing?.deadlineWakeSentAt !== undefined, (at) => { patchTiming(meta.id, { deadlineWakeSentAt: at }); });
    }
    for (const wake of actions.toolWaitWakes ?? []) {
        const lastProgressAt = Math.max(progress?.lastProgressAt ?? 0, meta.timing?.lastProgressAt ?? 0) || undefined;
        const content = toolWaitAlertText({
            id: meta.id,
            label: timingLabel(meta),
            callId: wake.callId,
            toolName: wake.name ?? "",
            ...(wake.command !== undefined ? { command: wake.command } : {}),
            openMs: wake.ageMs,
            thresholdMs: meta.timing?.toolWaitMs ?? wake.ageMs,
            now,
            ...(lastProgressAt !== undefined ? { lastProgressAt } : {}),
            logPath: meta.logPath,
        });
        deliverTimingWake(pi, meta, "tool-wait", `tool-wait:${wake.callId}`, content, (current) => (current.timing?.toolWaitAlerted ?? []).includes(wake.callId), () => {
            const current = readMeta(meta.id);
            const alerted = current?.timing?.toolWaitAlerted ?? [];
            if (!alerted.includes(wake.callId)) {
                patchTiming(meta.id, { toolWaitAlerted: [...alerted, wake.callId] });
            }
        });
    }
    if (actions.stuckWake) {
        const { anchorAt, ageMs } = actions.stuckWake;
        const lastProgressAt = Math.max(progress?.lastProgressAt ?? 0, meta.timing?.lastProgressAt ?? 0) || undefined;
        deliverTimingWake(pi, meta, "stuck", `stuck:${anchorAt}`, stuckAlertText({
            id: meta.id, label: timingLabel(meta), ageMs,
            windowMs: meta.timing?.stuckMs ?? ageMs, now,
            ...(lastProgressAt !== undefined ? { lastProgressAt } : {}),
            logPath: meta.logPath,
        }), (current) => current.timing?.stuckWakeSentAt !== undefined && (current.timing.stuckAnchorAt ?? 0) >= anchorAt, (at) => { patchTiming(meta.id, { stuckWakeSentAt: at, stuckAnchorAt: anchorAt }); });
    }
    return false;
}
function reconcileHealth(ids) {
    if (!managementPort)
        return;
    try {
        managementPort.assertCurrent();
    }
    catch {
        stopHealthTicker();
        return;
    }
    const ctx = uiCtx;
    const pi = healthPi;
    const selected = ids ? ids.map(id => readMeta(id)).filter((meta) => Boolean(meta)) : supervisedMetas();
    for (const summary of selected) {
        if (!ownedByThisParent(summary))
            continue;
        if (summary.status !== "running" && summary.status !== "orphaned" && summary.status !== "lost")
            continue;
        const meta = readMeta(summary.id);
        if (!meta)
            continue;
        if (meta.status !== "running" && meta.status !== "orphaned" && meta.status !== "lost")
            continue;
        const now = Date.now();
        if (meta.status === "orphaned" || meta.status === "lost") {
            observeFailures(failurePath(meta.id), [{ id: `supervision:${meta.status}`, operation: `supervision:${meta.status}`, kind: "incomplete",
                    summary: meta.status === "lost" ? "Child supervision was lost; outcome is unknown" : "Child supervision interrupted; related work may still be alive" }], now);
        }
        deliverFailureAttention(pi, meta, now);
        let interruptedReconciliation;
        if (meta.status === "running" || meta.status === "orphaned") {
            try {
                if (pi && !directlySupervisedRunIds.has(meta.id) && meta.supervisionInterruptedAt !== undefined) {
                    const observed = reconcileInterruptedRun(meta, realProcessProbe, now, {
                        renderWidget,
                        notify: (message, level) => { try {
                            ctx?.ui.notify(message, level);
                        }
                        catch { } },
                        sendMessage: () => enqueueCompletionCallback(pi, meta.id),
                    });
                    if (observed.finalization?.applied) {
                        void recoverWorkerWaitsAfterExit?.().catch(() => undefined);
                        syncHealthTicker();
                        continue;
                    }
                    interruptedReconciliation = observed.reconciliation;
                }
            }
            catch (error) {
                if (ids && isRunStorageBusy(error))
                    throw error;
            }
        }
        try {
            if (enforceTiming(pi, meta, now))
                continue;
        }
        catch (error) {
            if (ids && isRunStorageBusy(error))
                throw error;
        }
        if (meta.status === "running" || meta.status === "orphaned") {
            const result = interruptedReconciliation ?? reconcileRun(meta, realProcessProbe, now);
            if (result.status === "lost" && meta.assignment && directlySupervisedRunIds.has(meta.id))
                continue;
            if (result.changed) {
                Object.assign(meta, result.patch, { status: result.status });
                writeMeta(meta);
                if (result.status === "lost") {
                    observeFailures(failurePath(meta.id), [
                        { id: "supervision:orphaned-resolved", operation: "supervision:orphaned", kind: "recovered", incidents: ["supervision:orphaned"] },
                        { id: "supervision:lost", operation: "supervision:lost", kind: "incomplete", summary: "Child supervision was lost; outcome is unknown" },
                    ], now);
                }
                else if (result.status === "orphaned") {
                    observeFailures(failurePath(meta.id), [{ id: "supervision:orphaned", operation: "supervision:orphaned", kind: "incomplete", summary: "Child supervision interrupted; related work may still be alive" }], now);
                }
                if (result.transition) {
                    if (!callbackSuppressionReason(meta)) {
                        const label = meta.name ? `${meta.name} (${meta.id})` : meta.id;
                        const note = result.status === "orphaned"
                            ? `Subagent ${label} lost supervision — related processes may still be alive (orphaned).`
                            : `Subagent ${label} is lost — no related process remains and no terminal result was observed.`;
                        try {
                            ctx?.ui.notify(note, "warning");
                        }
                        catch { }
                    }
                }
            }
        }
        if (meta.status === "lost" && meta.assignment && pi)
            enqueueCompletionCallback(pi, meta.id);
        if (meta.status === "orphaned" || meta.status === "lost") {
            deliverHealthCallback(pi, meta, meta.status, now);
        }
    }
    for (const summary of ids ? selected : listMetas({ includeArchived: false })) {
        if (summary.status !== "running" && summary.status !== "orphaned")
            continue;
        if (ownedByThisParent(summary) || !ownsInterruptedSupervision(summary))
            continue;
        const meta = readMeta(summary.id);
        if (!meta || (meta.status !== "running" && meta.status !== "orphaned"))
            continue;
        try {
            finalizeInterruptedRunFromLog(pi, meta, Date.now());
        }
        catch { }
    }
    for (const summary of selected) {
        if (!pi || !ownedByThisParent(summary) || summary.status === "running" || summary.status === "orphaned" || summary.status === "lost")
            continue;
        const meta = readMeta(summary.id);
        if (meta && meta.completionCallbackPendingAt !== undefined && meta.completionCallbackSentAt === undefined && meta.completionCallbackSuppressedAt === undefined)
            enqueueCompletionCallback(pi, meta.id);
    }
    pruneProgressCache();
    syncHealthTicker();
}
function pruneProgressCache() {
    for (const id of [...progressCache.keys()]) {
        const meta = readMeta(id);
        if (!meta || (meta.status !== "running" && meta.status !== "orphaned"))
            progressCache.delete(id);
    }
}
export function progressCacheIdsForTests() {
    return [...progressCache.keys()];
}
export function forgetProgressCacheForTests() {
    progressCache.clear();
}
function parentStartToken() {
    try {
        return realProcessProbe.startToken(process.pid);
    }
    catch {
        return undefined;
    }
}
function reconcileAbandonedRuns(now = Date.now()) {
    let adopted = 0;
    try {
        for (const summary of listMetas()) {
            if (summary.management && !ownedByThisParent(summary))
                continue;
            if (ownedByThisParent(summary))
                continue;
            if (summary.status !== "running" && summary.status !== "orphaned")
                continue;
            if (!isAbandonedByParent(summary, realProcessProbe))
                continue;
            const meta = readMeta(summary.id);
            if (!meta)
                continue;
            if (meta.status !== "running" && meta.status !== "orphaned")
                continue;
            const result = reconcileRun(meta, realProcessProbe, now);
            if (!result.changed)
                continue;
            Object.assign(meta, result.patch, { status: result.status });
            meta.adoptedFromLostParentAt = meta.adoptedFromLostParentAt ?? now;
            writeMeta(meta);
            adopted += 1;
        }
    }
    catch { }
    return adopted;
}
function syncHealthTicker() {
    if (!managementPort) {
        stopHealthTicker();
        return;
    }
    if (sessionTornDown) {
        stopHealthTicker();
        return;
    }
    if (managementPort.observeHealth) {
        ensureHealthTicker();
        return;
    }
    if (needsMonitoring(supervisedMetas()) || needsInterruptedSupervision())
        ensureHealthTicker();
    else
        stopHealthTicker();
}
function ensureHealthTicker() {
    if (!managementPort)
        return;
    if (managementPort.observeHealth) {
        managedHealthClose ??= managementPort.observeHealth(ids => reconcileHealth(ids));
        return;
    }
    if (healthTicker)
        return;
    healthTicker = setInterval(reconcileHealth, HEALTH_TICK_MS);
    healthTicker.unref?.();
}
function stopHealthTicker() {
    managedHealthClose?.();
    managedHealthClose = undefined;
    if (healthTicker) {
        clearInterval(healthTicker);
        healthTicker = undefined;
    }
}
export function isHealthTickerActive() {
    return healthTicker !== undefined || managedHealthClose !== undefined;
}
let spawnIdentityProbe = realProcessProbe;
export function setIdentityProbeForTests(probe) {
    spawnIdentityProbe = probe ?? realProcessProbe;
}
let unregisterSubagentProvider;
let acceptanceProviderRef;
let acceptanceSpawnToolRef;
let acceptanceStopToolRef;
let mainAgentStartedAt;
const mainAgentTools = new Map();
function observeNavigatorHealth(meta, now = Date.now()) {
    return observeWidgetHealth(meta, now, effectiveStatus(meta));
}
function createNavigatorProjector() {
    const project = createAssignmentProjector();
    const results = new Map();
    return (meta, status = meta.status) => {
        if (!results.has(meta.id))
            results.set(meta.id, project(meta, status));
        return results.get(meta.id);
    };
}
function navigatorRunningRuns() {
    const project = createAssignmentProjector();
    return sessionVisibleNavigatorRuns(Date.now(), project).filter((m) => ["running", "waiting"].includes(project(m, effectiveStatus(m)).state));
}
const pendingNavigatorDismissals = new Set();
function navigatorRunningCount() {
    const snapshot = workObservation();
    return (snapshot?.rows.filter((row) => !pendingNavigatorDismissals.has(row.meta.id) && !row.meta.dismissedAt && ["running", "waiting"].includes(row.assignment.state)).length ?? 0) +
        (workObservationStarted() && snapshot?.status !== "ready" ? 1 : 0);
}
function sessionVisibleNavigatorRuns(now = Date.now(), project = createAssignmentProjector()) {
    const origin = activeCallbackOrigin;
    if (!origin)
        return [];
    return navigatorVisibleRuns(listMetasForOrigin(origin))
        .filter(belongsToActiveNavigatorSession)
        .filter((m) => !isExpiredTerminalNavigatorRun(m, now, project));
}
function isExpiredTerminalNavigatorRun(meta, now, project = createAssignmentProjector()) {
    const status = project(meta, effectiveStatus(meta)).state;
    if (!isTerminalNavigatorStatus(status))
        return false;
    const endedAt = meta.endedAt ?? meta.lostAt;
    return typeof endedAt === "number" && now - endedAt >= TERMINAL_NAVIGATOR_RETENTION_MS;
}
function isTerminalNavigatorStatus(status) {
    return status !== "running" && status !== "waiting" && status !== "orphaned";
}
function navigatorDetail(id, now = Date.now()) {
    return buildNavigatorDetail(id, {
        readMeta,
        effectiveStatus,
        parseRun,
        shortModel,
        fmtElapsed,
        fmtSpend,
        now,
        effortFor: (m) => m.effort,
        healthFor: (m) => observeNavigatorHealth(m, now),
    });
}
let cancelParkedForUi;
function navigatorCloseRun(id) {
    if (parkedWaitForRun(id) && cancelParkedForUi) {
        void cancelParkedForUi(id, "closed from the navigator; the automatic resume is cancelled")
            .then((cancelled) => {
            if (!cancelled)
                throw new Error("The pending wait changed; inspect it again.");
            dismissRun(id);
            pendingNavigatorDismissals.add(id);
            refreshBackgroundWorkNavigator(uiCtx);
            uiCtx?.ui.notify(`Cancelled the pending wait of ${id}. Writer termination may remain unproven.`, "info");
        })
            .catch((error) => uiCtx?.ui.notify(`Cancellation failed for ${id}: ${String(error)}. The wait remains available for inspection and retry.`, "warning"));
        return { action: "missing", id };
    }
    const outcome = executeNavigatorClose(id, {
        readMeta,
        effectiveStatus,
        stopRun,
        dismissRun,
    });
    if (outcome.action === "dismissed" || outcome.action === "stopped-and-dismissed")
        pendingNavigatorDismissals.add(id);
    forgetRunCaches(id);
    syncHealthTicker();
    if (healthPi)
        enqueueCompletionCallback(healthPi, id);
    return outcome;
}
function statusTone(status) {
    switch (status) {
        case "running": return "running";
        case "completed": return "success";
        case "failed":
        case "lost": return "failed";
        case "held":
        case "waiting":
        case "cancelled":
        case "killed":
        case "orphaned": return "warning";
        default: return "muted";
    }
}
let navigatorScope;
let navigatorLogs;
const localLogPath = Symbol("navigator-log");
function localWorkRow(meta) {
    return { meta, assignment: projectAssignment(meta, meta.status), [localLogPath]: logPathFor(meta.id) };
}
function subagentWorkRows(now) {
    const snapshot = workObservation();
    const sourceRows = snapshot?.rows ?? [];
    if (snapshot?.status === "ready" && pendingNavigatorDismissals.size) {
        const undismissed = new Set(sourceRows.filter((row) => !row.meta.dismissedAt).map((row) => row.meta.id));
        for (const id of pendingNavigatorDismissals)
            if (!undismissed.has(id))
                pendingNavigatorDismissals.delete(id);
    }
    const visible = sourceRows.filter((row) => !pendingNavigatorDismissals.has(row.meta.id) && !row.meta.dismissedAt
        && (!row.meta.callbackOrigin?.branchId || !navigatorScope || navigatorScope.includesBranch(row.meta.callbackOrigin.branchId)));
    const paths = new Map();
    for (const row of visible)
        if (row[localLogPath])
            paths.set(row.meta.id, row[localLogPath]);
    navigatorLogs?.sync(paths);
    const rows = visible.map((row) => {
        const meta = row.meta;
        const display = row.display ?? navigatorLogs?.display(meta.id);
        const health = row.health ? observeRunHealth({ ...row.health, status: row.assignment.processStatus === "exited" ? meta.status : row.assignment.processStatus, now, startedAt: meta.startedAt }) : undefined;
        const terminal = !["running", "waiting"].includes(row.assignment.state);
        return { providerId: "subagents", id: meta.id, agentId: meta.sessionId ?? meta.id, name: meta.name || meta.id,
            model: shortModel(meta.model), effort: meta.effort, status: row.assignment.state,
            tool: display?.tool, tokens: display?.spend,
            statusTone: statusTone(row.assignment.state), kind: "subagent", elapsed: fmtElapsed((meta.endedAt ?? now) - meta.startedAt),
            primary: [shortModel(meta.model), meta.effort, display?.tool, display?.spend].filter(Boolean).join(" ") || "subagent run", facts: formatNavigatorHealthFacts(health), sortStartedAt: meta.startedAt,
            expiresAt: terminal && typeof meta.endedAt === "number" ? meta.endedAt + TERMINAL_NAVIGATOR_RETENTION_MS : undefined };
    });
    if (workObservationStarted() && snapshot?.status !== "ready")
        rows.unshift({ providerId: "subagents", id: "runtime-observation", name: "Status sync",
            status: snapshot?.status ?? "degraded", statusTone: "warning", kind: "observation", readOnly: true, elapsed: "", primary: "Task status unconfirmed · enter for details", sortStartedAt: now });
    return rows;
}
const DELEGATION_BLURB = {
    manual: "only when you or a workflow asks",
    adaptive: "substantial independent work",
    coordinator: "every role-owned task",
};
let readDelegation = () => ({ mode: "adaptive", source: "config" });
let cycleDelegation = () => { };
let saveDelegationDefault = () => ({ ok: false, message: "Saving the delegation default is unavailable." });
let idleUsage;
function mainAgentTokens(ctx, running) {
    if (running) {
        idleUsage = undefined;
        return ctx.getContextUsage()?.tokens;
    }
    const { sessionManager: manager, model } = ctx;
    const sessionId = manager?.getSessionId?.();
    const id = manager?.getLeafId?.();
    const leaf = id == null ? id : manager.getEntry?.(id);
    if (idleUsage && idleUsage.manager === manager && idleUsage.sessionId === sessionId
        && idleUsage.leaf === leaf && idleUsage.model === model) {
        return idleUsage.tokens;
    }
    idleUsage = undefined;
    const tokens = ctx.getContextUsage()?.tokens;
    if (sessionId && model && leaf !== undefined && (leaf === null || leaf.id === id) && tokens !== undefined) {
        idleUsage = { manager, sessionId, leaf, model, tokens };
    }
    return tokens;
}
function mainAgentWorkRow(now) {
    let running = mainAgentStartedAt !== undefined;
    try {
        running ||= uiCtx?.isIdle() === false;
    }
    catch { }
    const model = shortModel(uiCtx?.model?.id);
    const effort = uiCtx?.thinkingLevel;
    const tool = [...mainAgentTools.values()].at(-1);
    let contextTokens;
    try {
        contextTokens = uiCtx && mainAgentTokens(uiCtx, running);
    }
    catch {
        contextTokens = undefined;
    }
    const tokens = typeof contextTokens === "number" ? `${fmtTokens(contextTokens)} tok` : undefined;
    const delegation = readDelegation();
    const bits = [
        effort ? `${model} ${effort}` : model,
        tool,
        tokens,
        delegation.source === "session" ? `${delegation.mode} · session` : delegation.mode,
    ].filter((bit) => Boolean(bit));
    return {
        providerId: "subagents",
        id: "main",
        name: "main",
        model,
        effort,
        tool,
        tokens,
        status: running ? "running" : "idle",
        statusTone: running ? "running" : "muted",
        kind: "main agent",
        elapsed: running && mainAgentStartedAt !== undefined ? fmtElapsed(now - mainAgentStartedAt) : "idle",
        primary: bits.join(" · "),
        sortStartedAt: mainAgentStartedAt ?? 0,
    };
}
function mainAgentWorkDetail(now) {
    const row = mainAgentWorkRow(now);
    const delegation = readDelegation();
    return {
        providerId: "subagents",
        id: "main",
        title: "main",
        status: row.status,
        statusTone: row.statusTone,
        subtitle: row.primary,
        metadata: [
            { label: "kind", value: "main agent" },
            { label: "model", value: row.effort ? `${row.model} · effort ${row.effort}` : (row.model || "-") },
            { label: "tool", value: row.tool || "-" },
            { label: "context", value: row.tokens || "-" },
            { label: "elapsed", value: row.elapsed },
            { label: "mode", value: `${delegation.mode} · ${delegation.source}` },
        ],
        evidence: {
            label: "delegation",
            text: [
                `${delegation.mode}: ${DELEGATION_BLURB[delegation.mode]}.`,
                "m cycles this session. ctrl+s saves that mode as the next session's default.",
                "x does not stop the main agent.",
            ].filter(Boolean).join(" "),
        },
        footerActions: ["m mode", "ctrl+s save"],
    };
}
function subagentWorkDetail(id, now, options) {
    if (id === "main")
        return mainAgentWorkDetail(now);
    if (id === "runtime-observation")
        return {
            providerId: "subagents", id, title: "Subagent status sync", status: workObservation()?.status ?? "rebuilding", statusTone: "warning",
            subtitle: "Shared status service · task status unconfirmed",
            metadata: [{ label: "scope", value: "Subagent status reads; not an individual task" }],
            evidence: { label: "Full diagnostic", text: workObservationFailure(), format: "diagnostic" },
            footerActions: [],
        };
    const local = directNavigatorOwner?.runs.has(id);
    const snapshot = workObservation();
    const embedded = snapshot?.embedded && snapshot.rows.find((entry) => entry.meta.id === id);
    const row = local || embedded ? undefined : requestWorkDetail(id);
    if (!local && !embedded && !row?.detail)
        return { providerId: "subagents", id, title: id, status: row?.observationError ? "degraded" : "rebuilding", statusTone: "warning", metadata: [], evidence: { label: "observation", text: row?.observationError ?? workObservationFailure(), format: "diagnostic" } };
    const health = row?.health ? observeRunHealth({ ...row.health, status: row.assignment.processStatus === "exited" ? row.meta.status : row.assignment.processStatus, now, startedAt: row.meta.startedAt }) : undefined;
    const detail = embedded ? sharedSubagentStorage.run(snapshot.embedded.root, () => withAssignmentObservations([embedded], () => navigatorDetail(id, now)))
        : local ? directNavigatorOwner.run(() => navigatorDetail(id, now)) : withAssignmentObservations([row], () => buildNavigatorDetail(id, {
            readMeta: () => row.meta, effectiveStatus: () => row.assignment.processStatus, parseRun: () => row.detail.parsed,
            shortModel, fmtElapsed, fmtSpend, now, effortFor: (meta) => meta.effort, healthFor: () => health,
        }));
    if (!detail)
        return null;
    void options;
    const transcript = row?.detail.transcript;
    const metadata = [
        { label: "provider", value: "Subagents" },
        ...(local ? [{ label: "execution", value: "Direct (foreground owned)" }] : []),
        ...(row?.observationError ? [{ label: "observation", value: row.observationError }] : []),
        { label: "id", value: detail.id },
        ...(detail.role ? [{ label: "role", value: String(detail.role) }] : []),
        { label: "model", value: detail.effort ? `${detail.model} · effort ${detail.effort}` : detail.model },
        ...(detail.assignment ? [
            { label: "revision", value: detail.assignment.revision },
            { label: "reason", value: detail.assignment.reason },
            { label: "process", value: `${detail.assignment.processStatus}; termination ${detail.assignment.termination}` },
            { label: "evidence", value: detail.assignment.evidence.join(", ") },
        ] : []),
        { label: "elapsed", value: detail.elapsed },
        { label: "tools", value: detail.currentTool ? `current ${detail.currentTool}` : (detail.tools || "(none)") },
        { label: "spend", value: detail.spend || "(none)" },
        ...(detail.park ? [
            { label: "wait", value: `${detail.park.waitId} generation ${detail.park.generation}` },
        ] : []),
        { label: "pid", value: detail.pid != null ? String(detail.pid) : "-" },
        { label: "pgid", value: detail.pgid != null ? String(detail.pgid) : "-" },
    ];
    return {
        providerId: "subagents",
        id: detail.id,
        title: detail.name || detail.id,
        status: detail.status,
        statusTone: statusTone(detail.status),
        subtitle: detail.currentTool || undefined,
        metadata,
        evidence: { label: "transcript", text: detail.output || "(no transcript yet)" },
        transcript: transcript?.entries,
        transcriptDiagnostic: transcript?.diagnostic,
        footerActions: [detail.park ? "x cancel resume" : detail.attemptStatus === "running" || detail.attemptStatus === "orphaned" ? "x stop" : "x dismiss"],
    };
}
function createSubagentTranscriptComponent(detail, theme) {
    const ContainerComponent = PiTui.Container;
    const AssistantComponent = PiCodingAgent.AssistantMessageComponent;
    const ToolComponent = PiCodingAgent.ToolExecutionComponent;
    const markdownTheme = typeof PiCodingAgent.getMarkdownTheme === "function"
        ? PiCodingAgent.getMarkdownTheme()
        : {};
    if (!ContainerComponent || !AssistantComponent || !ToolComponent) {
        return {
            render: () => (detail.transcript ?? []).flatMap((entry) => entry.type === "assistant"
                ? entry.content.filter((block) => block.type === "text").flatMap((block) => String(block.text ?? "").split("\n"))
                : [`[${entry.state}] ${entry.name}`]),
            invalidate() { },
        };
    }
    const container = new ContainerComponent();
    const ui = { requestRender: () => { try {
            uiCtx?.ui?.requestRender?.();
        }
        catch { } } };
    for (const entry of detail.transcript ?? []) {
        if (entry.type === "assistant") {
            const message = {
                role: "assistant",
                content: entry.content,
                stopReason: entry.streaming ? undefined : "stop",
                timestamp: Date.now(),
            };
            const component = new AssistantComponent(message, true, markdownTheme, "Thinking...", 1);
            component.updateContent(message, entry.streaming);
            container.addChild(component);
            continue;
        }
        const component = new ToolComponent(entry.name, entry.id ?? `transcript-${entry.name}`, entry.args ?? {}, { showImages: false }, undefined, ui, uiCtx?.cwd ?? process.cwd());
        component.markExecutionStarted();
        component.setArgsComplete();
        if (entry.state === "completed") {
            const result = entry.result && typeof entry.result === "object"
                ? entry.result
                : { content: entry.result == null ? [] : [{ type: "text", text: String(entry.result) }] };
            component.updateResult({ ...result, isError: entry.isError });
        }
        container.addChild(component);
    }
    return container;
}
function ensureSubagentProvider(onOpen = () => { void activateWorkObservation(); }) {
    if (managementPort?.shared || unregisterSubagentProvider)
        return;
    let metaRevision = 0;
    const provider = {
        id: "subagents",
        label: "Subagents",
        priority: 10,
        onOpen,
        visibleCount: () => navigatorRunningCount(),
        showSection: (rows) => rows.length > 0,
        parentRow: (now) => mainAgentWorkRow(now),
        listRows: (now) => subagentWorkRows(now),
        detail: (id, now, options) => subagentWorkDetail(id, now, options),
        observeDetail: (id, changed, scope) => id === "main" || id === "runtime-observation" || directNavigatorOwner?.runs.has(id)
            ? undefined : observeWorkDetail(id, changed, scope),
        handleDetailInput: (id, data) => {
            if (id !== "main")
                return false;
            if (data === "m") {
                cycleDelegation();
                return true;
            }
            if (data !== "ctrl+s")
                return false;
            saveDelegationDefault(readDelegation().mode);
            return true;
        },
        armCloseLabel: (row) => pendingNavigatorPark(workObservation()?.rows.find((observed) => observed.meta.id === row.id)?.meta) ? "x again to cancel resume" : row.status === "running" || row.status === "orphaned" ? "x again to stop" : "x again to dismiss",
        close: (id) => {
            if (id === "runtime-observation")
                return { action: "not-closable", providerId: "subagents", id };
            const snapshot = workObservation();
            if (snapshot?.embedded) {
                if (!snapshot.rows.some((row) => row.meta.id === id))
                    return { action: "missing", providerId: "subagents", id };
                snapshot.embedded.stop(id);
                return { action: "requested", providerId: "subagents", id };
            }
            const owner = directNavigatorOwner;
            const outcome = (owner?.runs.has(id) ? owner.run(() => navigatorCloseRun(id)) : navigatorCloseRun(id));
            return { ...outcome, providerId: "subagents" };
        },
        onVisibleChanged(notify, scope) {
            navigatorScope = scope;
            const logs = navigatorLogs = localNavigatorLogs(id => notify({ workspace: scope.workspace, sessionId: scope.sessionId,
                id, revision: `subagent-log:${++metaRevision}`, view: "list" }));
            const offMeta = onMetaChanged(meta => {
                if (!meta) {
                    notify();
                    return;
                }
                const origin = meta.callbackOrigin;
                notify({ workspace: origin?.cwd ?? meta.cwd, sessionId: origin?.sessionId, branchId: origin?.branchId,
                    id: meta.id, revision: `subagent-meta:${++metaRevision}` });
            });
            const offObservation = onWorkObservation(notify);
            return () => {
                logs.dispose();
                if (navigatorLogs === logs)
                    navigatorLogs = undefined;
                if (navigatorScope === scope)
                    navigatorScope = undefined;
                offMeta();
                offObservation();
            };
        },
    };
    acceptanceProviderRef = provider;
    unregisterSubagentProvider = registerBackgroundWorkProvider(provider);
}
function selectedWidgetNavRun() {
    const running = navigatorRunningRuns();
    syncWidgetNavSelection(running);
    return running.find((m) => m.id === widgetNavSelectedId);
}
function enterWidgetNav(ctx) {
    if (!isNavigatorUiAvailable(ctx))
        return;
    const running = navigatorRunningRuns();
    if (running.length === 0)
        return;
    widgetNavActive = true;
    widgetNavSelectedId = running[running.length - 1]?.id;
    try {
        renderWidget();
    }
    catch { }
}
function exitWidgetNav() {
    if (!widgetNavActive)
        return;
    widgetNavActive = false;
    widgetNavSelectedId = undefined;
    try {
        renderWidget();
    }
    catch { }
}
function moveWidgetNavPrevious() {
    const running = navigatorRunningRuns();
    syncWidgetNavSelection(running);
    const idx = running.findIndex((m) => m.id === widgetNavSelectedId);
    if (idx > 0)
        widgetNavSelectedId = running[idx - 1]?.id;
    try {
        renderWidget();
    }
    catch { }
}
function returnWidgetNavToInput() {
    const running = navigatorRunningRuns();
    syncWidgetNavSelection(running);
    const idx = running.findIndex((m) => m.id === widgetNavSelectedId);
    if (idx >= 0 && idx < running.length - 1) {
        widgetNavSelectedId = running[idx + 1]?.id;
        try {
            renderWidget();
        }
        catch { }
        return;
    }
    exitWidgetNav();
}
function viewWidgetNavSelection(ctx, owner) {
    const selected = selectedWidgetNavRun();
    if (!selected)
        return;
    openNavigator(ctx, selected.id, owner);
}
function stopWidgetNavSelection(ctx) {
    const selected = selectedWidgetNavRun();
    if (!selected)
        return;
    try {
        navigatorCloseRun(selected.id);
    }
    catch { }
    updateNavigatorFooter(ctx);
    try {
        renderWidget();
    }
    catch { }
}
function openNavigator(ctx, initialDetailId, owner) {
    void initialDetailId;
    ensureNavigator(ctx, owner);
}
function updateNavigatorFooter(ctx) {
    refreshBackgroundWorkNavigator(ctx);
}
function ensureNavigator(ctx, owner) {
    if (!isNavigatorUiAvailable(ctx))
        return;
    try {
        ensureSubagentProvider();
        ensureBackgroundWorkNavigator(ctx, {
            createDefaultEditor: (tui, theme, keybindings) => new CustomEditor(tui, theme, keybindings),
            isOpenTrigger: (data) => matchesKey(data, Key.left),
            matchKey: (data, keyId) => matchesKey(data, keyId),
            truncate: truncateToWidth,
            createTranscriptComponent: createSubagentTranscriptComponent,
        }, owner);
    }
    catch { }
}
function forgetRunCaches(id) {
    spendCache.delete(id);
    healthLogCache.delete(id);
    resetChildEventLogCursor(id);
    resetParseRunCursor(id);
}
function prepareLaunchWorkspace(options, isolated) {
    const built = import.meta.url.endsWith(".domain.mjs");
    const entry = new URL("./workspace-prepare-worker.mjs", import.meta.url);
    return new Promise((resolve, reject) => {
        const worker = new Worker(entry, {
            workerData: { options, isolated },
            execArgv: built ? [] : ["--import", import.meta.resolve("tsx")],
        });
        worker.once("message", resolve);
        worker.once("error", reject);
        worker.once("exit", code => reject(new Error(`Git workspace preparation exited before reporting a result (code ${code}).`)));
    });
}
function finalizeRun(pi, ctx, id, code, recoveredWriterExit = false) {
    progressCache.delete(id);
    directlySupervisedRunIds.delete(id);
    const result = finalizeRunCore(id, code, {
        recoveredWriterExit,
        renderWidget,
        notify: (message, level) => {
            try {
                ctx?.ui.notify(message, level);
            }
            catch { }
        },
        sendMessage: () => enqueueCompletionCallback(pi, id),
    });
    if (recoveredWriterExit && result.applied) {
        void recoverWorkerWaitsAfterExit?.().catch(() => undefined);
    }
    syncHealthTicker();
}
function finalizeInterruptedRunFromLog(pi, meta, now) {
    if (!pi)
        return false;
    if (directlySupervisedRunIds.has(meta.id))
        return false;
    if (meta.supervisionInterruptedAt === undefined)
        return false;
    if (reconcileRun(meta, realProcessProbe, now).status !== "lost")
        return false;
    let run;
    try {
        run = parseRunForLifecycle(meta.id);
    }
    catch {
        return false;
    }
    if (!run.sawEnd || run.unmatchedToolCalls.length > 0)
        return false;
    finalizeRun(pi, uiCtx, meta.id, null, true);
    return true;
}
function ownsInterruptedSupervision(summary) {
    if (summary.management)
        return Boolean(managementPort?.owns(summary));
    if (summary.supervisionInterruptedAt === undefined)
        return false;
    return ownedByThisParent(summary) || isAbandonedByParent(summary, realProcessProbe);
}
function needsInterruptedSupervision() {
    try {
        for (const summary of listMetas({ includeArchived: false })) {
            if (summary.status !== "running" && summary.status !== "orphaned")
                continue;
            if (ownsInterruptedSupervision(summary))
                return true;
        }
    }
    catch { }
    return false;
}
function recoverInterruptedSubagents(pi) {
    let recovered = 0;
    const now = Date.now();
    for (const summary of listMetas()) {
        if (summary.status !== "running" && summary.status !== "orphaned")
            continue;
        if (!ownsInterruptedSupervision(summary))
            continue;
        const meta = readMeta(summary.id);
        if (!meta || (meta.status !== "running" && meta.status !== "orphaned"))
            continue;
        try {
            if (finalizeInterruptedRunFromLog(pi, meta, now))
                recovered += 1;
        }
        catch { }
    }
    return recovered;
}
function revalidateContinuationUnderLease(plan, origin, authorize) {
    const current = readMeta(plan.prior.id);
    if (!current) {
        throw new ContinuationError(`Cannot continue ${plan.prior.id}: its run record was removed while this launch was being prepared. ` +
            `Its saved history is missing; restore the original history or launch a new run instead.`);
    }
    const others = listMetas({ includeArchived: Boolean(authorize) });
    if (authorize) {
        authorize(current);
        if (latestConversationAttempt(current.sessionId, others)?.id !== current.id) {
            throw new ContinuationError("Cannot continue: the shared conversation advanced during admission. Inspect its latest attempt.");
        }
    }
    const fresh = planContinuation({
        id: plan.prior.id,
        prior: current,
        origin,
        others,
    });
    if (fresh.conversation.sessionId !== plan.conversation.sessionId || fresh.conversation.path !== plan.conversation.path) {
        throw new ContinuationError(`Cannot continue ${plan.prior.id}: the saved conversation it would reopen changed while this launch was being prepared ` +
            `(${plan.conversation.path} -> ${fresh.conversation.path}). Launch a new run instead.`);
    }
}
const RETAIN_SESSION_REMOVED = "retain_session was removed: every saved conversation persists automatically. " +
    "Omit it, and pass session_id to continue a saved conversation.";
function assertNoRetiredLaunchOptions(value, label = "") {
    if (value && value.retain_session !== undefined) {
        throw new Error(`${label}${RETAIN_SESSION_REMOVED}`);
    }
}
function sameLaunchPath(left, right) {
    if (typeof left !== "string" || right === undefined)
        return false;
    if (left === right)
        return true;
    try {
        return canonicalizePath(left) === canonicalizePath(right);
    }
    catch {
        return false;
    }
}
function callerLaunchTools(tools) {
    return normalizeTools(tools).split(",").filter((name) => name !== "report_assignment_result").join(",");
}
function sameLaunchTools(left, right) {
    return typeof left === "string" && callerLaunchTools(left) === callerLaunchTools(right);
}
function sameLaunchSkills(value, recipe) {
    let requested;
    try {
        requested = normalizeSkillExposure(value, "skills");
    }
    catch {
        return false;
    }
    if (requested === undefined)
        return false;
    const saved = recipe.skills;
    if (saved === undefined)
        return false;
    const resolved = requested.length === 0 ? [] : absolutizeSkillPaths(requested, recipe.cwd);
    return resolved.length === saved.length && resolved.every((path, index) => path === saved[index]);
}
function sameLaunchRoles(left, right) {
    if (typeof left === "string")
        return left === right;
    if (Array.isArray(left) && Array.isArray(right)) {
        return left.length === right.length && left.every((value, index) => value === right[index]);
    }
    return false;
}
function continuationLaunchConflicts(job, recipe, options) {
    const conflicts = [];
    const check = (key, same) => {
        const value = job[key];
        if (value !== undefined && !same(value))
            conflicts.push(key);
    };
    if (options.includeName)
        check("name", (value) => value === recipe.name);
    check("agent", (value) => value === recipe.agent);
    check("role", (value) => sameLaunchRoles(value, recipe.role));
    check("alias", (value) => value === recipe.alias);
    check("tools", (value) => sameLaunchTools(value, recipe.tools));
    check("exclude_tools", (value) => typeof value === "string" && normalizeTools(value) === normalizeTools(recipe.excludeTools ?? ""));
    check("skills", (value) => sameLaunchSkills(value, recipe));
    check("clean", (value) => value === recipe.clean);
    check("sandbox", (value) => value === recipe.sandbox);
    check("sandbox_dir", (value) => sameLaunchPath(value, recipe.sandboxDir));
    check("cwd", (value) => sameLaunchPath(value, recipe.cwd));
    check("git_clone_workspace", (value) => value === recipe.gitCloneWorkspace);
    check("approve", (value) => value === recipe.approve);
    check("allow_nested", (value) => value === recipe.allowNested);
    return conflicts;
}
function assertContinuationLaunchOptions(job, recipe, label, options = { includeName: true }) {
    if (job.retain_session !== undefined)
        throw new ContinuationError(`${label}${RETAIN_SESSION_REMOVED}`);
    const conflicts = continuationLaunchConflicts(job, recipe, options);
    if (conflicts.length === 0)
        return;
    const named = conflicts.map((key) => `\`${key}\``).join(", ");
    const prefix = label || "Cannot continue this saved conversation: ";
    throw new ContinuationError(`${prefix}${named} ${conflicts.length === 1 ? "conflicts" : "conflict"} with the saved launch recipe. ` +
        `A continued conversation keeps the recipe it was launched with; omit ${conflicts.length === 1 ? "it" : "them"}. ` +
        `A continuation accepts prompt, session_id, and optional model, thinking, callback, and timing overrides.`);
}
function latestConversationAttempt(sessionId, metas) {
    let latest;
    for (const meta of metas) {
        if (meta.sessionId !== sessionId)
            continue;
        if (!latest || meta.startedAt > latest.startedAt
            || (meta.startedAt === latest.startedAt && meta.id > latest.id))
            latest = meta;
    }
    return latest;
}
function requestedSessionId(job, cwd) {
    const sessionId = normalizeSessionSelector(job.session_id);
    const sessionName = normalizeSessionSelector(job.session_name);
    if (sessionId !== undefined && sessionName !== undefined) {
        throw new Error("Pass either session_id or session_name, not both.");
    }
    if (sessionName !== undefined) {
        if (typeof sessionName !== "string")
            throw new Error("session_name must be a non-empty name.");
        return selectSessionByName(listMetas(), sessionName, (workspace) => isWithinWorkspace(workspace, cwd));
    }
    return sessionId;
}
function continuationPlanFor(sessionId, origin, authorize) {
    const others = listMetas();
    const latest = latestConversationAttempt(sessionId, others);
    if (!latest) {
        throw new ContinuationError(`Cannot continue session ${sessionId}: no saved subagent conversation has that native session id. ` +
            `Check the session id reported by the launching attempt, or omit session_id to start a new conversation.`);
    }
    const current = readMeta(latest.id);
    if (!current)
        throw new ContinuationError(`Cannot continue ${latest.id}: its saved run record is unavailable.`);
    if (current.purpose === "supervision" || current.supervision)
        throw new ContinuationError("Runtime supervision conversations cannot be continued by delegation.");
    authorize?.(current);
    return planContinuation({ id: latest.id, prior: current, origin, others });
}
function timingSchemaFields() {
    return timingParameterSchemas(Type);
}
function catalogRoleSchema(purpose) {
    const one = `One role by short name (developer) for this ${purpose}; role.developer also works, case-insensitive. Mutually exclusive with agent.`;
    const many = `Two or more role names for this ${purpose}. An array is ambiguous and asks to choose one role or split into separate runs. No child launches until that choice is made.`;
    return Type.Optional(Type.Union([
        Type.String({ description: one }),
        Type.Array(Type.String({ minLength: 1 }), { minItems: 1, description: many }),
    ], { description: `${one} ${many}` }));
}
function discoveredSkillsFromContext(ctx) {
    try {
        const loaded = ctx.getSystemPromptOptions?.().skills ?? [];
        const skills = [];
        for (const raw of loaded) {
            if (!raw || typeof raw !== "object")
                continue;
            const skill = raw;
            if (typeof skill.name !== "string" || !skill.name || typeof skill.filePath !== "string" || !skill.filePath)
                continue;
            skills.push({
                name: skill.name,
                description: typeof skill.description === "string" ? skill.description : "",
                path: skill.filePath,
                ...(typeof skill.baseDir === "string" ? { baseDir: skill.baseDir } : {}),
                ...(typeof skill.sourceInfo?.source === "string" ? { source: skill.sourceInfo.source } : {}),
            });
        }
        return skills;
    }
    catch {
        return [];
    }
}
function installSubagents(pi, managed, generationFd) {
    managementPort = managed;
    const hosted = !managed && isHostedRuntime(pi.events);
    const profile = managed || hosted ? undefined : foregroundProfile(PiCodingAgent.getAgentDir(), "subagents", {
        client: new URL("./runtime-client/src/runtime/client.mjs", import.meta.url), verifyState: verifyManagedFallbackState,
    });
    const runtimeMode = () => profile?.modes.subagents ?? subagentRuntimeMode();
    let foreground = new DirectOwner();
    let directAvailability = { status: "untested" };
    const unsubscribeRuntimeMode = pi.events?.on?.(RUNTIME_MODE_STATUS_REQUEST, (payload) => {
        const request = payload;
        if (!profile || typeof request?.reply !== "function")
            return;
        const status = profile.status("subagents");
        if (directAvailability.status !== "untested")
            status.backends.direct.availability = directAvailability;
        request.reply(status);
    });
    directNavigatorOwner = managed ? undefined : foreground;
    const directSelected = () => profile && !profile.restartRequired("subagents")
        && (profile.snapshot().backends.subagents === "direct" || runtimeMode().effectiveMode === "direct");
    const legacyRun = (id) => typeof id === "string" && /^sa_[a-z0-9]+_\d+$/i.test(id) && Boolean(readMeta(id)?.management);
    const embeddedRequest = async (key, tool, params, ctx, signal, modelView) => {
        const { submitManagedLaunch } = await import("./managed-launch-client.domain.mjs");
        const id = params?.id;
        const admission = tool.startsWith("subagent_spawn");
        const host = profile?.embeddedRoute("subagent", { admission, taskId: !admission && typeof id === "string" ? id : undefined });
        if (!host?.attachSubagentRecipient)
            throw profile?.componentUnavailable("subagents") ?? new Error("Shared Subagent authority is unavailable.");
        return submitManagedLaunch(pi, ctx, key, tool, params, signal, undefined, host, true, modelView);
    };
    pi.on("before_agent_start", (event) => {
        restrictContextFilesToWorktree(event.systemPromptOptions, PiCodingAgent.getAgentDir());
    });
    initializeNavigatorPanels(pi);
    const navigatorOwner = Symbol("subagents navigator factory");
    const agentSessionSettings = createAgentSessionSettings(pi);
    let catalogModelRegistry;
    let delegationOverride;
    let capOverride;
    let workspaceOverride;
    const activeWorkspace = () => workspaceOverride ?? (loadConfig().gitWorkspace === "worktree" ? "worktree" : "clone");
    const changeWorkspace = (mode) => {
        workspaceOverride = mode;
        pi.appendEntry("pi-better-subagents-workspace", { version: 1, mode });
    };
    let timingOverride = {};
    let skillsOverride;
    const savedSkills = () => {
        try {
            return configuredSkillExposure(loadConfig().defaultSkills);
        }
        catch (error) {
            return {
                mode: "inherit", paths: [], source: "config",
                error: error instanceof Error ? error.message : String(error),
            };
        }
    };
    const activeSkills = () => {
        if (skillsOverride)
            return { ...skillsOverride, source: "session" };
        return savedSkills();
    };
    const readSkillDefaults = () => {
        const skills = activeSkills();
        const value = skills.mode === "inherit" ? undefined : [...skills.paths];
        const error = skills.error ?? (skills.mode === "explicit" && skills.paths.length === 0
            ? "Selected skills has no paths. Add at least one skill path or choose Load no skills."
            : undefined);
        return { value, source: skills.source, ...(error ? { error } : {}) };
    };
    const changeSkills = (mode, paths) => {
        if (mode !== "explicit" && paths.length > 0)
            throw new Error("Only Selected skills carries a path list.");
        if (mode === "explicit" && paths.some((path) => !isAbsolute(path))) {
            throw new Error("Enter absolute skill paths so every child resolves the same files.");
        }
        const next = { mode, paths: [...paths] };
        skillsOverride = next;
        pi.appendEntry("pi-better-subagents-skills", { version: 1, ...next });
    };
    const sessionSkillChoice = () => {
        if (!skillsOverride)
            return undefined;
        if (skillsOverride.mode === "explicit" && skillsOverride.paths.length === 0) {
            throw new Error("Selected skills has no paths. Add at least one skill path or choose Load no skills before launching.");
        }
        if (skillsOverride.mode === "inherit")
            return {};
        return { value: skillsOverride.mode === "none" ? [] : [...skillsOverride.paths] };
    };
    const activeConcurrencyCap = () => capOverride ?? normalizeConcurrencyCap(loadConfig().maxConcurrent);
    const activeLaunchMode = () => normalizeLaunchMode(loadConfig().launchMode);
    const waitSerialRun = (id, signal) => waitForSubagentResult(id, {
        readMeta,
        effectiveStatus,
        isFinalResultStatus,
        assembleResult: (runId, meta, observed) => assembleSubagentResult(runId, meta, { maxBytes: 8192 }, "", `serial:${runId}`, observed),
        assembleOrphaned: (runId, meta) => assembleOrphanedResult(runId, meta, "", { maxBytes: 8192 }, `serial:${runId}`),
        stopRun: (runId) => { stopRun(runId); },
        signal,
    });
    const timingSettingsFor = (cfg = loadConfig()) => ({ ...cfg, ...timingOverride });
    const launchTimingParams = (params = {}) => ({
        ...params,
        max_minutes: params.max_minutes ?? timingOverride.maxMinutes,
    });
    const timingState = (cfg = loadConfig()) => {
        const envFor = (key) => {
            const raw = key === "toolWaitMinutes" ? process.env[TIMING_ENV.toolWait] : process.env[TIMING_ENV.stuck];
            return raw !== undefined && raw.trim() !== "" ? raw : undefined;
        };
        const sourceFor = (key) => envFor(key) !== undefined ? "environment"
            : timingOverride[key] !== undefined ? "session"
                : cfg[key] !== undefined && cfg[key] !== null ? "config" : "default";
        const timeoutEnv = process.env[TIMING_ENV.max];
        const timeoutSource = () => timingOverride.maxMinutes !== undefined ? "session"
            : timeoutEnv !== undefined && timeoutEnv.trim() !== "" ? "environment"
                : cfg.maxMinutes !== undefined && cfg.maxMinutes !== null ? "config" : "default";
        try {
            const sessionTimeout = timingOverride.maxMinutes !== undefined ? { max_minutes: timingOverride.maxMinutes } : {};
            const effective = resolveRunTiming({ params: sessionTimeout, settings: timingSettingsFor(cfg), env: process.env, startedAt: 0 });
            const defaults = resolveRunTiming({ settings: cfg, env: process.env, startedAt: 0 });
            const minutes = (ms) => ms === undefined ? 0 : ms / 60_000;
            return {
                maxMinutes: configuredMaxMinutes(sessionTimeout, timingSettingsFor(cfg), process.env),
                toolWaitMinutes: minutes(effective.toolWaitMs),
                stuckMinutes: minutes(effective.stuckMs),
                timeoutSource: timeoutSource(),
                toolWaitSource: sourceFor("toolWaitMinutes"),
                stuckSource: sourceFor("stuckMinutes"),
                defaultMaxMinutes: configuredMaxMinutes({}, cfg, process.env),
                defaultToolWaitMinutes: minutes(defaults.toolWaitMs),
                defaultStuckMinutes: minutes(defaults.stuckMs),
            };
        }
        catch (error) {
            return {
                maxMinutes: DEFAULT_TIMING_MINUTES.max,
                toolWaitMinutes: DEFAULT_TIMING_MINUTES.toolWait,
                stuckMinutes: DEFAULT_TIMING_MINUTES.stuck,
                timeoutSource: timeoutSource(),
                toolWaitSource: sourceFor("toolWaitMinutes"),
                stuckSource: sourceFor("stuckMinutes"),
                defaultMaxMinutes: DEFAULT_TIMING_MINUTES.max,
                defaultToolWaitMinutes: DEFAULT_TIMING_MINUTES.toolWait,
                defaultStuckMinutes: DEFAULT_TIMING_MINUTES.stuck,
                timingError: error instanceof Error ? error.message : String(error),
            };
        }
    };
    const changeCap = (cap) => {
        if (!isConcurrencyCap(cap))
            throw new Error("Concurrent subagents must be a positive whole number.");
        capOverride = cap;
        pi.appendEntry("pi-better-subagents-cap", { version: 1, maxConcurrent: cap });
    };
    const changeTiming = (key, minutes) => {
        const value = validatedTimingMinutes(minutes, key);
        timingOverride = { ...timingOverride, [key]: value };
        pi.appendEntry("pi-better-subagents-timing", { version: 1, ...timingOverride });
    };
    const changeMode = (mode) => {
        delegationOverride = mode;
        pi.appendEntry("pi-better-subagents-delegation", { version: 1, mode });
    };
    const resetSettings = () => {
        capOverride = undefined;
        delegationOverride = undefined;
        timingOverride = {};
        workspaceOverride = undefined;
        skillsOverride = undefined;
        pi.appendEntry("pi-better-subagents-workspace", { version: 1, mode: null });
        pi.appendEntry("pi-better-subagents-cap", { version: 1, maxConcurrent: null });
        pi.appendEntry("pi-better-subagents-delegation", { version: 1, mode: null });
        pi.appendEntry("pi-better-subagents-timing", { version: 1, maxMinutes: null, toolWaitMinutes: null, stuckMinutes: null });
        pi.appendEntry("pi-better-subagents-skills", { version: 1, mode: null });
    };
    const activeDelegationMode = () => delegationOverride ?? normalizeDelegationMode(loadConfig().delegationMode);
    const countRunning = () => directStorage.getStore() || directSelected() ? foreground.runningCount :
        listActiveMetasForParent(managed?.owner.pid ?? process.pid).filter((meta) => (!managed || meta.spawnPidStartTime === managed.owner.start) && effectiveStatus(meta) === "running").length;
    const capacityGate = () => managed ? managed.capacity(countRunning) : getSharedCapacityGate(countRunning);
    const workerOperations = createWorkerOperationsHost({
        pi,
        managedRoot: managed?.identity.root,
        childExtensionPath: childBridgeExtensionPath(selfDir()),
    });
    let resumeOrchestration;
    const notifyOwnedWait = (message, level = "warning") => {
        try {
            uiCtx?.ui?.notify?.(message, level);
        }
        catch { }
    };
    const stopPublishedAttempt = createOwnedAttemptStopper();
    cancelParkedForUi = async (id, reason) => {
        const parked = parkedWaitForRun(id);
        if (!parked)
            return false;
        try {
            await cancelParkedWait(workerOperations.service, parked, reason, { stopAttempt: stopPublishedAttempt });
            if (parked.meta.assignment)
                enqueueCompletionCallback(pi, id);
        }
        finally {
            syncHealthTicker();
        }
        return true;
    };
    const settingsConfig = () => {
        const timing = timingState();
        const selection = runtimeMode();
        return {
            executionMode: managed ? "managed" : selection.effectiveMode,
            runtimeMode: selection,
            delegationMode: activeDelegationMode(), maxConcurrent: activeConcurrencyCap(),
            sources: { delegationMode: delegationOverride ? "session" : "config",
                maxConcurrent: capOverride !== undefined ? "session" : "config" },
            timing: {
                toolWaitMinutes: timing.toolWaitMinutes, stuckMinutes: timing.stuckMinutes,
                sources: { toolWaitMinutes: timing.toolWaitSource, stuckMinutes: timing.stuckSource },
                ...(timing.timingError ? { error: timing.timingError } : {}),
            },
        };
    };
    const effectiveSettings = () => effectiveSubagentSettings(settingsConfig(), profile?.snapshot().backends.subagents === "embedded" ? workObservation()?.activity?.active ?? 0 : countRunning(), capacityGate().pending);
    const saveSettings = () => {
        try {
            const skills = activeSkills();
            if (!skillsOverride && skills.error) {
                return {
                    ok: false,
                    message: `Cannot save subagent defaults: the saved defaultSkills value is invalid (${skills.error}). ` +
                        `Choose a skill mode in this session to replace it, or fix the saved config first.`,
                };
            }
            if (skills.mode === "explicit" && skills.paths.length === 0) {
                return { ok: false, message: "Add at least one skill path, or choose Load no skills." };
            }
            const cfg = loadConfig();
            const savedSkillValue = cfg.defaultSkills;
            const hasSavedSkillChoice = savedSkillValue !== undefined && savedSkillValue !== null;
            const savedTiming = {};
            const timeout = timingState();
            if (timingOverride.maxMinutes !== undefined) {
                savedTiming.maxMinutes = timingOverride.maxMinutes;
            }
            else if (timeout.timeoutSource === "environment") {
                if (timeout.timingError)
                    return { ok: false, message: `Could not save subagent defaults: ${timeout.timingError}` };
                savedTiming.maxMinutes = timeout.maxMinutes;
            }
            else if (isTimingMinutes(cfg.maxMinutes)) {
                savedTiming.maxMinutes = cfg.maxMinutes;
            }
            if (timingOverride.toolWaitMinutes !== undefined) {
                savedTiming.toolWaitMinutes = timingOverride.toolWaitMinutes;
            }
            else if (isTimingMinutes(cfg.toolWaitMinutes)) {
                savedTiming.toolWaitMinutes = cfg.toolWaitMinutes;
            }
            if (timingOverride.stuckMinutes !== undefined) {
                savedTiming.stuckMinutes = timingOverride.stuckMinutes;
            }
            else if (isTimingMinutes(cfg.stuckMinutes)) {
                savedTiming.stuckMinutes = cfg.stuckMinutes;
            }
            writeSubagentSettings({
                ...(workspaceOverride ? { gitWorkspace: workspaceOverride } : {}),
                delegationMode: activeDelegationMode(),
                maxConcurrent: activeConcurrencyCap(),
                ...savedTiming,
                ...(skills.mode === "inherit" && !hasSavedSkillChoice ? {} : {
                    defaultSkills: skills.mode === "inherit" ? null : [...skills.paths],
                }),
            });
            const sessionTimeout = timingOverride.maxMinutes;
            resetSettings();
            if (sessionTimeout !== undefined)
                changeTiming("maxMinutes", sessionTimeout);
            return { ok: true, message: "Subagent defaults saved." };
        }
        catch (error) {
            return { ok: false, message: `Could not save subagent defaults: ${error instanceof Error ? error.message : String(error)}` };
        }
    };
    readDelegation = () => ({
        mode: activeDelegationMode(),
        source: delegationOverride ? "session" : "config",
    });
    cycleDelegation = () => {
        const current = activeDelegationMode();
        const next = DELEGATION_MODES[(DELEGATION_MODES.indexOf(current) + 1) % DELEGATION_MODES.length];
        changeMode(next);
    };
    saveDelegationDefault = (mode) => {
        try {
            writeDelegationMode(mode);
        }
        catch (error) {
            return { ok: false, message: `Could not save the delegation default: ${error instanceof Error ? error.message : String(error)}` };
        }
        delegationOverride = undefined;
        pi.appendEntry("pi-better-subagents-delegation", { version: 1, mode: null });
        return { ok: true, message: `Delegation default saved: ${mode}.` };
    };
    const restoreDelegationMode = (ctx) => {
        delegationOverride = undefined;
        capOverride = undefined;
        timingOverride = {};
        workspaceOverride = undefined;
        skillsOverride = undefined;
        const branch = ctx.sessionManager?.getBranch?.();
        if (!Array.isArray(branch))
            return;
        for (const entry of branch) {
            if (entry.type === "custom" && entry.customType === "pi-better-subagents-timeout") {
                const data = entry.data;
                if (data?.version === 1) {
                    const next = { ...timingOverride };
                    if (data.maxMinutes === null)
                        delete next.maxMinutes;
                    else if (isTimingMinutes(data.maxMinutes))
                        next.maxMinutes = data.maxMinutes;
                    timingOverride = next;
                }
                continue;
            }
            if (entry.type === "custom" && entry.customType === "pi-better-subagents-cap") {
                const data = entry.data;
                if (data?.version === 1) {
                    if (data.maxConcurrent === null)
                        capOverride = undefined;
                    else if (isConcurrencyCap(data.maxConcurrent))
                        capOverride = data.maxConcurrent;
                }
            }
            if (entry.type === "custom" && entry.customType === "pi-better-subagents-skills") {
                const data = entry.data;
                if (data?.version !== 1)
                    continue;
                if (data.mode === null) {
                    skillsOverride = undefined;
                }
                else if ((data.mode === "inherit" || data.mode === "none") && Array.isArray(data.paths) && data.paths.length === 0) {
                    skillsOverride = { mode: data.mode, paths: [] };
                }
                else if (data.mode === "explicit" && Array.isArray(data.paths)
                    && data.paths.every((path) => typeof path === "string" && isAbsolute(path))) {
                    skillsOverride = { mode: "explicit", paths: [...data.paths] };
                }
                continue;
            }
            if (entry.type === "custom" && entry.customType === "pi-better-subagents-workspace") {
                const data = entry.data;
                if (data?.version === 1 && (data.mode === "worktree" || data.mode === "clone" || data.mode === null)) {
                    workspaceOverride = data.mode ?? undefined;
                }
            }
            if (entry.type === "custom" && entry.customType === "pi-better-subagents-timing") {
                const data = entry.data;
                if (data?.version !== 1)
                    continue;
                const next = {};
                if (isTimingMinutes(data.maxMinutes))
                    next.maxMinutes = data.maxMinutes;
                if (isTimingMinutes(data.toolWaitMinutes))
                    next.toolWaitMinutes = data.toolWaitMinutes;
                if (isTimingMinutes(data.stuckMinutes))
                    next.stuckMinutes = data.stuckMinutes;
                timingOverride = next;
                continue;
            }
            if (entry.type !== "custom" || entry.customType !== "pi-better-subagents-delegation")
                continue;
            const data = entry.data;
            if (data?.version !== 1)
                continue;
            if (data.mode === null)
                delegationOverride = undefined;
            else if (isDelegationMode(data.mode))
                delegationOverride = data.mode;
        }
    };
    const unsubscribeDelegationRequest = pi.events?.on?.(DELEGATION_MODE_REQUEST, (data) => {
        if (data && typeof data === "object")
            data.mode = activeDelegationMode();
    });
    const directRows = new Map();
    const captureDirect = (meta) => {
        if (!meta || !directStorage.getStore() || !foreground.runs.has(meta.id))
            return;
        directRows.set(meta.id, localWorkRow(meta));
    };
    let offDirect = profile ? onMetaChanged(captureDirect) : undefined;
    healthPi = pi;
    recoverWorkerWaitsAfterExit = reconcileWorkerWaits;
    let requestedNavigatorObservation = false;
    ensureSubagentProvider(() => {
        if (profile?.snapshot().managed.status === "pending")
            requestedNavigatorObservation = true;
        else
            void activateWorkObservation();
    });
    registerSubagentsGoalProvider(pi);
    observeSandboxPermissions(pi);
    const registeredSpawnSchemas = new Map();
    const registerSpawnTool = (definition) => {
        registeredSpawnSchemas.set(definition.name, definition.parameters);
        const registered = managed ? { ...definition, async execute(key, params, signal, onUpdate, ctx) {
                ctx = captureLaunchContext(ctx);
                restoreDelegationMode(ctx);
                await workerOperations.start();
                return launchWorkflowAssignment(pi, ctx, key, params, args => definition.execute(key, args, signal, onUpdate, ctx));
            } } : { ...definition, description: definition.description + " In Direct mode the foreground owns the child until exit. Saved session continuation requires Embedded or Managed. Workflow assignments and worker waits require Managed.", async execute(key, params, signal, onUpdate, ctx) {
                ctx = captureLaunchContext(ctx);
                const modelView = newCatalogLaunch(definition.name, params) ? captureForegroundModels(ctx) : undefined;
                catalogHostFrom(ctx);
                const selection = runtimeMode();
                const mode = selection.effectiveMode;
                const owner = foreground;
                const startup = profile && await waitForProfile(profile, signal);
                if (owner !== foreground || sessionTornDown)
                    throw new Error("Subagent launch cancelled because its session changed.");
                const backend = startup ? startup.backends.subagents : "managed";
                if (startup && !backend)
                    throw profile.componentUnavailable("subagents");
                const request = params;
                const jobs = [request, request.shared, ...(request.jobs ?? [])];
                const directUnsupported = request.workflow ? "Durable workflow assignments require Managed execution."
                    : jobs.some(job => job?.session_id !== undefined || job?.session_name !== undefined) ? "Conversation continuation requires Managed execution."
                        : jobs.some(job => job?.allow_nested) ? "Nested delegation requires Managed execution." : undefined;
                const withLaunchDetails = (result, backend, fallback) => {
                    const details = { ...result.details, executionMode: backend, requestedExecutionMode: mode, runtimeMode: selection,
                        ...(backend === "direct" && { executionCapabilities: {
                                durableContinuation: false, durableAssignments: false, workerWaits: false, nestedDelegation: false,
                            } }), ...(backend === "embedded" && { executionCapabilities: {
                                durableContinuation: true, durableAssignments: false, workerWaits: false, nestedDelegation: false,
                            } }), ...(fallback && { fallback }) };
                    return { ...result, details, ...("structuredContent" in result ? { structuredContent: details } : {}) };
                };
                const launchDirect = (fallback) => {
                    signal?.throwIfAborted();
                    if (directUnsupported)
                        throw new Error(directUnsupported);
                    restoreDelegationMode(ctx);
                    return owner.launch(signal, async () => {
                        const result = await withForegroundModels(ctx, modelView, context => definition.execute(key, params, signal, onUpdate, context));
                        const receipt = result.details;
                        if (owner === foreground && (receipt?.launched === true || Array.isArray(receipt?.launched) && receipt.launched.length > 0)) {
                            directAvailability = { status: "available" };
                        }
                        return withLaunchDetails(result, "direct", fallback);
                    }, fallback && (() => {
                        if (!canFallbackToDirect({ mode, managedFailure: fallback, supportsDirect: !directUnsupported,
                            directPreflight: "passed", cancelled: signal?.aborted === true }))
                            throw new Error(fallback.message);
                    }));
                };
                if (backend === "direct") {
                    const fallback = profile.status("subagents").fallback;
                    if (fallback) {
                        if (directUnsupported)
                            throw new Error(directUnsupported);
                        try {
                            await verifyManagedFallbackState();
                        }
                        catch (error) {
                            const message = error instanceof Error ? error.message : String(error);
                            directAvailability = { status: "unavailable", failure: { reason: "unsafe-trust-boundary", stage: "shared-runtime-state", message, admission: "not-submitted" } };
                            throw error;
                        }
                    }
                    return observeNavigatorLaunch(ctx, "subagents", key, "Subagent launch", () => launchDirect(fallback));
                }
                if (backend === "embedded") {
                    if (request.workflow)
                        throw new Error("Durable workflow assignments require Managed execution.");
                    return observeNavigatorLaunch(ctx, "subagents", key, "Subagent launch", async () => {
                        const result = await embeddedRequest(key, definition.name, params, ctx, signal, modelView);
                        return result.isError ? result : withLaunchDetails(result, "embedded");
                    });
                }
                const expected = startup?.managed.status === "available" ? startup.managed.owner : undefined;
                const { submitManagedLaunch } = await import("./managed-launch-client.domain.mjs");
                bindManagedObservation(ctx);
                void activateWorkObservation();
                return launchWorkflowAssignment(pi, ctx, key, params, async (args) => await observeNavigatorLaunch(ctx, "subagents", key, "Subagent launch", async () => {
                    const result = await submitManagedLaunch(pi, ctx, key, definition.name, args, signal, expected, undefined, false, modelView);
                    return result.isError ? result : withLaunchDetails(result, "managed");
                }));
            } };
        pi.registerTool(registered);
        if (definition.name === "subagent_spawn")
            acceptanceSpawnToolRef = registered;
    };
    announceExecutionAdapter(pi, {
        parametersFor: (name) => registeredSpawnSchemas.get(name),
        runApplication: TASK_BUILTINS.includes(RUN_APPLICATION),
    });
    let acceptanceResultToolRef;
    function publishAcceptanceHooks(tool) {
        if (process.env.PI_CATALOG_ACCEPTANCE_PROBE !== "1")
            return;
        if (tool)
            acceptanceResultToolRef = tool;
        globalThis[Symbol.for("pi-better-subagents.acceptance-hooks")] = {
            subagentResult: acceptanceResultToolRef,
            subagentSpawn: acceptanceSpawnToolRef,
            subagentStop: acceptanceStopToolRef,
            listRows: () => acceptanceProviderRef?.listRows(Date.now()) ?? [],
            renderDetail: (id, width = 100) => renderRegisteredWorkDetail("subagents", id, width),
        };
    }
    function catalogHostFrom(ctx) {
        if (!managed)
            noteCatalogHostContext(ctx, () => agentSessionSettings.snapshot());
        if (typeof ctx.sessionManager?.getBranch === "function")
            agentSessionSettings.restore(ctx);
        catalogModelRegistry = ctx.modelRegistry;
        const cfg = loadConfig();
        return {
            sessionSettings: agentSessionSettings.snapshot(),
            getSessionSettings: () => agentSessionSettings.snapshot(),
            cwd: ctx.cwd,
            projectTrusted: typeof ctx.isProjectTrusted === "function" ? ctx.isProjectTrusted() : false,
            userRoot: defaultUserRoot(),
            projectConfigDirName,
            registry: ctx.modelRegistry,
            foregroundModel: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined,
            configuredDefaultModel: cfg.defaultModel,
            tiers: tiersForLaunch(cfg),
            hasUI: ctx.hasUI === true,
            select: typeof ctx.ui?.select === "function"
                ? (title, options) => ctx.ui.select(title, options)
                : undefined,
        };
    }
    function catalogResult(clarification) {
        return {
            content: [{ type: "text", text: clarification.message }],
            details: {
                status: "clarification-needed",
                launched: false,
                wrote: false,
                choices: [...clarification.choices],
            },
        };
    }
    function catalogLaunchHost(ctx) {
        const host = catalogHostFrom(ctx);
        noteCatalogHost(host);
        const models = foregroundModels(ctx);
        return models ? { ...host, registry: models.registry, foregroundModel: models.foregroundModel } : host;
    }
    async function admitCatalog(ctx, jobs) {
        const host = catalogLaunchHost(ctx);
        if (!jobs.some((job) => hasCatalogSelector(job))) {
            return { status: "ready", jobs: jobs };
        }
        const snapshot = managed ? await managed.snapshot(host) : loadLaunchSnapshot(host);
        const clarified = await clarifyCatalogRequest(jobs, { hasUI: host.hasUI === true, select: host.select });
        if (clarified.status === "clarification-needed")
            return clarified;
        const prepared = [];
        for (const job of clarified.jobs) {
            if (!hasCatalogSelector(job)) {
                prepared.push(job);
                continue;
            }
            const result = await prepareCatalogJob(snapshot, job, host);
            if (result.status === "blocked")
                throw new Error(result.message);
            if (result.status !== "ready") {
                prepared.push(job);
                continue;
            }
            if (result.assign.catalog.toolAllowlist && !managed?.supervisorScope) {
                throw new Error("This catalog toolAllowlist requires a scoped Supervisor runtime launch. No worker was started.");
            }
            prepared.push({ ...job, ...result.assign });
        }
        return { status: "ready", jobs: prepared, snapshot };
    }
    async function spawnSubagentRun(ctx, p, batchInfo, resume, internal) {
        const direct = directStorage.getStore() ? foreground : undefined;
        const supervisorScope = managed?.supervisorScope;
        if (direct && (resume || p.session_id || p.allow_nested))
            throw new Error("Conversation continuation and nested delegation require Managed execution.");
        const { resolveChildClosure, resolveChildLaunch, configSnapshot } = await import("./child-dependencies.mjs");
        const { resolveSubagentWorkspace, linkedWorktreeGitDir } = await import("./git-workspace.domain.mjs");
        const { workspaceChoice, restoreWorkspace, discardWorkspace, markWorkspaceWriter } = await import("./isolated-workspace.domain.mjs");
        const { PREFLIGHT_ENV } = await import("./child-preflight.mjs");
        assertThinkingLevel(p.thinking);
        normalizeSkillExposure(p.skills, "skills");
        if (resume && !internal?.resumeWait) {
            const parked = parkedWaitForRun(resume.prior.id);
            if (parked)
                throw new ContinuationError(manualResumeRefusal(parked));
        }
        const permissionPlan = resolveSubagentPermissions(pi, p.sandbox, resume && { runId: resume.prior.id, sandbox: resume.recipe.sandbox });
        if (permissionPlan.sandboxEnabled) {
            const support = describeSandboxSupport();
            if (!support.supported) {
                const remedy = permissionPlan.permissions
                    ? "Turn off the Subagents sandbox in /harness-settings sandbox settings to run without confinement."
                    : resume ? "Launch a new subagent with sandbox:false to run without confinement."
                        : "Pass sandbox:false to run without confinement.";
                throw new Error(`Task sandbox unavailable: ${support.reason} ${remedy}`);
            }
        }
        const processPolicy = describeSubagentProcessPolicy(permissionPlan, process.platform);
        const processAccess = effectiveWorkerProcessAccess(permissionPlan);
        const taskPermissions = permissionPlan.inactiveProfile
            ? { ...DEFAULT_TASK_PERMISSIONS, processAccess }
            : permissionPlan.permissions;
        const cfg = loadConfig();
        resolveRunTiming({ params: launchTimingParams(p), settings: timingSettingsFor(cfg), env: process.env, startedAt: 0 });
        let model;
        let thinking;
        if (resume) {
            assertThinkingLevel(resume.recipe.effort, "saved effort");
            const baseModel = parseModelThinking(resume.recipe.model, resume.recipe.effort);
            if (p.model !== undefined) {
                const explicit = parseModelThinking(p.model, p.thinking ?? baseModel.thinking);
                model = explicit.model;
                thinking = explicit.thinking;
            }
            else {
                model = baseModel.model;
                thinking = p.thinking ?? baseModel.thinking;
            }
        }
        else if (p.catalogResolved === true) {
            model = p.model;
            thinking = p.thinking;
        }
        else {
            const requestedModel = p.model ?? cfg.defaultModel ?? (ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined);
            const parsed = parseModelThinking(requestedModel, p.thinking);
            model = parsed.model;
            thinking = parsed.thinking;
        }
        if (!resume && !direct) {
            if (managed) {
                const { cleanupTerminalRunRetentionMs, cleanupSessionRetentionMs, maxRegistryBytes } = cfg;
                managed.scheduleRegistryCleanup({ cleanupTerminalRunRetentionMs, cleanupSessionRetentionMs, maxRegistryBytes }, forgetRunCaches);
            }
            else {
                runDailyCleanupOnce({ config: cfg });
                for (const removed of enforceRegistrySizeCapOnce({ config: cfg }).removed)
                    forgetRunCaches(removed);
            }
        }
        const supervision = supervisorScope !== undefined;
        const callbackOrigin = supervision ? undefined : internal?.parkOwner
            ? { cwd: internal.parkOwner.workspace, sessionId: internal.parkOwner.sessionId }
            : callbackOriginFromContext(ctx);
        if (!supervision)
            activeCallbackOrigin = callbackOriginFromContext(ctx);
        const sandboxEnabled = permissionPlan.sandboxEnabled;
        const id = internal?.assignedRunId ?? managed?.attempt() ?? nextRunId();
        const sessionId = resume ? resume.conversation.sessionId : id;
        const rootRunId = resume ? resume.rootRunId : id;
        const childSessionDir = resume
            ? resume.recipe.sessionDir
            : sandboxEnabled ? join(sessionsDir(), id) : sessionsDir();
        if (p.isolation === false && p.git_clone_workspace)
            throw new Error("Choose either live checkout or git_clone_workspace.");
        if (p.recover_in_clone && (!resume || resume.recipe.workspace?.mode !== "worktree" || internal?.resumeWait)) {
            throw new Error("Clone handoff requires an explicit continuation of a linked worktree.");
        }
        if (resume && p.isolation !== undefined && Boolean(resume.recipe.workspace || resume.recipe.gitCloneWorkspace) !== p.isolation) {
            throw new ContinuationError("Changing isolation would replace the saved workspace.");
        }
        const handoffAuthority = p.recover_in_clone ? resume?.recipe.workspaceAuthority : undefined;
        if (p.recover_in_clone && resume) {
            const previous = handoffAuthority?.sandbox;
            const permissions = taskPermissions ?? DEFAULT_TASK_PERMISSIONS;
            assertAssignmentPermissionScope(handoffAuthority, {
                mandatoryPermissions: permissionPlan.enforced,
                sandbox: sandboxEnabled ? {
                    root: resume.recipe.sandboxDir,
                    denyWrite: previous?.denyWrite ?? [],
                    permissions: {
                        ...DEFAULT_TASK_PERMISSIONS, ...permissions, ...resolveCommandSettings(permissions),
                        processAccess: permissions.processAccess ?? "off",
                    },
                } : null,
            });
        }
        const selected = normalizeTools(p.tools ?? cfg.defaultTools ?? (p.clean ? SAFE_CLEAN_TOOLS : SAFE_DEFAULT_TOOLS));
        let isolated = resume?.recipe.workspace;
        if (!resume && !p.sandbox_dir && p.isolation !== false) {
            isolated = workspaceChoice(p.cwd ?? ctx.cwd, id, p.git_clone_workspace ? "clone" : activeWorkspace(), p.git_clone_workspace ? "write" : selected, p.git_clone_workspace ? "" : p.exclude_tools ?? "");
        }
        const ownedCloneWorkspace = !resume && !p.sandbox_dir && (isolated || p.git_clone_workspace) ? taskWorkspaceDir(id) : undefined;
        if (direct && ownedCloneWorkspace)
            ensureOwnedDirectory(dirname(ownedCloneWorkspace));
        let lease;
        let spawned;
        let evidence;
        let launchScratch;
        let committed = false;
        let createdWorkspace = false;
        try {
            if (!resume)
                mkdirSync(childSessionDir, { recursive: true });
            mkdirSync(runDir(id), { recursive: true });
            recordLaunchAttempt(id);
            if (resume || managed)
                lease = acquireConversationLease({ sessionId, attemptId: id });
            if (resume) {
                revalidateContinuationUnderLease(resume, callbackOrigin, managed?.authorizeConversation);
                if (isolated)
                    isolated = restoreWorkspace(isolated, p.recover_in_clone, resume.prior.id);
            }
            if (!resume && isolated) {
                const root = taskWorkspaceDir(id);
                mkdirSync(dirname(root), { recursive: true });
                mkdirSync(root, { mode: 0o700 });
                createdWorkspace = true;
            }
            const workspaceOptions = {
                ctxCwd: ctx.cwd, cwd: p.cwd, sandboxDir: p.sandbox_dir ?? ownedCloneWorkspace,
                gitCloneWorkspace: p.git_clone_workspace, runId: id, runDirPath: runDir(id), sandboxEnabled,
            };
            const workspace = resume
                ? { cwd: resume.recipe.cwd, requestedSandboxDir: resume.recipe.sandboxDir }
                : isolated || p.git_clone_workspace
                    ? await prepareLaunchWorkspace(workspaceOptions, p.git_clone_workspace ? undefined : isolated)
                    : resolveSubagentWorkspace(workspaceOptions);
            if (!resume && isolated && p.git_clone_workspace)
                isolated = { ...isolated, subdir: "" };
            let workspaceNote = isolated ? `Git workspace: ${isolated.mode} at ${workspace.cwd}. Base ${isolated.base}.`
                + (isolated.mode === "worktree" && sandboxEnabled ? " Git metadata is shared outside this checkout. If the sandbox denies a Git operation, report the operation and current changes. The parent can review them here or continue this session with recover_in_clone:true." : "") : "";
            const cwd = workspace.cwd;
            const requestedSandboxDir = workspace.requestedSandboxDir;
            const sessionSkills = resume ? undefined : sessionSkillChoice();
            if (!resume && !sessionSkills) {
                const saved = savedSkills();
                if (saved.error) {
                    throw new Error(`Cannot read config defaultSkills: ${saved.error}`);
                }
            }
            const skills = resolveSkillExposure(resume
                ? { saved: { paths: resume.recipe.skills }, cwd }
                : {
                    requested: p.skills,
                    catalog: p.catalog?.effective?.skills?.value,
                    session: sessionSkills,
                    configured: cfg.defaultSkills,
                    cwd,
                });
            if (requestedSandboxDir)
                mkdirSync(requestedSandboxDir, { recursive: true });
            const prompt = supervisorScope && /^[-@]/.test(p.prompt) ? `Supervisor investigation\n\n${p.prompt}` : p.prompt;
            const workerPrompt = workspaceNote ? workspaceNote + "\n\n" + prompt : prompt;
            writeFileSync(promptPathFor(id), workerPrompt);
            const requestedTools = supervisorScope ? "" : resume ? callerLaunchTools(resume.recipe.tools) : p.tools;
            const requestedExcludeTools = resume ? resume.recipe.excludeTools ?? "" : p.exclude_tools ?? "";
            const clean = resume ? resume.recipe.clean : p.clean === true;
            const allowNested = resume ? resume.recipe.allowNested : p.allow_nested === true;
            const approve = resume ? resume.recipe.approve : p.approve === true;
            const gitCloneWorkspace = isolated ? isolated.mode === "clone" : resume ? resume.recipe.gitCloneWorkspace : p.git_clone_workspace === true;
            const callbackEnabled = !supervision && (resume ? p.callback ?? resume.recipe.callback : p.callback !== false);
            const launchName = resume ? resume.recipe.name : p.name;
            const launchCatalog = resume
                ? resume.recipe.catalog
                : p.catalog;
            let allow = normalizeTools(requestedTools ?? cfg.defaultTools ?? (clean ? SAFE_CLEAN_TOOLS : SAFE_DEFAULT_TOOLS));
            if (allowNested) {
                const have = new Set(allow.split(","));
                allow = [...allow.split(","), ...SUBAGENT_TOOLS.filter((t) => !have.has(t))]
                    .filter(Boolean).join(",");
            }
            const requestedExcludes = new Set(requestedExcludeTools.split(",").map((t) => t.trim()).filter(Boolean));
            const productionBridgeSchemas = resolveProductionSchemas(pi, DEFAULT_WORKER_BRIDGE_TOOLS);
            const bridgePlan = planWorkerBridgeTools({
                allow: allow.split(",").filter(Boolean),
                excluded: [...requestedExcludes],
                clean,
                explicitTools: requestedTools !== undefined,
                productionSchemas: new Set(productionBridgeSchemas.schemas.keys()),
            });
            if (managed) {
                const captured = new Set(managed.backgroundTools());
                bridgePlan.tools = bridgePlan.tools.filter(name => captured.has(name));
                if (requestedTools && requestedTools.split(",").some(name => DEFAULT_WORKER_BRIDGE_TOOLS.includes(name.trim()) && !captured.has(name.trim()))) {
                    throw new Error("The original Pi host did not authorize the requested Background capability");
                }
                const has = (name) => bridgePlan.tools.includes(name);
                bridgePlan.capabilities = { background: { spawn: has("bg_task_spawn"), watch: has("bg_task_watch"), status: has("bg_task_status"), log: has("bg_task_log") }, wait: has("wait_for_operations"), acknowledge: has("acknowledge_operation_result"), parking: has("wait_for_operations") };
            }
            const parent = supervision ? undefined : ownerBindingFromContext(ctx);
            const assignment = direct || managed?.shared || !parent ? undefined : internal?.resumeWait && resume?.prior.assignment
                ? resume.prior.assignment
                : parent.sessionId && typeof ctx.sessionManager?.getBranch === "function" ? { version: 1, assignmentId: id,
                    owner: { kind: "worker-conversation", sessionId, workspace: cwd, branchId: parent.branchId, goalId: parent.goalId },
                    recipient: { kind: "parent-session", ...parent } } : undefined;
            if (direct || !workerOperations.available) {
                bridgePlan.tools = [];
                bridgePlan.capabilities = { background: { spawn: false, watch: false, status: false, log: false }, wait: false, acknowledge: false, parking: false };
            }
            if (assignment && !requestedExcludes.has("report_assignment_result")) {
                bridgePlan.tools = [...bridgePlan.tools, "report_assignment_result"];
                bridgePlan.capabilities = { ...bridgePlan.capabilities, reportAssignment: true };
                productionBridgeSchemas.schemas.set("report_assignment_result", createToolDescriptor("report_assignment_result"));
            }
            assertWaitToolDependencies(bridgePlan.capabilities, bridgePlan.tools);
            const bridgeEnabled = bridgePlan.tools.length > 0;
            if (direct && allow.split(",").some(name => [...DEFAULT_WORKER_BRIDGE_TOOLS, "report_assignment_result", ...SUBAGENT_TOOLS].includes(name.trim()))) {
                throw new Error("Durable worker operations and nested delegation require Managed execution. Run ordinary background work in the owning foreground session, or select Managed Subagents and Background Tasks for supervised worker operations.");
            }
            if (bridgeEnabled) {
                allow = [...new Set([...allow.split(",").filter(Boolean), ...bridgePlan.tools])].join(",");
            }
            if (!clean) {
                const names = allow.split(",").filter(Boolean);
                if (!resume)
                    addEditablePatch(names, requestedExcludes);
                allow = [...new Set(names)].join(",");
            }
            if (sandboxEnabled && requestedTools === undefined && processAccess === "read") {
                allow = [...new Set([...allow.split(","), "process_list"])].join(",");
            }
            const commandSettings = resolveCommandSettings(permissionPlan.permissions);
            if (sandboxEnabled && !commandSettings.shell) {
                allow = applyDirectApplicationLoadout(allow.split(",").filter(Boolean), {
                    shell: false, excluded: requestedExcludes,
                }).tools.join(",");
            }
            const bridgeToolNames = new Set(bridgeEnabled ? bridgePlan.tools : []);
            const withheldBridgeReasons = new Map(bridgePlan.withheld.map((tool) => [tool.name, tool.reason]));
            const plannedTools = allow.split(",").filter((name) => name && !requestedExcludes.has(name) && !bridgeToolNames.has(name));
            const continuationRuntime = selectContinuationRuntime({ currentDir: selfDir(), recipe: resume?.recipe });
            const workerPath = (path) => continuationRuntime?.mapPath(path) ?? path;
            const workerArgs = (args) => continuationRuntime?.mapArgs(args) ?? args;
            const workerResolvePath = (spec) => {
                const path = resolveExtensionPath(spec);
                return path ? workerPath(path) : path;
            };
            const normalProviders = ordinaryChildConfig(cfg, managed?.activeProviders?.() ?? activeChildProviders(pi));
            const taskTools = sandboxEnabled ? planTaskTools({
                requested: plannedTools,
                settings: permissionPlan.tools, network: permissionPlan.permissions?.network ?? true,
                processAccess,
                builtins: [...TASK_BUILTINS, "codemode"], registered: pi.getAllTools?.() ?? [],
                toolExtensions: normalProviders.toolExtensions, resolvePath: workerResolvePath,
            }) : undefined;
            const requiredToolNames = new Set(requestedTools === undefined
                ? []
                : requestedTools.split(",").map((name) => name.trim()).filter(Boolean));
            const toolSelection = taskTools
                ? selectEffectiveTaskTools({
                    tools: allow.split(",").filter(Boolean), plan: taskTools, required: requiredToolNames,
                })
                : undefined;
            if (toolSelection?.required.length) {
                const detail = toolSelection.required
                    .map((tool) => `${tool.name} (${withheldBridgeReasons.get(tool.name) ?? tool.reason})`).join(", ");
                throw resume
                    ? new ContinuationError(`Cannot continue ${resume.prior.id}: its frozen launch requires tool(s) this parent can no longer provide: ${detail}. ` +
                        `Launch a new run instead of continuing this conversation. ${processPolicy}`)
                    : new Error(`Requested tool(s) are not available in the task sandbox: ${detail}. ` +
                        `Check the child tool provider and the Subagents resource permissions; nothing was launched.`);
            }
            if (toolSelection) {
                if (plannedTools.length > 0 && toolSelection.tools.length === 0) {
                    throw new Error(`No requested tool has a verified task sandbox adapter: ${toolSelection.refused.map((tool) => `${tool.name} (${withheldBridgeReasons.get(tool.name) ?? tool.reason})`).join(", ")}.`);
                }
                allow = toolSelection.tools.join(",");
            }
            const legacyToolLoading = resume !== undefined && !resume.recipe.toolLoadingVersion;
            let extensionConfig = cfg;
            if (!sandboxEnabled && !legacyToolLoading)
                extensionConfig = normalProviders;
            if (legacyToolLoading && cfg.inheritExtensions)
                extensionConfig = { ...cfg, toolExtensions: {} };
            if (supervisorScope)
                extensionConfig = { ...extensionConfig, inheritExtensions: false, toolExtensions: {} };
            const capturedModels = !resume && p.catalogResolved === true ? foregroundModels(ctx) : undefined;
            const dependencyOptions = {
                model, virtual: capturedModels ? capturedModels.isVirtual(model) : (() => {
                    const slash = model?.indexOf("/") ?? -1;
                    return slash > 0 && ctx.modelRegistry?.find?.(model.slice(0, slash), model.slice(slash + 1))?.api === "pi-virtual";
                })(), config: extensionConfig, resolvePath: workerResolvePath,
                configPaths: [configPath(), workerPath(join(selfDir(), "config.json"))],
            };
            const extensionAllowlist = () => allow.split(",")
                .filter(name => !requestedExcludes.has(name) && !bridgeToolNames.has(name)).join(",");
            const { resolution, fullResolution } = await resolveChildLaunch({ ...dependencyOptions, resolution: resolveExtensions({
                    tools: sandboxEnabled ? allow.split(",").filter((name) => SDK_BUILTIN_TOOLS.includes(name)).join(",") : extensionAllowlist(),
                    model, clean, allowNested: sandboxEnabled ? false : allowNested, config: extensionConfig,
                }) }, taskTools?.trusted.map(tool => tool.loadPath) ?? []);
            if (supervision && (resolution.mode !== "isolated" || resolution.unmapped.length)) {
                throw new Error("Supervision requires an isolated worker with fixed evidence providers.");
            }
            if (!sandboxEnabled && resolution.mode === "isolated" &&
                fullResolution.specs.every((spec) => Object.values(ORDINARY_TOOL_PROVIDERS).includes(spec))) {
                const missingTools = resolution.unmapped.filter((name) => requiredToolNames.has(name));
                if (missingTools.length)
                    throw new Error(`No provider for required child tools: ${missingTools.join(", ")}. Configure toolExtensions or change the requested tools.`);
            }
            const { args: resolvedExtArgs, missing } = extensionArgs(resolution, (spec) => resolution.paths[spec] ?? workerResolvePath(spec));
            const trustedExtArgs = fullResolution.specs.map(spec => fullResolution.paths[spec])
                .filter(path => !resolvedExtArgs.includes(path)).flatMap(path => ["--extension", path]);
            const codemodeArgs = !sandboxEnabled && allow.split(",").includes("codemode") && !requestedExcludes.has("codemode")
                ? ["--extension", join(selfDir(), "child-codemode.ts")] : [];
            const harnessRoot = resolution.mode !== "inherit" && workerResolvePath("npm:pi-better-harness");
            const modelPrompt = harnessRoot && join(harnessRoot, "extensions", "codex-model-prompt", "index.ts");
            const modelPromptArgs = modelPrompt && existsSync(modelPrompt) &&
                (!resume?.recipe.extensionArgs || resume.recipe.extensionArgs.includes(modelPrompt))
                ? ["--extension", modelPrompt] : [];
            const ordinaryControls = supervisorScope ? [] : [...codemodeArgs, ...modelPromptArgs,
                "--extension", childSteerExtensionPath(), "--extension", join(selfDir(), "child-ownership.ts")];
            const extArgs = workerArgs([...resolvedExtArgs, ...trustedExtArgs, ...ordinaryControls]
                .map((value, index, all) => sandboxEnabled && all[index - 1] === "--extension" ? canonicalizePath(value) : value));
            const baseExtensionArgs = workerArgs([...resolvedExtArgs, ...ordinaryControls]
                .map((value, index, all) => sandboxEnabled && all[index - 1] === "--extension" ? canonicalizePath(value) : value));
            if (resume?.recipe.extensionArgs) {
                const reference = model === resume.recipe.model ? resolution : await resolveChildClosure({
                    ...dependencyOptions, model: resume.recipe.model, virtual: false, resolution: resolveExtensions({
                        tools: sandboxEnabled ? allow.split(",").filter((name) => SDK_BUILTIN_TOOLS.includes(name)).join(",") : extensionAllowlist(),
                        model: resume.recipe.model, clean, allowNested: sandboxEnabled ? false : allowNested, config: extensionConfig,
                    })
                });
                const referenceArgs = [...extensionArgs(reference, (spec) => reference.paths[spec] ?? workerResolvePath(spec)).args, ...codemodeArgs,
                    ...modelPromptArgs, ...(!resume.recipe.baseExtensionArgs ? trustedExtArgs : []),
                    "--extension", childSteerExtensionPath(), "--extension", join(selfDir(), "child-ownership.ts")]
                    .map((value, index, all) => sandboxEnabled && all[index - 1] === "--extension" ? canonicalizePath(value) : value);
                const checkRecipe = managed?.shared ? { ...resume.recipe, baseExtensionArgs: (resume.recipe.baseExtensionArgs ?? resume.recipe.extensionArgs)?.map((value, index, args) => {
                        if (args[index - 1] !== "--extension" || !["child-steer.ts", "child-ownership.ts", "child-codemode.ts"].includes(basename(value))
                            || !dirname(value).endsWith(join(sep, "src", "runtime", "domain", "subagents")))
                            return value;
                        return join(selfDir(), basename(value));
                    }) } : resume.recipe;
                assertContinuationExtensions(resume.prior.id, checkRecipe, workerArgs(referenceArgs), (taskTools?.trusted ?? []).map(tool => ({ ...tool, loadPath: workerPath(tool.loadPath) })));
            }
            if (sandboxEnabled && resolution.mode === "inherit") {
                throw new Error("Task confinement requires explicit extensions; inheritExtensions is unsupported while sandboxing is enabled.");
            }
            if (missing.length) {
                throw new Error(`Subagent needs extension(s) that are not installed: ${missing.join(", ")}. ` +
                    `Install them, drop the tools that require them, or remove the mapping from config.json.`);
            }
            const excludes = new Set();
            if (requestedExcludeTools)
                for (const t of requestedExcludeTools.split(","))
                    if (t.trim())
                        excludes.add(t.trim());
            if (!allowNested && resolution.mode === "inherit") {
                for (const t of SUBAGENT_TOOLS)
                    excludes.add(t);
            }
            const sessionArgs = resume
                ? ["--session", resume.conversation.path, "--session-dir", childSessionDir]
                : ["--session-dir", childSessionDir, "--session-id", id];
            const commandExtArgs = bridgeEnabled || direct
                ? [...extArgs, "--extension", workerPath(childBridgeExtensionPath(selfDir()))]
                : extArgs;
            const args = [
                "-p", "--mode", "json",
                ...sessionArgs,
                ...commandExtArgs,
                ...(model ? ["--model", model] : []),
                ...(thinking ? ["--thinking", thinking] : []),
                ...skillLaunchArgs(skills),
                ...(allow && !sandboxEnabled ? ["--tools", allow] : []),
                ...(excludes.size ? ["--exclude-tools", [...excludes].join(",")] : []),
                ...(sandboxEnabled || supervisorScope ? ["--no-builtin-tools", "--no-approve"] : approve ? ["--approve"] : []),
                ...(supervisorScope ? ["--no-context-files", "--no-prompt-templates"] : []),
                workerPrompt,
            ];
            const selectedTools = allow.split(",").filter((name) => name && !excludes.has(name));
            const inheritedTrusted = resume ? new Set(resume.recipe.optionalTrustedTools ?? []) : undefined;
            const optionalTrustedTools = taskTools?.trusted.filter(({ name }) => selectedTools.includes(name)
                && (inheritedTrusted ? inheritedTrusted.has(name) : requestedTools === undefined)).map(({ name }) => name) ?? [];
            const dropped = toolSelection?.dropped ?? [];
            const sharedGitDir = sandboxEnabled && isolated?.mode !== "clone" ? linkedWorktreeGitDir(cwd) : undefined;
            const taskRuntime = sandboxEnabled && requestedSandboxDir ? prepareTaskRuntime({
                worktreeGitDir: isolated?.mode === "worktree" ? sharedGitDir : undefined,
                root: requestedSandboxDir, controlDir: join(runDir(id), "control"),
                tools: selectedTools,
                permissions: taskPermissions && { ...taskPermissions, ...commandSettings },
                applyPatch: taskTools?.applyPatch === true,
                extensionTools: taskTools?.trusted.map(({ loadPath: _loadPath, ...tool }) => ({ ...tool, root: workerPath(tool.root) })) ?? [],
                extensionPaths: [
                    ...extArgs.flatMap((arg, index) => arg === "--extension" && extArgs[index + 1] ? [extArgs[index + 1]] : []),
                    ...(bridgeEnabled ? [workerPath(childBridgeExtensionPath(selfDir()))] : []),
                ],
                operationBridgePath: workerPath(childBridgeExtensionPath(selfDir())),
                runtimeRoots: [baseDir()],
                capturedDenyWrite: internal?.resumeWait
                    ? resume?.prior.operations?.policy.sandbox?.denyWrite
                    : handoffAuthority?.sandbox?.denyWrite,
            }) : undefined;
            if (taskRuntime && sharedGitDir) {
                const policy = taskRuntime.policy;
                const notice = worktreePolicyNotice(sharedGitDir, compileWritePolicy({
                    writableRoot: policy.root, home: policy.home, permissions: policy.permissions,
                    denyWrite: policy.denyWrite, runtimeCompatibility: true, runtimeWrite: [policy.scratch],
                }));
                if (notice) {
                    workspaceNote = isolated?.mode === "worktree" ? `${workspaceNote} ${notice}`
                        : `Git workspace: existing linked worktree at ${cwd}. ${notice} Use git_clone_workspace:true for a new worker that needs to commit, or return the changes for the parent to commit.`;
                    args[args.length - 1] = workspaceNote + "\n\n" + p.prompt;
                    writeFileSync(promptPathFor(id), args[args.length - 1]);
                }
            }
            launchScratch = taskRuntime?.policy.scratch;
            if (sandboxEnabled && !taskRuntime)
                throw new Error("Task sandbox has no workspace; refusing an unconfined child.");
            if (taskRuntime)
                recordTaskRuntimeProvenance(id);
            const snapshot = taskRuntime ? takeRecoverySnapshot(taskRuntime.policy.permissions) : undefined;
            if (snapshot?.started) {
                void snapshot.done.then((outcome) => {
                    if (outcome.ok)
                        return;
                    try {
                        ctx.ui?.notify?.(`Subagent ${id}: recovery snapshot failed (run continues): ${outcome.detail}`, "warning");
                    }
                    catch { }
                });
            }
            const currentCommand = taskRuntime ? { file: taskRuntime.file, fileArgs: [...taskRuntime.fileArgs, ...args] }
                : managed ? managed.workerCommand(args)
                    : childRuntimeCommand(selfDir(), args, PiCodingAgent.getPackageDir, generationFd !== undefined);
            const cmd = continuationRuntime?.command(currentCommand) ?? currentCommand;
            const sandboxDir = taskRuntime ? requestedSandboxDir : undefined;
            const maxConcurrent = activeConcurrencyCap();
            if (countRunning() >= maxConcurrent) {
                throw new Error(`Max concurrent subagents (${maxConcurrent}) reached. Stop or let some finish first.`);
            }
            if (resume)
                revalidateContinuationUnderLease(resume, callbackOrigin, managed?.authorizeConversation);
            if (supervisorScope) {
                if (cwd !== supervisorScope.workspace || !launchCatalog || !managed)
                    throw new Error("supervisor-launch-scope-refused");
                const { openSupervisorEvidence } = await import("./supervisor-evidence.domain.mjs");
                evidence = await openSupervisorEvidence(supervisorScope, p.catalog?.toolAllowlist, {
                    projectRead: !sandboxEnabled || taskPermissions?.projectFiles !== "off",
                    network: !sandboxEnabled || (taskPermissions ?? DEFAULT_TASK_PERMISSIONS).network,
                }, managed.assertCurrent);
                selectedTools.push(...evidence.plan.tools);
            }
            const preflightPath = join(runDir(id), "child-preflight.json");
            writeFileSync(preflightPath, JSON.stringify({ ...fullResolution, model, tools: selectedTools,
                optionalTrustedTools,
                ...(evidence && { supervisorEvidence: evidence.plan, supervisorBudget: managed?.supervisorBudget }),
                configSnapshot: configSnapshot([dirname(configPath()), join(cwd, ".pi")]),
            }), evidence ? { mode: 0o600 } : undefined);
            let workerBridge;
            if (assignment)
                registerAssignmentAttempt(assignment, id);
            if (bridgeEnabled) {
                const workerPolicy = captureWorkerPolicy({
                    sandbox: sandboxEnabled,
                    mandatoryPermissions: permissionPlan.enforced,
                    tools: selectedTools,
                    clean,
                    workspace: cwd,
                    authorityReference: "",
                    deadlineAt: resolveRunTiming({ params: launchTimingParams(p), settings: timingSettingsFor(cfg), env: process.env, startedAt: Date.now() }).deadlineAt ?? null,
                    taskPolicy: taskRuntime?.policy ?? null,
                });
                const authorityReference = `worker-policy:${createHash("sha256")
                    .update(JSON.stringify(workerPolicy))
                    .digest("hex")
                    .slice(0, 16)}`;
                const owner = internal?.parkOwner ?? ownerBindingFromContext(ctx);
                try {
                    const handle = await workerOperations.register({
                        assignment,
                        runId: id,
                        conversationId: sessionId,
                        workspace: cwd,
                        authorityReference,
                        branchId: owner.branchId,
                        goalId: owner.goalId,
                        policy: { ...workerPolicy, authorityReference },
                        capabilities: bridgePlan.capabilities,
                        tools: bridgePlan.tools,
                        schemas: bridgePlan.tools.map((name) => productionBridgeSchemas.schemas.get(name)).filter(Boolean),
                        attemptId: id,
                        ...(lease?.token ? { writerLeaseId: lease.token } : {}),
                        owner,
                    });
                    workerBridge = {
                        env: { ...handle.env, ...childWriterLeaseEnv(lease?.token) },
                        policy: workerPolicy,
                        authorityReference,
                    };
                }
                catch (error) {
                    const reason = error instanceof Error ? error.message : String(error);
                    if (internal?.resumeWait) {
                        throw new PreSpawnResumeError(`Cannot resume this conversation without its operation bridge: ${reason}`);
                    }
                    throw new Error(`Cannot supervise this worker's background operations: ${reason}`);
                }
            }
            if (internal?.resumeWait && !resume?.prior.assignment)
                throw new PreSpawnResumeError("This legacy park has no verified assignment outcome recipient; refusing continuation on an unsupported binding.");
            if (!assignment && bridgeEnabled)
                throw new Error("Durable assignment outcomes require a recorded parent session and transcript capability.");
            const workspaceAuthority = {
                mandatoryPermissions: permissionPlan.enforced,
                sandbox: taskRuntime ? {
                    root: taskRuntime.policy.root,
                    permissions: taskRuntime.policy.permissions,
                    denyWrite: [...taskRuntime.policy.denyWrite],
                } : null,
            };
            if (internal?.resumeWait) {
                assertAssignmentPermissionScope(resume?.prior.operations?.policy, workspaceAuthority, Boolean(managed));
            }
            const recipe = buildLaunchRecipe({
                ...(!legacyToolLoading ? { toolLoadingVersion: 1 } : {}),
                ...(isolated ? { workspace: isolated, workspaceAuthority } : {}),
                attemptId: id, sessionId, sessionDir: childSessionDir, cwd, model, effort: thinking,
                tools: supervisorScope ? selectedTools.join(",") : callerLaunchTools(allow), excludeTools: requestedExcludes.size ? [...requestedExcludes].join(",") : undefined,
                ...(optionalTrustedTools.length ? { optionalTrustedTools } : {}),
                skills: skills.mode === "inherit" ? undefined : [...skills.paths], clean, allowNested, approve,
                sandbox: sandboxEnabled, sandboxDir: requestedSandboxDir, gitCloneWorkspace, callback: callbackEnabled, name: launchName,
                agent: resume ? resume.recipe.agent : p.agent, role: resume ? resume.recipe.role : p.role,
                alias: resume ? resume.recipe.alias : p.alias, catalog: launchCatalog, extensionArgs: extArgs, baseExtensionArgs,
                runtimeRoot: continuationRuntime?.root ?? managedRuntimeRoot(selfDir()),
                trustedExtensions: resume?.recipe.trustedExtensions ?? taskTools?.trusted.map(({ name, package: owner, loadPath }) => ({ name, package: owner, loadPath })),
            });
            const startedAt = Date.now();
            const timing = resolveRunTiming({ params: launchTimingParams(p), settings: timingSettingsFor(cfg), env: process.env, startedAt });
            if (internal?.resumeWait && resume) {
                timing.lifetimeAt = resume.prior.timing?.lifetimeAt ?? taskDeadline(resume.prior.startedAt);
                timing.ceilingAt = Math.min(timing.lifetimeAt, resume.prior.timing?.ceilingAt ?? Infinity, timing.ceilingAt);
            }
            const meta = {
                ...(supervision && { purpose: "supervision" }),
                assignment,
                outcomeSupport: { version: 1, available: Boolean(assignment), ...(!assignment ? { reason: direct
                            ? "Direct execution delivers completion only to its live foreground parent."
                            : supervision ? "Runtime supervision owns this result."
                                : "Legacy host has no verified parent session/transcript; durable assignment delivery is unavailable." } : {}) },
                id, name: launchName, status: "running",
                pid: 0, spawnPid: managed?.owner.pid ?? process.pid, spawnPidStartTime: managed?.owner.start ?? parentStartToken(), model,
                effort: thinking, cwd,
                ...(skills.mode === "inherit" ? {} : { skills: [...skills.paths] }),
                skillsSource: skills.source,
                promptPreview: p.prompt.slice(0, 200),
                startedAt, logPath: logPathFor(id), sessionId,
                rootRunId,
                ...(resume ? { resumedFrom: resume.prior.id } : {}),
                recipe,
                ...(managed ? { management: managed.identity } : {}),
                callbackOrigin,
                ...(supervisorScope && { supervision: { workspace: supervisorScope.workspace, sessionId: supervisorScope.sessionId, branchId: supervisorScope.branchId } }),
                sandbox: sandboxDir, taskRuntime: Boolean(taskRuntime), taskScratch: taskRuntime?.policy.scratch, callback: callbackEnabled,
                ...batchInfo,
                ...(launchCatalog ? { catalog: launchCatalog } : {}),
                ...(workerBridge ? {
                    operations: {
                        version: 1,
                        bridgeRunId: id,
                        conversationId: sessionId,
                        workspace: cwd,
                        authorityReference: workerBridge.authorityReference,
                        ...(internal?.parkOwner
                            ? { branchId: internal.parkOwner.branchId, goalId: internal.parkOwner.goalId }
                            : {
                                branchId: ownerBindingFromContext(ctx).branchId,
                                goalId: ownerBindingFromContext(ctx).goalId,
                            }),
                        ...(internal?.launchToken ? { resumeLaunchToken: internal.launchToken } : {}),
                        policy: {
                            version: 1,
                            mandatoryPermissions: workerBridge.policy.mandatoryPermissions,
                            sandbox: workerBridge.policy.sandbox,
                            tools: workerBridge.policy.tools,
                            clean: workerBridge.policy.clean,
                            deadlineAt: workerBridge.policy.deadlineAt,
                        },
                        tools: bridgePlan.tools,
                    },
                } : {}),
                timing,
            };
            const dispatchGuard = await internal?.beforeSpawn?.({ runId: id, permissionPlan });
            if (internal?.resumeWait && Date.now() >= timing.ceilingAt) {
                throw new PreSpawnResumeError("The parked task reached its execution time limit before dispatch.");
            }
            if (isolated)
                markWorkspaceWriter(isolated, id);
            const managedEnv = managed?.beforeSpawn({ id, sessionId, lease: lease.token, leasePath: lease.path,
                preflightPath, policyPath: taskRuntime?.policyPath, permissions: permissionPlan, recipe, recoveryMeta: meta });
            if (direct && JSON.stringify(resolveSubagentPermissions(pi, p.sandbox)) !== JSON.stringify(permissionPlan)) {
                throw new Error("Subagent permissions changed during launch. Retry under the current profile.");
            }
            direct?.authorizeSpawn();
            const windowsShared = process.platform === "win32" && managed?.shared === true;
            spawned = releaseChild(dispatchGuard, () => spawnDetached({ foregroundOwned: Boolean(direct), windowsShared, generationFd, file: cmd.file, fileArgs: cmd.fileArgs, cwd, logPath: logPathFor(id),
                env: {
                    [STEER_FILE_ENV]: steerPathFor(id),
                    [PREFLIGHT_ENV]: preflightPath,
                    ...(direct ? { ...Object.fromEntries(OPERATION_BRIDGE_ENV_KEYS.map(key => [key, ""])), [OPERATIONS_ENABLED_ENV]: "direct" } : {}),
                    ...(workerBridge?.env ?? {}),
                    ...(managedEnv ?? {}),
                } }));
            managed?.spawned(id, spawned.pid);
            internal?.onSpawned?.();
            const identity = captureProcessIdentity(spawned.pid, spawnIdentityProbe);
            Object.assign(meta, { pid: spawned.pid, ...identity });
            directlySupervisedRunIds.add(id);
            sessionTornDown = false;
            const exitCompletion = completeOwnedExit(spawned.exit, code => finalizeRun(pi, ctx, id, code), () => { evidence?.close(); lease?.release(); }, async () => {
                if (workerBridge)
                    workerOperations.release(id, "attempt-exited");
                if (internal?.resumeWait && resume)
                    await settleResumedAttemptExit({
                        attemptId: id,
                        priorPark: { runId: resume.prior.id, ...internal.resumeWait },
                        service: workerOperations.service,
                        status: readMeta(id)?.status ?? "exited",
                        writerLeaseReleased: true,
                        notify: (message) => {
                            try {
                                uiCtx?.ui?.notify?.(message, "warning");
                            }
                            catch { }
                        },
                    });
                if (!direct)
                    await settleParkedExit(id);
            });
            direct?.track(id, spawned, exitCompletion, runId => {
                const current = readMeta(runId);
                if (current?.status === "running")
                    enforceTiming(pi, current, Date.now());
            }, HEALTH_TICK_MS);
            managed?.observeExit?.(id, exitCompletion);
            writeMeta(meta);
            managed?.published?.(meta);
            committed = true;
            clearLaunchAttempt(id);
            uiCtx = ctx;
            ensureTicker();
            ensureHealthTicker();
            updateNavigatorFooter(ctx);
            const toolSummary = taskTools ? describeTaskTools(taskTools) : undefined;
            const runtime = resolution.mode === "inherit"
                ? `Runtime: ALL installed extensions (inheritExtensions) — mid-turn drain risk\n`
                : toolSummary
                    ? `Runtime: isolated · ${toolSummary}${resolution.specs.length ? ` · extensions ${resolution.specs.join(", ")}` : ""}\n`
                    : resolution.specs.length
                        ? `Runtime: isolated · extensions ${resolution.specs.join(", ")}\n`
                        : `Runtime: isolated · built-in tools only\n`;
            const warn = (direct ? "Direct execution: the worker stops when this foreground closes.\n" : "") + (workspaceNote ? workspaceNote + "\n" : "") + (dropped.length ? `Task sandbox: ${dropped.map((tool) => `${tool.name} disabled (${withheldBridgeReasons.get(tool.name) ?? tool.reason})`).join("; ")}.\n` : "") +
                (!sandboxEnabled && resolution.unmapped.length
                    ? `NOTE: no extension mapped for ${resolution.unmapped.join(", ")} — ` +
                        `${resolution.unmapped.length > 1 ? "these tools" : "this tool"} will NOT exist in the child. ` +
                        `Add a toolExtensions entry in config.json.\n`
                    : "");
            const modelNote = catalogDefaultNote(resume ? undefined : p.catalog, model, thinking);
            const inventoryNote = taskRuntime?.policy.permissions?.processAccess === "read" &&
                !taskRuntime.policy.tools.includes("process_list") ? " process_list is not in this launch's tool loadout." : "";
            return { id, meta, spawned, runtime: `${runtime}${processPolicy}${inventoryNote}\n${describeSkillExposure(skills)}\n${meta.timing ? `${formatTimingLimits(meta.timing, startedAt)}\n` : ""}`, warn, sandboxDir, modelNote };
        }
        catch (error) {
            if (!committed) {
                evidence?.close();
                const { abortUncommittedLaunch } = await import("./launch-abort.domain.mjs");
                await abortUncommittedLaunch(id, {
                    child: spawned, lease,
                    artifacts: { sessionDir: childSessionDir, workspaceDir: isolated ? undefined : ownedCloneWorkspace, scratch: launchScratch },
                });
                if (createdWorkspace && isolated)
                    discardWorkspace(isolated);
            }
            throw error;
        }
    }
    async function settleParkedExit(id) {
        try {
            const result = await finalizeWorkerParkAfterExit({
                runId: id,
                service: workerOperations.service,
                writerLeaseReleased: true,
            });
            if (result.outcome === "held" && result.reason) {
                try {
                    uiCtx?.ui?.notify?.(`Subagent ${id} park held: ${result.reason}`, "warning");
                }
                catch { }
            }
            else if (result.outcome === "parked" && result.wait?.phase === "ready" && resumeOrchestration) {
                const park = parkedWaitForRun(id);
                if (park)
                    void resumeOrchestration.resume(park);
            }
        }
        catch {
        }
        finally {
            syncHealthTicker();
        }
    }
    async function launchParkedResume(input) {
        const ctx = managed?.continuationContext?.() ?? uiCtx;
        if (!ctx || sessionTornDown) {
            throw new PreSpawnResumeError("No active foreground session can resume the parked assignment.");
        }
        const prior = readMeta(input.park.runId);
        if (!prior)
            throw new PreSpawnResumeError(`Cannot resume ${input.park.runId}: its run record is gone.`);
        const now = Date.now();
        if (now >= taskDeadline(prior.startedAt, prior.timing?.ceilingAt) || (prior.timing?.deadlineAt !== undefined && now >= prior.timing.deadlineAt)) {
            throw new PreSpawnResumeError(`Cannot resume ${input.park.runId}: its assignment deadline passed while it was parked. The wait is held for the owner.`);
        }
        let plan;
        try {
            plan = planContinuation({
                id: prior.id,
                prior,
                origin: { cwd: input.park.record.ownerWorkspace ?? prior.callbackOrigin?.cwd ?? prior.cwd, sessionId: input.park.record.ownerSessionId ?? prior.callbackOrigin?.sessionId },
                others: listMetas({ includeArchived: false }),
            });
        }
        catch (error) {
            throw new PreSpawnResumeError(error instanceof Error ? error.message : String(error));
        }
        const owner = {
            sessionId: input.park.record.ownerSessionId ?? prior.callbackOrigin?.sessionId ?? "",
            workspace: input.park.record.ownerWorkspace ?? prior.callbackOrigin?.cwd ?? prior.cwd,
            branchId: input.park.record.ownerBranchId ?? null,
            goalId: input.park.record.ownerGoalId ?? null,
        };
        const target = plan;
        let spawned = false;
        try {
            await spawnSubagentRun(ctx, {
                prompt: resumePrompt(input.park),
                session_id: plan.conversation.sessionId,
                callback: prior.callback ?? true,
                ...continuationTiming(prior),
            }, undefined, plan, {
                assignedRunId: input.assignedRunId,
                launchToken: input.launchToken,
                resumeWait: { waitId: input.park.waitId, generation: input.park.generation },
                parkOwner: owner,
                beforeSpawn: ({ permissionPlan }) => assertFinalResumeDispatch({
                    pi,
                    rpc: workerOperations.rpc,
                    service: () => workerOperations.service,
                    context: () => managed?.continuationContext?.() ?? uiCtx,
                    park: input.park,
                    claim: input.claim,
                    owner,
                    admissionRevision: input.admissionRevision,
                    permissionsUnchanged: () => samePermissionPlan(permissionPlan, resolveSubagentPermissions(pi, undefined, { runId: target.prior.id, sandbox: target.recipe.sandbox })),
                    capacityAvailable: () => resumeCapacity().recheck(),
                }),
                onSpawned: () => { spawned = true; },
            });
        }
        catch (error) {
            if (spawned)
                throw error;
            throw error instanceof PreSpawnResumeError
                ? error
                : new PreSpawnResumeError(error instanceof Error ? error.message : String(error));
        }
    }
    function samePermissionPlan(left, right) {
        const canonical = (value) => {
            const sort = (input) => {
                if (Array.isArray(input))
                    return input.map(sort);
                if (input && typeof input === "object") {
                    return Object.fromEntries(Object.keys(input).sort()
                        .map((key) => [key, sort(input[key])]));
                }
                return input;
            };
            return JSON.stringify(sort(value));
        };
        const { activationSource: _leftSource, ...leftAuthority } = left;
        const { activationSource: _rightSource, ...rightAuthority } = right;
        return canonical(leftAuthority) === canonical(rightAuthority);
    }
    function continuationTiming(prior) {
        const timing = prior.timing;
        if (!timing)
            return {};
        return continuationTimingParams(timing, Date.now());
    }
    function resumeCapacity() {
        const gate = capacityGate;
        return {
            tryReserve: () => gate().tryReserve(1, activeConcurrencyCap()),
            recheck: () => countRunning() + gate().pending <= activeConcurrencyCap(),
            commit: () => gate().commit(1),
            release: () => gate().release(1),
        };
    }
    function ensureResumeOrchestration() {
        resumeOrchestration ??= createResumeOrchestration({
            pi,
            leaseOwnerId: managed ? `managed-subagents:${managed.identity.instance}` : undefined,
            service: () => workerOperations.service,
            rpc: workerOperations.rpc,
            context: () => managed?.continuationContext?.() ?? uiCtx,
            ...(managed?.dispatchContinuation ? { dispatch: managed.dispatchContinuation } : {}),
            capacity: resumeCapacity(),
            launch: launchParkedResume,
            stopAttempt: stopPublishedAttempt,
            notifyWhen: (meta) => Boolean(activeCallbackOrigin && belongsToOrigin(meta, activeCallbackOrigin)),
            notify: notifyOwnedWait,
        });
        return resumeOrchestration;
    }
    async function startWorkerOperations() {
        const ready = await workerOperations.start();
        if (!ready)
            return;
        const service = workerOperations.service;
        if (!service)
            return;
        const orchestration = ensureResumeOrchestration();
        try {
            service.registerContinuationAdapter(orchestration.adapter);
        }
        catch { }
        try {
            const reconciliation = reconcileWorkerWaits();
            if (managed) {
                void reconciliation.catch(() => undefined);
                return;
            }
            await reconciliation;
            const historical = historicalWaits(activeCallbackOrigin);
            if (historical.length && activeCallbackOrigin && !attentionDismissed(activeCallbackOrigin.cwd, attentionRevision(historical))) {
                uiCtx?.ui?.notify?.(`${historical.length} historical subagent waits remain. Inspect or cancel with /subagents history; dismiss this notice with /subagents history dismiss.`, "warning");
            }
        }
        catch { }
    }
    async function reconcileWorkerWaits() {
        const service = workerOperations.service;
        if (!service)
            return;
        const orchestration = ensureResumeOrchestration();
        await reconcileParkedWaits(service, {
            resume: (park) => orchestration.resume(park),
            notifyWhen: (meta) => Boolean(activeCallbackOrigin && belongsToOrigin(meta, activeCallbackOrigin)),
            notify: notifyOwnedWait,
        });
    }
    const acceptanceSpawnTool = {
        name: "subagent_spawn",
        label: "Spawn Subagent",
        description: "Launch a task in a background pi subagent (a detached `pi -p` process) and return " +
            "IMMEDIATELY with a run id. The foreground session stays free. Completion is reported " +
            "later on the user's next turn — never wait or poll for it.",
        promptSnippet: "Delegate a task to a background subagent that runs without blocking you",
        promptGuidelines: [
            "When delegation is permitted by the active mode, use subagent_spawn for assigned work that can run independently. It returns at once with a run id; report the id and continue.",
            "After subagent_spawn, do NOT call subagent_output or subagent_result in a loop to wait for the result, and do NOT sleep. The run completes on its own and reports back on the next turn.",
            "When piBetterHarness.subagents.launchMode is 'serial', subagent_spawn waits for the child run to finish and returns its final result inline (no follow-up callback).",
            "Call subagent_result after a completion or attention callback, or when the user explicitly asks for the result. Use subagent_output only when the user explicitly asks how a run is progressing; never use either tool to poll.",
            ...SUBAGENT_ORCHESTRATION_GUIDELINES,
            "The tools param is both the tool allowlist AND what determines which extensions load in the child (e.g. tools='read,bash,web_fetch' loads only the web-tools package). Ask for the tools the task needs and nothing more; clean:true gives a built-ins-only child. When the task already names its SKILL.md by path, pass skills with those absolute paths (or [] for none) so the child does not advertise the whole skills catalog. Without an agent or role, pick a model with the model param (e.g. 'xai/grok-4.5@high'); providerless model patterns are resolved by Pi, while provider/model is deterministic and loads mapped provider extensions.",
            ...CATALOG_GUIDELINES,
            "Subagent sandboxing defaults to off. Human settings in /harness-settings sandbox control file, credential-file, command, and network permissions; sandbox:false cannot override an enabled human profile. Set sandbox:true to request kernel confinement, including without published settings. Set callback:false to finish quietly — then read the result on demand via subagent_result.",
            "Every launch automatically joins one shared harness-owned watcher, including batch launches; it stops when the last active run ends. Do not start a separate heartbeat or background watcher for subagents. A tool call still open for tool_wait_minutes (default 5) or no progress for stuck_minutes (default 10) sends one factual alert; these alerts never stop, cancel, or restart the run. Hard timeouts default to 60 minutes; max_minutes overrides that default up to 24 hours (0 selects the maximum). Soft deadlines remain opt-in for work with a real wall-clock bound: deadline_minutes steers the child to wrap up and later stops it after grace_minutes, while max_minutes stops it without grace. Do not set elapsed-time limits merely because a task may take a while; use them only when the work needs a real wall-clock bound.",
            "Git writers receive separate checkouts by default. /subagents settings selects Clone or Worktree. isolation:false selects the live checkout. A sandboxed Worktree can return its files or explicitly continue in a verified Clone with recover_in_clone:true.",
            "Saved conversations persist automatically. To continue a completed or stopped worker in its own history, call subagent_spawn with session_id (the native session id reported for the saved conversation) and the new feedback as prompt. Omit session_id for a brand-new conversation.",
            "On a continuation, pass prompt, session_id, and only optional model, thinking, callback, or timing overrides. Launch-only options (name, agent, role, alias, tools, exclude_tools, skills, clean, sandbox, sandbox_dir, cwd, git_clone_workspace, approve, allow_nested) keep the saved recipe; repeat them only with the same value, otherwise the launch is refused.",
            "Do not restate the original task or role when continuing: they already live in the saved conversation. A running or orphaned latest attempt blocks continuation until it stops, and missing saved history is refused rather than recreated.",
        ],
        parameters: Type.Object({
            prompt: Type.String({ description: "The task for the subagent. This is the only context it gets — be self-contained. On a continuation this is the next user turn; the original task and role stay in saved history." }),
            workflow: Type.Optional(Type.Object({
                runId: Type.String(), step: Type.String(),
            }, { description: "Bind this launch to a ready dynamic workflow item. Supply its selected role or agent and inherit catalog skills." })),
            session_name: Type.Optional(Type.String({ description: "Exact name of one saved conversation in the current folder and descendants. Alternative to session_id. Duplicate names report matching session ids instead of choosing a conversation." })),
            session_id: Type.Optional(Type.String({ description: "Native session id of a saved conversation to continue (reported for every launch and attempt). Omit to start a new conversation. A continuation gets a new run id but keeps this session id, history, workspace, and frozen launch recipe." })),
            name: Type.Optional(Type.String({ description: "Short label for the run (e.g. 'reviewer'). Ignored when agent or role is set, except as the direct-role alias when alias is omitted." })),
            agent: Type.Optional(Type.String({ description: "Named agent id (agent.<slug>). Mutually exclusive with role. The navigator shows the defined agent name." })),
            role: catalogRoleSchema("direct role launch"),
            alias: Type.Optional(Type.String({ description: "Per-run display alias for a direct role launch, such as checkout. Not a reusable agent. Colliding aliases gain a numeric suffix." })),
            model: Type.Optional(Type.String({ description: "Pi model pattern, preferably provider/id, optionally suffixed with @effort (for example openai/gpt-5.5@high). Providerless patterns are resolved by Pi. Omit to use the agent or role default; without one, inherit the foreground model. Put authoritative model choices here; do not rely on prompt text." })),
            thinking: Type.Optional(Type.String({ description: "Reasoning effort for the child: off, minimal, low, medium, high, xhigh, or max. Omit to use the agent or role default; without one, the Pi/model default." })),
            tools: Type.Optional(Type.String({ description: "Tool allowlist: comma-separated names the child may use (e.g. 'read,bash,web_fetch'). This ALSO selects which extensions load — only packages backing a requested tool are loaded. Defaults to the configured safe set." })),
            exclude_tools: Type.Optional(Type.String({ description: "Comma-separated tool denylist, applied on top of the allowlist." })),
            skills: Type.Optional(Type.Array(Type.String(), { description: "Skill exposure for the child. Omit to inherit the catalog role/agent choice, then config defaultSkills, then user-catalog discovery. [] loads no skills (--no-skills). Absolute paths load exactly those skills (--no-skills --skill <path>), which is how a task that names one SKILL.md by path avoids advertising the whole catalog. Relative paths resolve against the child workspace." })),
            clean: Type.Optional(Type.Boolean({ description: "Run a hermetic child with NO extensions at all (only built-ins: read, bash, edit, write). Default false — the extensions backing the requested tools load, so web_fetch and model auth (e.g. xai) work." })),
            sandbox: Type.Optional(Type.Boolean({ description: "Use the human Subagents profile from /harness-settings sandbox. Defaults to off without published settings. True requests kernel confinement; false cannot bypass an enabled human profile." })),
            sandbox_dir: Type.Optional(Type.String({ description: "Confine writes to (and run the child in) this directory instead of the working dir. Created if missing." })),
            callback: Type.Optional(Type.Boolean({ description: "Default TRUE: on completion, trigger a turn that calls subagent_result and presents the result. Set false to finish quietly — the result is then read on demand via subagent_result." })),
            cwd: Type.Optional(Type.String({ description: "Working directory (default: current)." })),
            isolation: Type.Optional(Type.Boolean({ description: "Use false to work in the live checkout. By default each Git writer gets its own workspace." })),
            recover_in_clone: Type.Optional(Type.Boolean({ description: "Continue a stopped or completed linked-worktree conversation in a verified clone with the same history and permissions." })),
            git_clone_workspace: Type.Optional(Type.Boolean({ description: "Prepare a disposable Git clone workspace for sandboxed Git-mutating subagents. The clone has a real .git/ directory inside the sandbox writable root and is self-contained after setup." })),
            approve: Type.Optional(Type.Boolean({ description: "Trust project-local files in the child (default: false; headless runs cannot prompt for trust)." })),
            allow_nested: Type.Optional(Type.Boolean({ description: "Allow the child to spawn its own subagents (default: false). Loads this extension in the child and allowlists its tools." })),
            ...timingSchemaFields(),
        }),
        async execute(_toolCallId, params, signal, _onUpdate, ctx) {
            const p = { ...params };
            p.session_id = requestedSessionId(p, ctx.cwd);
            if (p.prompt.trim() === "")
                throw new Error("prompt is empty.");
            if (p.session_id !== undefined && (typeof p.session_id !== "string" || p.session_id.trim() === "")) {
                throw new Error("session_id must be a non-empty native session id.");
            }
            assertNoRetiredLaunchOptions(p);
            const blankSelector = blankCatalogSelector(p);
            if (blankSelector)
                throw new Error(blankSelector);
            const serial = activeLaunchMode() === "serial";
            const maxConcurrent = activeConcurrencyCap();
            const gate = capacityGate();
            if (!gate.tryReserve(1, maxConcurrent)) {
                throw new Error(`Max concurrent subagents (${maxConcurrent}) reached. Stop or let some finish first.`);
            }
            let reserved = 1;
            try {
                if (p.session_id !== undefined) {
                    const plan = continuationPlanFor(p.session_id, verifiedOriginFromContext(ctx) ?? activeCallbackOrigin, managed?.authorizeConversation);
                    assertContinuationLaunchOptions(p, plan.recipe, "");
                    const continuation = {
                        prompt: p.prompt,
                        model: p.model,
                        thinking: p.thinking,
                        callback: serial ? false : p.callback,
                        isolation: p.isolation,
                        recover_in_clone: p.recover_in_clone,
                        deadline_minutes: p.deadline_minutes,
                        grace_minutes: p.grace_minutes,
                        max_minutes: p.max_minutes,
                        tool_wait_minutes: p.tool_wait_minutes,
                        stuck_minutes: p.stuck_minutes,
                    };
                    const { id, spawned, runtime, warn, sandboxDir, modelNote } = await spawnSubagentRun(ctx, continuation, undefined, plan);
                    gate.commit(1);
                    reserved = 0;
                    if (serial) {
                        const waited = await waitSerialRun(id, signal);
                        return {
                            content: [{ type: "text", text: `Subagent completed (serial): ${plan.recipe.name ? `${plan.recipe.name} ` : ""}id=${id} from ${plan.prior.id}.\n` +
                                        `Conversation: session ${plan.conversation.sessionId} — pass session_id=${plan.conversation.sessionId} for the next follow-up.\n` +
                                        (modelNote ? `${modelNote[0].toUpperCase()}${modelNote.slice(1)}.\n` : "") +
                                        (sandboxDir ? `Sandboxed: project root ${sandboxDir}; current launch permissions apply.\n` : "") +
                                        `${waited.text}\nLog: ${logPathFor(id)}`,
                                }],
                            details: {
                                status: waited.status,
                                completed: true,
                                launched: true,
                                launchMode: "serial",
                                priorId: plan.prior.id,
                                runId: id,
                                sessionId: plan.conversation.sessionId,
                                rootRunId: plan.rootRunId,
                            },
                        };
                    }
                    return {
                        content: [{ type: "text", text: `Subagent continued: ${plan.recipe.name ? `${plan.recipe.name} ` : ""}id=${id} (pid ${spawned.pid}) from ${plan.prior.id}${plan.prior.status === "killed" ? " (interrupted attempt)" : ""}.\n` +
                                    `Conversation: session ${plan.conversation.sessionId} — pass session_id=${plan.conversation.sessionId} for the next follow-up.\n` +
                                    (modelNote ? `${modelNote[0].toUpperCase()}${modelNote.slice(1)}.\n` : "") +
                                    (continuation.callback === false
                                        ? `Running in the background; the foreground is free. It will finish quietly — read the result with subagent_result id=${id}.\n`
                                        : `Running in the background; the foreground is free. Its result will be posted back here when it finishes.\n`) +
                                    (sandboxDir ? `Sandboxed: project root ${sandboxDir}; current launch permissions apply.\n` : "") +
                                    runtime + warn +
                                    `Log: ${logPathFor(id)}`,
                            }],
                        details: {
                            status: "continued",
                            launched: true,
                            priorId: plan.prior.id,
                            runId: id,
                            sessionId: plan.conversation.sessionId,
                            rootRunId: plan.rootRunId,
                        },
                    };
                }
                const catalog = await admitCatalog(ctx, [p]);
                if (catalog.status === "clarification-needed") {
                    gate.release(1);
                    reserved = 0;
                    return catalogResult(catalog);
                }
                if (catalog.jobs.length > 1) {
                    if (serial) {
                        const completed = [];
                        for (let i = 0; i < catalog.jobs.length; i++) {
                            if (i > 0) {
                                if (signal?.aborted)
                                    break;
                                if (!gate.tryReserve(1, activeConcurrencyCap())) {
                                    throw new Error(`Max concurrent subagents (${activeConcurrencyCap()}) reached before split job ${i + 1}.`);
                                }
                                reserved = 1;
                            }
                            const job = { ...catalog.jobs[i], callback: false };
                            const { id, modelNote } = await spawnSubagentRun(ctx, job);
                            gate.commit(1);
                            reserved = 0;
                            const result = await waitSerialRun(id, signal);
                            completed.push({ name: job.name, id, modelNote, result });
                            if (result.status === "cancelled")
                                break;
                        }
                        return {
                            content: [{ type: "text", text: completed.map((item) => `Subagent completed (serial): ${item.name ? `${item.name} ` : ""}id=${item.id} (session ${item.id}).${item.modelNote ? ` ${item.modelNote}.` : ""}\n${item.result.text}\nLog: ${logPathFor(item.id)}`).join("\n\n") }],
                            details: {
                                status: "completed",
                                completed: true,
                                launched: true,
                                launchMode: "serial",
                                runIds: completed.map((item) => item.id),
                            },
                        };
                    }
                    const extra = catalog.jobs.length - 1;
                    if (extra > 0 && !gate.tryReserve(extra, activeConcurrencyCap())) {
                        gate.release(1);
                        reserved = 0;
                        throw new Error(`Choosing split needs ${catalog.jobs.length} subagent slots, but only one was free. Nothing was launched.`);
                    }
                    reserved += extra;
                    const launched = [];
                    for (const job of catalog.jobs) {
                        const { id, modelNote } = await spawnSubagentRun(ctx, job);
                        gate.commit(1);
                        reserved -= 1;
                        launched.push({ name: job.name, id, modelNote });
                    }
                    return {
                        content: [{ type: "text", text: launched.map((item) => `Subagent launched: ${item.name ? `${item.name} ` : ""}id=${item.id} (session ${item.id}).${item.modelNote ? ` ${item.modelNote}.` : ""}`).join("\n") }],
                        details: { status: "launched", launched: true, runIds: launched.map((item) => item.id) },
                    };
                }
                Object.assign(p, catalog.jobs[0]);
                if (serial)
                    p.callback = false;
                const { id, meta, spawned, runtime, warn, sandboxDir, modelNote } = await spawnSubagentRun(ctx, p);
                gate.commit(1);
                reserved = 0;
                if (serial) {
                    const waited = await waitSerialRun(id, signal);
                    return {
                        content: [{ type: "text", text: `Subagent completed (serial): ${p.name ? `${p.name} ` : ""}id=${id}.\n` +
                                    `Session: ${meta.sessionId} — pass it as session_id to continue this conversation.\n` +
                                    (modelNote ? `${modelNote[0].toUpperCase()}${modelNote.slice(1)}.\n` : "") +
                                    (sandboxDir ? `Sandboxed: project root ${sandboxDir}; launch permissions apply.\n` : "") +
                                    `${waited.text}\nLog: ${logPathFor(id)}`,
                            }],
                        details: {
                            status: waited.status,
                            completed: true,
                            launched: true,
                            launchMode: "serial",
                            runId: id,
                            sessionId: meta.sessionId,
                        },
                    };
                }
                return {
                    content: [{ type: "text", text: `Subagent launched: ${p.name ? `${p.name} ` : ""}id=${id} (pid ${spawned.pid}).\n` +
                                `Session: ${meta.sessionId} — pass it as session_id to continue this conversation.\n` +
                                (modelNote ? `${modelNote[0].toUpperCase()}${modelNote.slice(1)}.\n` : "") +
                                (p.callback === false
                                    ? `Running in the background; the foreground is free. It will finish quietly — read the result with subagent_result id=${id}.\n`
                                    : `Running in the background; the foreground is free. Its result will be posted back here when it finishes.\n`) +
                                (sandboxDir ? `Sandboxed: project root ${sandboxDir}; launch permissions apply.\n` : "") +
                                runtime + warn +
                                `Log: ${logPathFor(id)}`,
                        }],
                    details: { status: "launched", launched: true, runId: id, sessionId: meta.sessionId },
                };
            }
            catch (err) {
                if (reserved === 1)
                    gate.release(1);
                else if (reserved > 0)
                    gate.release(reserved);
                throw err;
            }
        },
    };
    registerSpawnTool(acceptanceSpawnTool);
    registerSpawnTool({
        name: "subagent_spawn_batch",
        label: "Spawn Subagent Batch",
        description: "Launch several independent background pi subagents at once. Each job becomes a " +
            "normal subagent run with its own run id, process, log, and metadata. " +
            "'shared' options are applied to every job; per-job options override them. " +
            "Codemode callers receive a structured launch receipt: status, batchId when assigned, " +
            "and launched, failed, skipped arrays with 1-based effective job positions (after any confirmed role split). Inspect all arrays; " +
            "a returned receipt is not proof that every job launched or completed. " +
            "Await the launch call and preserve its receipt. Script cancellation does not stop launched runs; use subagent_stop.",
        outputSchema: batchLaunchOutputSchema,
        promptSnippet: "Launch a batch of background subagents at once",
        promptGuidelines: [
            "When delegation is permitted by the active mode, use subagent_spawn_batch for several independent assigned tasks. It returns immediately with a batch id and one run id per launched job.",
            "Each job is a normal subagent run; use subagent_result / subagent_output / subagent_stop with the individual run ids just like subagent_spawn.",
            "Do NOT poll for results. Each job reports back on its own when it finishes.",
            ...SUBAGENT_ORCHESTRATION_GUIDELINES,
            "By default the whole batch is rejected if there is not enough capacity. Set onCapacity to 'launch-available' to launch as many as fit and report the rest as skipped.",
            ...CATALOG_GUIDELINES,
            "Per-job agent, role, alias, model, and thinking override shared. One batch refreshes the catalog once and every job uses that snapshot. Jobs are resolved independently.",
        ],
        parameters: Type.Object({
            batchName: Type.Optional(Type.String({ description: "Optional display label for the batch." })),
            shared: Type.Optional(Type.Object({
                name: Type.Optional(Type.String({ description: "Label applied to jobs that do not set their own. Direct-role alias when alias is omitted." })),
                agent: Type.Optional(Type.String({ description: "Named agent id applied to jobs that do not select their own agent or role." })),
                role: catalogRoleSchema("shared role selector"),
                alias: Type.Optional(Type.String({ description: "Direct-role alias applied when a job does not set alias." })),
                model: Type.Optional(Type.String({ description: "Pi model pattern, preferably provider/id, optionally suffixed with @effort. Omit to use the agent or role default; without one, inherit the foreground model. Put authoritative model choices here; prompt text is not parsed." })),
                thinking: Type.Optional(Type.String({ description: "Reasoning effort applied to every job: off, minimal, low, medium, high, xhigh, or max." })),
                tools: Type.Optional(Type.String({ description: "Tool allowlist applied to every job." })),
                exclude_tools: Type.Optional(Type.String({ description: "Comma-separated tool denylist applied to every job." })),
                skills: Type.Optional(Type.Array(Type.String(), { description: "Skill exposure applied to every job. Per-job skills override this. [] loads no skills; absolute paths load exactly those skills; omit to inherit discovery." })),
                sandbox: Type.Optional(Type.Boolean({ description: "Use the human Subagents profile; false cannot override an enabled profile. Defaults to off without published settings; true requests kernel confinement." })),
                sandbox_dir: Type.Optional(Type.String({ description: "Writable root for every job." })),
                callback: Type.Optional(Type.Boolean({ description: "Default TRUE: post result back on completion." })),
                clean: Type.Optional(Type.Boolean({ description: "Hermetic builtins-only child; no extensions load." })),
                cwd: Type.Optional(Type.String({ description: "Working directory (default: current)." })),
                isolation: Type.Optional(Type.Boolean({ description: "Use false to work in the live checkout. By default each Git writer gets its own workspace." })),
                git_clone_workspace: Type.Optional(Type.Boolean({ description: "Prepare a disposable Git clone workspace for each job (same semantics as subagent_spawn)." })),
                approve: Type.Optional(Type.Boolean({ description: "Trust project-local files in children." })),
                allow_nested: Type.Optional(Type.Boolean({ description: "Allow children to spawn their own subagents." })),
                ...timingSchemaFields(),
            }, { description: "Options applied to every job; per-job values override these. session_id is per job and is never inherited from shared, because one shared conversation would make every job compete for the same writer." })),
            jobs: Type.Array(Type.Object({
                prompt: Type.String({ description: "The task for this job. On a continuation this is the next user turn." }),
                session_name: Type.Optional(Type.String({ description: "Exact saved conversation name in the current folder and descendants. Per job only; alternative to session_id. Ambiguous names refuse with matching session ids." })),
                session_id: Type.Optional(Type.String({ description: "Native session id of a saved conversation this JOB continues. Per job only, never shared. Omit for a new conversation. A continuation keeps its saved history, workspace, and frozen recipe, and accepts only model/thinking/callback/timing overrides." })),
                name: Type.Optional(Type.String({ description: "Short label for this job. Direct-role alias when alias is omitted." })),
                agent: Type.Optional(Type.String({ description: "Named agent id for this job. Overrides shared agent and role." })),
                role: catalogRoleSchema("batch job"),
                alias: Type.Optional(Type.String({ description: "Direct-role alias for this job." })),
                model: Type.Optional(Type.String()),
                thinking: Type.Optional(Type.String()),
                tools: Type.Optional(Type.String()),
                exclude_tools: Type.Optional(Type.String()),
                skills: Type.Optional(Type.Array(Type.String())),
                sandbox: Type.Optional(Type.Boolean()),
                sandbox_dir: Type.Optional(Type.String()),
                callback: Type.Optional(Type.Boolean()),
                clean: Type.Optional(Type.Boolean()),
                cwd: Type.Optional(Type.String()),
                isolation: Type.Optional(Type.Boolean({ description: "Use false to work in the live checkout. By default each Git writer gets its own workspace." })),
                recover_in_clone: Type.Optional(Type.Boolean({ description: "Continue this job in a verified Clone." })),
                git_clone_workspace: Type.Optional(Type.Boolean()),
                approve: Type.Optional(Type.Boolean()),
                allow_nested: Type.Optional(Type.Boolean()),
                ...timingSchemaFields(),
            }, { description: "A single batch job." }), {
                minItems: 1,
                description: "One or more jobs to launch. Each must have a prompt.",
            }),
            onCapacity: Type.Optional(Type.String({ description: 'Capacity behavior: "reject" (default) or "launch-available".' })),
        }),
        async execute(_toolCallId, params, signal, _onUpdate, ctx) {
            const p = params;
            const cfg = loadConfig();
            const serial = activeLaunchMode() === "serial";
            const launchAvailable = p.onCapacity === "launch-available";
            const gate = capacityGate();
            if (p.shared?.session_name !== undefined)
                throw new Error("session_name is per job, never shared.");
            if (p.shared?.session_id !== undefined) {
                throw new Error("session_id is per job: set jobs[i].session_id for the jobs that continue a saved conversation; shared has no session_id.");
            }
            assertNoRetiredLaunchOptions(p.shared, "shared: ");
            p.jobs.forEach((job, index) => assertNoRetiredLaunchOptions(job, `jobs[${index}]: `));
            validateBatchPlan({ shared: p.shared, jobs: p.jobs, onCapacity: p.onCapacity, config: cfg });
            const blankSelector = blankCatalogSelector(p.shared, "shared")
                ?? p.jobs.map((job, index) => blankCatalogSelector(job, `jobs[${index}]`)).find(Boolean);
            if (blankSelector)
                throw new Error(blankSelector);
            let catalogSnapshot;
            let catalogHost;
            if (newCatalogLaunch("subagent_spawn_batch", p)) {
                catalogHost = catalogLaunchHost(ctx);
                catalogSnapshot = managed ? await managed.snapshot(catalogHost) : loadLaunchSnapshot(catalogHost);
                const clarified = await clarifyCatalogRequest(p.jobs.map((job) => mergeJobOptions(p.shared, job)), { hasUI: catalogHost.hasUI === true, select: catalogHost.select });
                if (clarified.status === "clarification-needed")
                    return {
                        ...catalogResult(clarified),
                        structuredContent: {
                            status: "clarification-needed",
                            message: clarified.message,
                            choices: [...clarified.choices],
                            launched: [],
                            failed: [],
                            skipped: [],
                        },
                    };
                p.jobs = clarified.jobs;
                validateBatchPlan({ shared: undefined, jobs: p.jobs, onCapacity: p.onCapacity, config: cfg });
            }
            if (!launchAvailable && !serial) {
                const maxConcurrent = activeConcurrencyCap();
                planBatchLaunches({
                    jobs: p.jobs,
                    runningCount: countRunning(),
                    pendingCount: gate.pending,
                    maxConcurrent,
                    onCapacity: p.onCapacity,
                });
                if (!gate.tryReserve(p.jobs.length, maxConcurrent)) {
                    throw new Error(formatCapacityRejectMessage({
                        jobCount: p.jobs.length,
                        runningCount: countRunning(),
                        pendingCount: gate.pending,
                        maxConcurrent,
                    }));
                }
            }
            const names = assignBatchJobNames(p.jobs);
            const batchId = nextBatchId();
            const launched = [];
            const serialResults = [];
            const failed = [];
            const skipped = [];
            let reservedRemaining = (launchAvailable || serial) ? 0 : p.jobs.length;
            for (let i = 0; i < p.jobs.length; i++) {
                const job = p.jobs[i];
                let name = names[i];
                const merged = mergeJobOptions(p.shared, job);
                const isContinuation = merged.session_id !== undefined || merged.session_name !== undefined;
                const launch = !isContinuation
                    ? { ...merged, name }
                    : { ...merged, name, model: job.model, thinking: job.thinking };
                if (serial)
                    launch.callback = false;
                if (serial && signal?.aborted) {
                    for (let j = i; j < p.jobs.length; j++) {
                        skipped.push({ job: j + 1, name: names[j] });
                    }
                    break;
                }
                if (launchAvailable || serial) {
                    if (!gate.tryReserve(1, activeConcurrencyCap())) {
                        if (!launchAvailable) {
                            throw new Error(formatCapacityRejectMessage({
                                jobCount: 1,
                                runningCount: countRunning(),
                                pendingCount: gate.pending,
                                maxConcurrent: activeConcurrencyCap(),
                            }));
                        }
                        for (let j = i; j < p.jobs.length; j++) {
                            skipped.push({ job: j + 1, name: names[j] });
                        }
                        break;
                    }
                }
                try {
                    const sessionId = requestedSessionId(merged, ctx.cwd);
                    if (sessionId === undefined && catalogSnapshot && catalogHost && hasCatalogSelector(merged)) {
                        const explicitName = typeof job.name === "string" && job.name.trim() !== "" ? job.name : undefined;
                        const prepared = await prepareCatalogJob(catalogSnapshot, {
                            ...merged,
                            name: explicitName,
                            alias: typeof merged.alias === "string" && merged.alias.trim() !== "" ? merged.alias : explicitName,
                        }, catalogHost);
                        if (prepared.status === "blocked")
                            throw new Error(prepared.message);
                        if (prepared.status === "ready") {
                            Object.assign(launch, prepared.assign);
                            if (prepared.assign.model === undefined)
                                delete launch.model;
                            if (prepared.assign.thinking === undefined)
                                delete launch.thinking;
                            name = prepared.assign.name;
                        }
                    }
                    let plan;
                    if (sessionId !== undefined) {
                        plan = continuationPlanFor(sessionId, verifiedOriginFromContext(ctx) ?? activeCallbackOrigin, managed?.authorizeConversation);
                        assertContinuationLaunchOptions(launch, plan.recipe, `Job ${i + 1}: `, { includeName: false });
                    }
                    const { id, meta, modelNote } = await spawnSubagentRun(ctx, { ...launch, name }, { batchId, batchName: p.batchName }, plan);
                    gate.commit(1);
                    if (!launchAvailable && !serial)
                        reservedRemaining -= 1;
                    launched.push({
                        job: i + 1, name, id, sessionId: meta.sessionId,
                        ...(plan ? { continuedFrom: plan.prior.id } : {}),
                        ...(modelNote ? { modelNote } : {}),
                    });
                    if (serial) {
                        const waited = await waitSerialRun(id, signal);
                        serialResults.push({ job: i + 1, name, id, text: waited.text, status: waited.status });
                        if (waited.status === "cancelled") {
                            for (let j = i + 1; j < p.jobs.length; j++) {
                                skipped.push({ job: j + 1, name: names[j] });
                            }
                            break;
                        }
                    }
                }
                catch (err) {
                    gate.release(1);
                    if (!launchAvailable && !serial)
                        reservedRemaining -= 1;
                    const reason = err instanceof Error ? err.message : String(err);
                    failed.push({ job: i + 1, name, reason });
                    if (!launchAvailable) {
                        if (reservedRemaining > 0) {
                            gate.release(reservedRemaining);
                            reservedRemaining = 0;
                        }
                        for (let j = i + 1; j < p.jobs.length; j++) {
                            failed.push({
                                job: j + 1,
                                name: names[j],
                                reason: "not launched due to earlier job failure in reject mode",
                            });
                        }
                        return batchLaunchResult({
                            batchId, batchName: p.batchName, launched, skipped, failed,
                        });
                    }
                }
            }
            if (reservedRemaining > 0) {
                gate.release(reservedRemaining);
                reservedRemaining = 0;
            }
            const receipt = batchLaunchResult({ batchId, batchName: p.batchName, launched, skipped, failed });
            if (!serial)
                return receipt;
            const summary = serialResults.map((r) => `Job ${r.job} (${r.name}, id=${r.id}, status=${r.status}):\n${r.text}\nLog: ${logPathFor(r.id)}`).join("\n\n");
            const combined = [receipt.content[0]?.text, summary].filter(Boolean).join("\n\n");
            return {
                ...receipt,
                content: [{ type: "text", text: combined }],
                details: { ...receipt.details, launchMode: "serial" },
            };
        },
    });
    const toolSession = {
        observeAssignment: observedAssignment,
        observeList: observedList,
        inspectOutcome: (meta, params, callCtx) => {
            if (params.disposition !== undefined && params.disposition !== "consumed" && params.disposition !== "dismissed")
                throw new Error("Outcome disposition must be consumed or dismissed.");
            if (!readOutcome(meta)) {
                if (params.disposition !== undefined || params.operation_id !== undefined)
                    throw new Error("No committed terminal outcome is available for this assignment.");
                return null;
            }
            const context = (callCtx ?? uiCtx);
            if (!context)
                throw new Error("Parent identity is unavailable.");
            return inspectOutcome(meta, { recipient: { kind: "parent-session", ...ownerBindingFromContext(context) }, permissions: currentSandboxPermissions(pi),
                branchIds: context.sessionManager.getBranch().map((entry) => entry.id),
                ...(typeof params.operation_id === "string" ? { operationId: params.operation_id } : {}),
                ...(typeof params.outcome_revision === "number" ? { revision: params.outcome_revision } : {}),
                ...(params.disposition === "consumed" || params.disposition === "dismissed" ? { disposition: params.disposition, note: String(params.note ?? "") } : {}) });
        },
        getActiveOrigin: (ctx) => activeCallbackOrigin ?? verifiedOriginFromContext(ctx),
    };
    const localSession = { getActiveOrigin: toolSession.getActiveOrigin };
    function scopedTool(remote, local) {
        return { ...remote, async execute(...args) {
                const p = args[1];
                const source = remote.name === "subagent_list" ? p?.source : undefined;
                if (source !== undefined && source !== "managed" && source !== "direct")
                    throw new Error("List source must be managed or direct.");
                const isLocal = p?.id ? foreground.runs.has(p.id) : !managed && (source ? source === "direct"
                    : directSelected());
                if (isLocal) {
                    if (p?.disposition !== undefined || p?.operation_id !== undefined)
                        throw new Error("Durable assignment outcomes require Managed execution.");
                    return foreground.run(() => local.execute(...args));
                }
                if (profile && source === undefined && !legacyRun(p?.id)) {
                    const startup = await waitForProfile(profile, args[2]);
                    if (startup.backends.subagents === "embedded")
                        return embeddedRequest(args[0], remote.name, p, args[4], args[2]);
                    if (startup.refusals?.subagents?.stage.startsWith("embedded"))
                        throw profile.componentUnavailable("subagents");
                }
                if (directSelected() && p?.id && (!/^sa_[a-z0-9]+_[a-z0-9]+$/i.test(p.id) || !readMeta(p.id)?.management))
                    throw new Error("Unknown Direct run in this foreground session.");
                return remote.execute(...args);
            } };
    }
    pi.registerTool(scopedTool(subagentListTool(Type, toolSession), subagentListTool(Type, localSession)));
    pi.registerTool(subagentSettingsTool(Type, effectiveSettings));
    pi.registerTool(scopedTool(subagentOutputTool(Type, toolSession), subagentOutputTool(Type, localSession)));
    const acceptanceResultTool = scopedTool(subagentResultTool(Type, toolSession), subagentResultTool(Type, localSession));
    pi.registerTool(acceptanceResultTool);
    publishAcceptanceHooks(acceptanceResultTool);
    const acceptanceStopTool = subagentStopTool(Type, { onStopped: (id) => {
            renderWidget();
            syncHealthTicker();
            enqueueCompletionCallback(pi, id);
        } });
    const acceptanceStopToolWithParked = {
        ...acceptanceStopTool,
        async execute(toolCallId, params, signal, onUpdate, ctx) {
            const target = params?.id;
            if (typeof target === "string" && foreground.runs.has(target)) {
                const result = await foreground.run(() => acceptanceStopTool.execute(toolCallId, params, signal, onUpdate, ctx));
                await foreground.settled(target);
                return result;
            }
            if (profile && !legacyRun(target)) {
                const startup = await waitForProfile(profile, signal);
                if (startup.backends.subagents === "embedded")
                    return embeddedRequest(toolCallId, "subagent_stop", params, ctx, signal);
                if (startup.refusals?.subagents?.stage.startsWith("embedded"))
                    throw profile.componentUnavailable("subagents");
            }
            if (directSelected() && (typeof target !== "string" || !/^sa_[a-z0-9]+_[a-z0-9]+$/i.test(target) || !readMeta(target)?.management)) {
                throw new Error("Unknown Direct run in this foreground session.");
            }
            try {
                if (typeof target === "string" && await cancelParkedForUi?.(target, "cancelled by subagent_stop; the automatic resume is cancelled")) {
                    renderWidget();
                    syncHealthTicker();
                    return {
                        content: [{
                                type: "text",
                                text: `Durably cancelled the pending wait of parked subagent ${target}. Writer termination may remain unproven; ordinary continuation admission still applies.`,
                            }],
                    };
                }
            }
            catch (error) {
                return { isError: true, content: [{ type: "text", text: `Cancellation failed for ${target}: ${String(error)}. The retained wait remains available for inspection and retry.` }] };
            }
            return acceptanceStopTool.execute(toolCallId, params, signal, onUpdate, ctx);
        },
    };
    acceptanceStopToolRef = acceptanceStopToolWithParked;
    pi.registerTool(acceptanceStopToolRef);
    publishAcceptanceHooks();
    const agentOperations = createAgentOperations({
        setupTiers: () => tiersForLaunch(loadConfig()),
        get sharedCatalog() { return !directSelected() && profile?.snapshot().backends.subagents !== "embedded"; },
        projectConfigDirName,
        sessionSettings: agentSessionSettings,
        readSkillDefaults,
        discoverSkills: (commandCtx) => discoveredSkillsFromContext(commandCtx),
        editableModels: () => catalogModelRegistry?.getAvailable().map((model) => `${model.provider}/${model.id}`) ?? [],
        propagateCommandContext(commandCtx) {
            noteCatalogHost(catalogHostFrom(commandCtx));
        },
        resolveHost(toolCtx) {
            const full = toolCtx;
            noteCatalogHost(catalogHostFrom({
                cwd: full.cwd,
                hasUI: full.hasUI === true,
                model: full.model,
                modelRegistry: full.modelRegistry,
                sessionManager: full.sessionManager,
                ui: full.ui ?? { select: async () => undefined },
                isProjectTrusted: () => full.isProjectTrusted(),
            }));
            return {
                cwd: full.cwd,
                projectTrusted: full.isProjectTrusted(),
                userRoot: defaultUserRoot(),
                projectConfigDirName,
                sessionSettings: agentSessionSettings.snapshot(),
            };
        },
        enrich: createLaunchEnricher(pi),
    });
    const settingsHandlers = (ctx) => ({
        get: () => {
            const cfg = loadConfig();
            const defaultMode = normalizeDelegationMode(cfg.delegationMode);
            const defaultCap = normalizeConcurrencyCap(cfg.maxConcurrent);
            const skills = activeSkills();
            const timing = timingState(cfg);
            return {
                mode: delegationOverride ?? defaultMode, runtimeMode: subagentRuntimeMode(), maxConcurrent: capOverride ?? defaultCap,
                gitWorkspace: workspaceOverride ?? (cfg.gitWorkspace === "worktree" ? "worktree" : "clone"),
                maxMinutes: timing.maxMinutes,
                modeSource: delegationOverride ? "session" : "config",
                capSource: capOverride !== undefined ? "session" : "config",
                defaultMode, defaultCap,
                toolWaitMinutes: timing.toolWaitMinutes, stuckMinutes: timing.stuckMinutes,
                toolWaitSource: timing.toolWaitSource,
                stuckSource: timing.stuckSource,
                defaultToolWaitMinutes: timing.defaultToolWaitMinutes,
                defaultStuckMinutes: timing.defaultStuckMinutes,
                ...(timing.timingError ? { timingError: timing.timingError } : {}),
                skillsMode: skills.mode, skillsPaths: skills.paths, skillsSource: skills.source,
                skillsError: skills.error,
            };
        },
        changeExecutionMode: writeExecutionMode, changeMode, changeWorkspace, changeCap, changeTiming, changeSkills, save: saveSettings, reset: resetSettings,
        discoverSkills: () => discoveredSkillsFromContext(ctx),
        settingsChanged: () => refreshBackgroundWorkNavigator(ctx),
    });
    const openSettings = async (ctx) => {
        if (ctx.mode === "tui" && ctx.hasUI && typeof ctx.ui.custom === "function") {
            const showSettings = (selected) => ctx.ui.custom((tui, theme, _kb, done) => createSubagentSettingsPage(theme, {
                ...settingsHandlers(ctx), openAgents: () => done("agents"),
            }, () => tui.requestRender(), () => done(undefined), () => settingsHeight(tui.terminal?.rows ?? 30), selected));
            let next = await showSettings();
            while (next === "agents") {
                await agentOperations.openCatalog(ctx);
                next = await showSettings(next);
            }
        }
        else {
            const skills = activeSkills();
            const skillChoice = skills.mode === "inherit" ? "discovery"
                : skills.mode === "none" ? "no skills" : `${skills.paths.length} selected skills`;
            const timing = timingState();
            const mode = runtimeMode();
            ctx.ui.notify(`Delegation mode: ${activeDelegationMode()}. Concurrent subagents: ${activeConcurrencyCap()}. Execution: ${mode.effectiveMode} (${mode.source}). Use /subagents execution inherit|auto|managed|direct. ` +
                `Run timeout: ${timing.maxMinutes ? timing.maxMinutes + " minutes" : "24 hours"}. Tool-wait alert: ${timing.toolWaitMinutes} min. ` +
                `No-progress alert: ${timing.stuckMinutes} min. Skills: ${skillChoice}. ` +
                `Use /subagents mode <mode>, cap <number>, tool-wait <minutes>, stuck <minutes>, or settings; /subagents save persists them.`, "info");
        }
    };
    const contribution = {
        id: "subagents", label: "Subagents", command: "/subagents settings", open: openSettings,
        createPane(ctx, options) {
            return createSubagentSettingsPage(options.theme, settingsHandlers(ctx), options.requestRender, options.back, options.height, undefined, options);
        },
    };
    const agentsContribution = { id: "agents", label: "Agents", command: "/harness-settings agents", open: agentOperations.openCatalog };
    const unsubscribeConsoleCatalog = pi.events?.on?.("harness-console:read-catalog", (payload) => {
        const request = payload;
        if (!request?.ctx || typeof request.reply !== "function")
            return;
        request.reply((async () => {
            const host = catalogHostFrom(request.ctx);
            if (request.personal)
                host.projectTrusted = false;
            return readConsoleCatalog(host, directSelected());
        })());
    });
    const registerSettings = () => {
        pi.events?.emit("harness-settings:register", contribution);
        pi.events?.emit("harness-settings:register", agentsContribution);
    };
    const unsubscribeToolLoading = pi.events?.on?.("pi-better-subagents:default-tool-loading", (request) => {
        const query = request;
        if (typeof query?.reply !== "function")
            return;
        const config = ordinaryChildConfig(loadConfig(), activeChildProviders(pi));
        const names = normalizeTools(config.defaultTools ?? SAFE_DEFAULT_TOOLS).split(",").filter(Boolean);
        addEditablePatch(names, new Set());
        const rows = [...new Set(names)].map(name => {
            if (name === "codemode") {
                const supported = "createCodemodeExtension" in PiCodingAgent && typeof PiCodingAgent.createCodemodeExtension === "function";
                return { name, provider: supported ? "Harness" : "SDK unavailable" };
            }
            if (BUILTIN_TOOLS.includes(name))
                return { name, provider: "Pi" };
            const spec = config.toolExtensions?.[name];
            const sources = typeof spec === "string" ? [spec] : spec ?? [];
            const providers = sources.map(source => {
                const label = source === ORDINARY_TOOL_PROVIDERS[name] ? "Harness" : source;
                return resolveExtensionPath(source) ? label : `${label} (missing)`;
            });
            return { name, provider: providers.join(", ") || (config.inheritExtensions ? "Session extensions" : "No provider mapped") };
        });
        query.reply(rows);
    });
    const unsubscribeSettingsRequest = pi.events?.on?.("harness-settings:request", registerSettings);
    const unsubscribeOutcomeWorkflow = pi.events?.on?.("pi-better-workflow:changed", () => recoverAssignmentOutcomes(pi));
    registerSettings();
    if (typeof pi.registerCommand === "function") {
        agentOperations.registerCommands(pi);
        pi.registerCommand("subagents", {
            description: "[history [dismiss]|settings|mode manual|adaptive|coordinator|cap <number>|tool-wait <minutes>|stuck <minutes>|save|reset] — Subagent management",
            getArgumentCompletions: subagentsArgumentCompletions,
            async handler(args, ctx) {
                const tokens = args.trim().split(/\s+/).filter(Boolean);
                if (tokens[0] === "history") {
                    try {
                        const origin = { cwd: ctx.cwd, sessionId: ctx.sessionManager.getSessionId() };
                        const waits = historicalWaits(origin);
                        if (tokens[1] === "dismiss") {
                            dismissAttention(ctx.cwd, attentionRevision(waits));
                            ctx.ui.notify("Historical attention notice dismissed. Waits and evidence are unchanged.", "info");
                            return;
                        }
                        const labels = waits.map((p) => `${p.runId} · session ${p.record.ownerSessionId ?? "unknown"} · ${p.phase}`);
                        const selected = await ctx.ui.select("Historical subagent waits", labels);
                        const park = waits[labels.indexOf(selected ?? "")];
                        if (!park)
                            return;
                        const action = await ctx.ui.select(`${park.runId} · session ${park.record.ownerSessionId ?? "unknown"}`, ["Inspect", "Cancel pending wait"]);
                        if (action === "Inspect") {
                            ctx.ui.notify(JSON.stringify({ runId: park.runId, originatingSession: park.record.ownerSessionId,
                                workspace: park.record.ownerWorkspace, waitId: park.waitId, generation: park.generation,
                                phase: park.phase, reason: park.record.heldReason, cancellation: park.record.cancelReason,
                                resumedBy: park.record.resumedBy, log: park.meta.logPath }), "info");
                        }
                        else if (action === "Cancel pending wait" && await ctx.ui.confirm("Cancel pending wait?", `${park.runId} belongs to session ${park.record.ownerSessionId ?? "unknown"}. This does not prove its writer has stopped.`)) {
                            if (!await cancelParkedForUi?.(park.runId, "explicit cancellation from historical management"))
                                throw new Error("The pending wait changed; inspect it again.");
                            ctx.ui.notify(`Durably cancelled the pending wait of ${park.runId}. Writer termination may remain unproven.`, "info");
                        }
                    }
                    catch (error) {
                        ctx.ui.notify(`Historical wait management failed: ${String(error)}. Inspect or retry with /subagents history.`, "warning");
                    }
                    return;
                }
                if (tokens.length === 0 || (tokens.length === 1 && tokens[0] === "settings")) {
                    await openSettings(ctx);
                    return;
                }
                const requested = tokens[1];
                if (tokens.length === 1 && tokens[0] === "save") {
                    const skills = activeSkills();
                    if (skills.mode === "explicit" && skills.paths.length === 0) {
                        ctx.ui.notify("Add at least one skill path, or choose Load no skills.", "warning");
                        return;
                    }
                    const skillChoice = skills.mode === "inherit" ? "skill discovery"
                        : skills.mode === "none" ? "no skills" : `${skills.paths.length} selected skills`;
                    const timing = timingState();
                    if (ctx.hasUI && !(await ctx.ui.confirm("Save subagent defaults?", `Future sessions will start in ${activeDelegationMode()} with a cap of ${activeConcurrencyCap()}, ` +
                        `run timeout ${timing.maxMinutes ? timing.maxMinutes + " minutes" : "24 hours"}, tool-wait alert ${timing.toolWaitMinutes} min, ` +
                        `no-progress alert ${timing.stuckMinutes} min, and ${skillChoice}.`))) {
                        ctx.ui.notify("Subagent defaults unchanged.", "info");
                        return;
                    }
                    const saved = saveSettings();
                    ctx.ui.notify(saved.message, saved.ok ? "info" : "warning");
                }
                else if (tokens.length === 1 && tokens[0] === "reset") {
                    resetSettings();
                    ctx.ui.notify("Session subagent settings reset to saved defaults.", "info");
                }
                else if (tokens.length === 2 && tokens[0] === "execution" && isExecutionOverride(requested)) {
                    writeExecutionMode(requested);
                    ctx.ui.notify("Execution setting saved. Start a new Pi process to apply it.", "info");
                }
                else if (tokens.length === 2 && tokens[0] === "mode" && isDelegationMode(requested)) {
                    changeMode(requested);
                    ctx.ui.notify(`Delegation mode: ${activeDelegationMode()} (current session).`, "info");
                }
                else if (tokens.length === 2 && tokens[0] === "cap") {
                    const cap = /^\d+$/.test(requested) ? Number(requested) : NaN;
                    if (!isConcurrencyCap(cap)) {
                        ctx.ui.notify("Concurrent subagents must be a positive whole number. Nothing changed.", "warning");
                        return;
                    }
                    changeCap(cap);
                    ctx.ui.notify(`Concurrent subagents: ${cap} (current session). Running subagents are unchanged.`, "info");
                }
                else if (tokens.length === 2 && (tokens[0] === "tool-wait" || tokens[0] === "stuck")) {
                    const key = tokens[0] === "tool-wait" ? "toolWaitMinutes" : "stuckMinutes";
                    let minutes;
                    try {
                        minutes = validatedTimingMinutes(requested, key);
                    }
                    catch (error) {
                        ctx.ui.notify(`${error instanceof Error ? error.message : String(error)} Nothing changed.`, "warning");
                        return;
                    }
                    changeTiming(key, minutes);
                    ctx.ui.notify(`${tokens[0] === "tool-wait" ? "Tool-wait" : "No-progress"} alert: ${minutes} min (current session). Running subagents are unchanged.`, "info");
                }
                else {
                    ctx.ui.notify("Usage: /subagents [history [dismiss]|settings|mode manual|adaptive|coordinator|cap <number>|tool-wait <minutes>|stuck <minutes>|save|reset]", "warning");
                }
                refreshBackgroundWorkNavigator(ctx);
            },
        });
    }
    const discoveryTool = agentOperations.createDiscoveryTool(Type);
    pi.registerTool(discoveryTool);
    pi.on("before_agent_start", (event) => deliverSubagentPrompt(event, subagentPromptSettings(settingsConfig()), profile && profile.snapshot().backends.backgroundTasks !== "managed" ? FOREGROUND_EXECUTION_POLICY_TEXT : undefined));
    pi.on("agent_start", async (_event, ctx) => {
        setCallbackBatchContext(pi, ctx);
        getCallbackBatcher(pi).setForegroundRunning(true);
        uiCtx = ctx;
        mainAgentStartedAt = Date.now();
        mainAgentTools.clear();
        refreshBackgroundWorkNavigator(ctx);
    });
    pi.on("agent_end", () => { getCallbackBatcher(pi).setForegroundRunning(false); });
    pi.on("tool_execution_start", async (event, ctx) => {
        getCallbackBatcher(pi).toolStarted(event.toolCallId);
        mainAgentTools.set(event.toolCallId, event.toolName);
        refreshBackgroundWorkNavigator(ctx);
    });
    pi.on("tool_execution_end", async (event, ctx) => {
        await getCallbackBatcher(pi).toolEnded(event.toolCallId);
        mainAgentTools.delete(event.toolCallId);
        refreshBackgroundWorkNavigator(ctx);
    });
    pi.on("message_end", async (event, ctx) => {
        if (event.message.role === "assistant")
            refreshBackgroundWorkNavigator(ctx);
    });
    pi.on("model_select", async (_event, ctx) => {
        idleUsage = undefined;
        try {
            noteCatalogHost(catalogHostFrom(ctx));
        }
        catch { }
        refreshBackgroundWorkNavigator(ctx);
    });
    pi.on("thinking_level_select", async (_event, ctx) => {
        refreshBackgroundWorkNavigator(ctx);
    });
    pi.on("agent_settled", async (_event, ctx) => {
        getCallbackBatcher(pi).setForegroundRunning(false);
        setCallbackBatchContext(pi, ctx);
        mainAgentStartedAt = undefined;
        mainAgentTools.clear();
        refreshBackgroundWorkNavigator(ctx);
        recoverAssignmentOutcomes(pi);
    });
    pi.on("session_tree", async (_event, ctx) => {
        invalidateEmbeddedBranch?.();
        refreshNavigatorScope(ctx);
        setCallbackBatchContext(pi, ctx);
        agentSessionSettings.restore(ctx);
        try {
            noteCatalogHost(catalogHostFrom(ctx));
        }
        catch { }
        restoreDelegationMode(ctx);
        inactiveRecipients.clear();
        recoverAssignmentOutcomes(pi);
    });
    let restoreObservation;
    let detachEmbeddedRecipient;
    let invalidateEmbeddedBranch;
    let offFirstAssignment;
    const cancelDeferredObservation = () => {
        if (restoreObservation)
            clearImmediate(restoreObservation);
        detachEmbeddedRecipient?.();
        detachEmbeddedRecipient = undefined;
        invalidateEmbeddedBranch = undefined;
        offFirstAssignment?.();
        offFirstAssignment = undefined;
    };
    function bindManagedObservation(ctx) {
        const startup = profile?.snapshot();
        if ((!hosted && (startup?.backends.subagents !== "managed" || startup.managed.status !== "available"))
            || hasWorkObservationContext() || !activeCallbackOrigin)
            return;
        configureWorkObservation(PiCodingAgent.getAgentDir(), activeCallbackOrigin, () => {
            observeRecipientNotifications(pi);
        }, startup?.managed.status === "available" ? startup.managed.owner : undefined);
    }
    pi.on("session_start", async (event, ctx) => {
        idleUsage = undefined;
        sessionTornDown = false;
        requestedNavigatorObservation = false;
        const startupPending = profile?.start();
        pendingNavigatorDismissals.clear();
        await foreground.close();
        directRows.clear();
        if (profile)
            offDirect ??= onMetaChanged(captureDirect);
        foreground = new DirectOwner();
        directAvailability = { status: "untested" };
        directNavigatorOwner = managed ? undefined : foreground;
        outcomeHost = createOutcomeHost();
        setCallbackBatchContext(pi, ctx);
        agentSessionSettings.restore(ctx);
        restoreDelegationMode(ctx);
        uiCtx = ctx;
        try {
            noteCatalogHost(catalogHostFrom(ctx));
        }
        catch { }
        if (!managed && ctx.mode === "tui" && ctx.hasUI && event.reason === "startup") {
            suggestCatalogSetup(ctx, {
                cwd: ctx.cwd, userRoot: defaultUserRoot(), projectConfigDirName,
                projectTrusted: ctx.isProjectTrusted?.() === true,
            }, agentSessionSettings.snapshot());
        }
        try {
            mainAgentStartedAt = ctx.isIdle() ? undefined : Date.now();
        }
        catch {
            mainAgentStartedAt = undefined;
        }
        mainAgentTools.clear();
        activeCallbackOrigin = callbackOriginFromContext(ctx);
        pendingRecipientRecovery.clear();
        inactiveRecipients.clear();
        observedRecipientRows.clear();
        cancelDeferredObservation();
        stopWorkObservation();
        cancelOutcomeRetry();
        const sessionOwner = foreground;
        const restoreObservationForSession = () => {
            if (sessionTornDown || foreground !== sessionOwner)
                return;
            bindManagedObservation(ctx);
            if (!hasWorkObservationContext() || !activeCallbackOrigin)
                return;
            if (requestedNavigatorObservation || shouldRestoreWorkObservation(event, ctx.sessionManager)) {
                requestedNavigatorObservation = false;
                restoreObservation = setImmediate(() => { void activateWorkObservation(); });
            }
            else {
                restoreObservation = setImmediate(warmWorkRuntime);
                const origin = activeCallbackOrigin;
                offFirstAssignment = onMetaChanged(meta => {
                    if (directStorage.getStore() || !meta || !belongsToOrigin(meta, origin))
                        return;
                    offFirstAssignment?.();
                    offFirstAssignment = undefined;
                    void activateWorkObservation();
                });
            }
        };
        if (hosted)
            restoreObservationForSession();
        void startupPending?.then(() => {
            restoreObservationForSession();
            if (!sessionTornDown && foreground === sessionOwner && profile?.snapshot().backends.subagents === "direct") {
                const origin = activeCallbackOrigin;
                configureDirectObservation(() => {
                    const now = Date.now();
                    let branch;
                    const rows = [...directRows.values()].filter(({ meta, assignment }) => {
                        if (!origin || !belongsToOrigin(meta, origin) || !sessionOwner.runs.has(meta.id))
                            return false;
                        if (meta.endedAt && isTerminalNavigatorStatus(assignment.state)
                            && now - meta.endedAt >= TERMINAL_NAVIGATOR_RETENTION_MS) {
                            directRows.delete(meta.id);
                            return false;
                        }
                        const id = meta.callbackOrigin?.branchId;
                        if (!id)
                            return true;
                        branch ??= new Set(ctx.sessionManager.getBranch().map(entry => entry.id));
                        return branch.has(id);
                    });
                    return { status: "ready", rows };
                });
            }
            if (!sessionTornDown && foreground === sessionOwner && profile?.snapshot().backends.subagents === "embedded") {
                const origin = verifiedOriginFromContext(ctx);
                const host = profile.embedded();
                if (origin?.sessionId && host) {
                    const transcript = embeddedRecipientTranscript(ctx.sessionManager, { workspace: origin.cwd, sessionId: origin.sessionId }, () => !sessionTornDown && foreground === sessionOwner, () => {
                        const file = ctx.sessionManager.getSessionFile();
                        if (!file)
                            return;
                        const saved = PiCodingAgent.SessionManager.open(file);
                        return savedSubagentReceiptReader(saved.getEntries());
                    }, () => {
                        const file = ctx.sessionManager.getSessionFile();
                        if (!file)
                            return;
                        const info = statSync(file, { bigint: true, throwIfNoEntry: false });
                        if (info?.isFile())
                            return JSON.stringify([file, ...[info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].map(String)]);
                    });
                    invalidateEmbeddedBranch = transcript.invalidate;
                    detachEmbeddedRecipient = profile.attachEmbeddedSubagentRecipient({
                        activity: embeddedWorkObservation({
                            root: host.root,
                            stop(id) {
                                void embeddedRequest(randomUUID(), "subagent_stop", { id }, ctx).then(result => {
                                    if (result.isError)
                                        throw new Error(result.content[0]?.text ?? "Stop request failed");
                                }).catch(error => {
                                    if (!sessionTornDown && foreground === sessionOwner)
                                        ctx.ui.notify(`Cannot stop ${id}: ${String(error)}`, "warning");
                                });
                            },
                        }, (id, branchId) => {
                            if (!/^sa_[a-z0-9]+_[a-z0-9]+$/i.test(id))
                                return;
                            const meta = sharedSubagentStorage.run(host.root, () => readMeta(id));
                            if (!meta || meta.id !== id || !belongsToOrigin(meta, origin) || meta.callbackOrigin?.branchId !== branchId)
                                return;
                            return sharedSubagentStorage.run(host.root, () => localWorkRow(meta));
                        }, () => refreshBackgroundWorkNavigator(ctx)),
                        scope: transcript.scope,
                        reconcile: transcript.reconcile,
                        enqueue(event) {
                            const batcher = getCallbackBatcher(pi);
                            const callback = { ...event, source: "subagents", detailTool: "subagent_result",
                                receiptId: `shared-subagent:${event.id}`, claimDelivery: event.claim };
                            if (!batcher.enqueue(callback))
                                return false;
                            return () => batcher.withdraw?.(callback);
                        },
                    });
                }
            }
            if (!sessionTornDown && foreground === sessionOwner && ctx.hasUI && typeof ctx.ui.notify === "function") {
                const notice = profile?.startupNotice("subagents");
                if (notice)
                    ctx.ui.notify(notice, "warning");
            }
        }).catch(() => { });
        if (!managed) {
            recoverCompletionCallbacks(pi);
            observeRecipientNotifications(pi);
        }
        ensureSubagentProvider();
        if (managed)
            recoverInterruptedSubagents(pi);
        if (managed)
            for (const meta of managed.supervised()) {
                if (meta.assignment)
                    commitAssignmentTerminal(meta);
            }
        if (managed)
            reconcileAbandonedRuns();
        disposeBackgroundWorkNavigator(ctx, navigatorOwner);
        widgetNavActive = false;
        widgetNavSelectedId = undefined;
        ensureNavigator(ctx, navigatorOwner);
        publishAcceptanceHooks();
        updateNavigatorFooter(ctx);
        renderWidget();
        syncHealthTicker();
        if (managed)
            await startWorkerOperations();
    });
    pi.on("session_before_switch", () => {
        cancelDeferredObservation();
        closeCatalogHost();
        agentSessionSettings.clear();
        catalogModelRegistry = undefined;
        activeCallbackOrigin = undefined;
        cancelCallbackBatch(pi);
        mainAgentStartedAt = undefined;
        mainAgentTools.clear();
        disposeBackgroundWorkNavigator(undefined, navigatorOwner);
    });
    pi.on("session_shutdown", async (event, ctx) => {
        idleUsage = undefined;
        directNavigatorOwner = undefined;
        offDirect?.();
        offDirect = undefined;
        directRows.clear();
        await foreground.close();
        closeCatalogHost();
        cancelDeferredObservation();
        stopWorkObservation();
        pendingNavigatorDismissals.clear();
        cancelOutcomeRetry();
        outcomeAdmission.clear();
        closeOutcomeHost(outcomeHost);
        if (typeof unsubscribeOutcomeWorkflow === "function")
            unsubscribeOutcomeWorkflow();
        if (typeof unsubscribeToolLoading === "function")
            unsubscribeToolLoading();
        if (typeof unsubscribeConsoleCatalog === "function")
            unsubscribeConsoleCatalog();
        if (typeof unsubscribeRuntimeMode === "function")
            unsubscribeRuntimeMode();
        if (typeof unsubscribeSettingsRequest === "function")
            unsubscribeSettingsRequest();
        const reason = typeof event?.reason === "string" ? event.reason : "shutdown";
        try {
            const interrupted = managed ? [] : interruptCurrentSessionSubagents(reason, ctx);
            warnInterruptedSubagents(ctx, interrupted, reason);
        }
        catch { }
        sessionTornDown = true;
        try {
            resumeOrchestration?.stop();
        }
        catch { }
        resumeOrchestration = undefined;
        await workerOperations.close().catch(() => { });
        uiCtx = undefined;
        agentSessionSettings.clear();
        catalogModelRegistry = undefined;
        if (reason !== "reload")
            activeCallbackOrigin = undefined;
        if (typeof unsubscribeDelegationRequest === "function")
            unsubscribeDelegationRequest();
        cancelCallbackBatch(pi);
        mainAgentStartedAt = undefined;
        mainAgentTools.clear();
        stopTicker();
        stopHealthTicker();
        spendCache.clear();
        healthLogCache.clear();
        progressCache.clear();
        resetChildEventLogCursor();
        resetParseRunCursor();
        disposeBackgroundWorkNavigator(ctx, navigatorOwner);
        try {
            ctx.ui.setWidget("subagents", WIDGET_CLEAR);
        }
        catch { }
    });
}
export default withHarnessCommands(installSubagents);
