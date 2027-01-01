import { JSON_PATH_ROOT_PATTERN, TASK_TIMEOUT_HELP } from "./managed-authority.js";
import { Type } from "typebox";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  truncateToWidth as piTruncateToWidth,
  visibleWidth as piVisibleWidth,
  wrapTextWithAnsi as piWrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { advertiseBackgroundAdapter } from "./adapter-contract.js";
import type { SpawnBatchParams } from "./batch.js";
import { refreshBackgroundTasksNavigator } from "./navigator-provider.js";
import {
  classifyOwnership,
  formatLaunch,
  formatList,
  formatObservedList,
  formatLog,
  formatMissingTask,
  formatMutationRefusal,
  formatStatus,
  formatDurableStatusMetadata,
  formatStopResult,
  listEntryLimit,
  selectDirectListRecords,
  type OutputOptions,
} from "./output.js";
import { cursorKind, readOutputControls } from "./shared-log-utils.js";
import { cancelCallbackBatch, getCallbackBatcher, setCallbackBatchContext } from "./shared-callback-batcher.js";
import { registerDeliveryObserver } from "./delivery-observer.js";
import { getObservedWaitHost } from "./observed-wait-client.js";
import type { DurableTaskKind, DurableLaunch, WaitView } from "./observed-waits.js";
import { backgroundListNeedsHistory, backgroundObservation } from "./work-observation.js";
import { directRegistry, inspectMeta, listMetasForOrigin, readMeta, writeMeta } from "./registry.js";
import type { SpawnTaskParams, WatchTaskParams, BackgroundTaskRuntime } from "./runtime.js";
import { backgroundProcessDiagnosticsAccess, ForegroundSandboxBlockedError } from "./sandbox.js";
import { inspectTaskProcess } from "./task-diagnostics.js";
import type { BackgroundTaskCallbackOrigin, BackgroundTaskMeta } from "./types.js";
import { FIRST_WATCH_CHECK_WAIT_MS, isTerminalStatus } from "./types.js";
import type { DirectBackgroundFrontend } from "./direct-frontend.js";
import { CursorFields, ListParams } from "./list-schema.js";

export { formatLaunch } from "./output.js";

type ToolRuntime = Pick<BackgroundTaskRuntime, "awaitFirstWatchCheck" | "resumeRunningTask" | "spawnTask" | "startWatchTask" | "stopTask">
  & Partial<Pick<BackgroundTaskRuntime, "rebindTask">>;

const JsonPathSchema = Type.String({
  pattern: JSON_PATH_ROOT_PATTERN,
  description: "Root-prefixed JSON path, e.g. $.status, $.terminalFailure, or $.steps[0].status. Bare keys and wildcards are unsupported.",
});

const ConditionSchema = Type.Union([
  Type.Object({ type: Type.Literal("exit_code"), equals: Type.Number() }),
  Type.Object({ type: Type.Literal("stdout_contains"), value: Type.String() }),
  Type.Object({ type: Type.Literal("stderr_contains"), value: Type.String() }),
  Type.Object({ type: Type.Literal("json_path_equals"), path: JsonPathSchema, value: Type.Any() }),
  Type.Object({ type: Type.Literal("json_path_exists"), path: JsonPathSchema }),
]);

/**
 * String-to-string map declared with additionalProperties. Equivalent to
 * Type.Record(Type.String(), Type.String()) for accepted values; kept as the
 * plainer JSON Schema form.
 */
function StringMap(description: string) {
  return Type.Unsafe<Record<string, string>>({ type: "object", additionalProperties: { type: "string" }, description });
}

const PublishedSshSchema = Type.Object({
  host: Type.String({ description: "SSH host. Required when ssh is set." }),
  user: Type.Optional(Type.String({ description: "SSH user." })),
  port: Type.Optional(Type.Integer({ minimum: 1, maximum: 65_535, description: "SSH port." })),
  identity_file: Type.Optional(Type.String({ description: "SSH identity file path." })),
  jump: Type.Optional(Type.String({ description: "SSH jump host passed with -J." })),
  options: Type.Optional(StringMap("Additional SSH -o key/value options. Agent-safe defaults remain enforced.")),
}, {
  description: "Structured SSH connection for remote background tasks. Set ssh instead of wrapping command in a hand-written ssh command; command is the remote command, and Pi keeps durable local logs, status, callbacks, and remote stop semantics.",
});

const HostSshSchema = Type.Object(PublishedSshSchema.properties, { not: { required: ["session_id"] } });

const SessionSshSchema = Type.Object({
  session_id: Type.String({ minLength: 1, description: "ID from ssh_session open. Uses only this connection and ignores the active SSH profile." }),
}, { additionalProperties: false });

const SshSchema = Type.Union([HostSshSchema, SessionSshSchema], {
  description: "SSH connection for the remote command. Pass host and optional connection settings, or session_id by itself to reuse a live ssh_session connection.",
});

const RemoteSchema = Type.Object({
  session: Type.Optional(Type.Union([Type.Literal("tmux"), Type.Literal("direct")], { description: "Remote session mode. SSH spawn defaults to durable tmux. Watch always uses direct one-shot polls. Explicit direct spawn has weaker stop semantics." })),
  install_tmux: Type.Optional(Type.Boolean({ description: "Allow SSH spawn to install tmux non-interactively when missing. Defaults true in tmux mode and is ignored for watch and direct spawn." })),
  workdir: Type.Optional(Type.String({ description: "Remote working directory for the spawned command." })),
}, {
  description: "Remote execution controls used with ssh. Omit session for SSH spawn to get the durable tmux default; SSH watch runs direct one-shot polls regardless of session and does not install tmux.",
});

// Structured intent (#325). Validated in code before launch (no uniqueItems/pattern: some providers reject them).
// Each field also admits null, which means "not declared": models send optional fields as explicit
// null, and readTaskIntent treats null exactly like an omitted field on every Pi version. Plain
// JSON Schema `anyOf` (Type.Unsafe), not Type.Union: Pi 0.82 converts a null to "" or [] through a
// TypeBox union, and a Null-first union reports a malformed array as "must be null".
const IntentFields = {
  operation_id: Type.Optional(Type.Unsafe<string | null>({ anyOf: [{ type: "null" }, { type: "string" }], description: "Optional stable id (letters, digits, . _ : / -; up to 64) for one logical operation. Reuse it when you retry with a changed command, scope, or timeout: when a later task with the same operation_id succeeds, earlier failures of that operation in this session are recovered." })),
  expected_exit_codes: Type.Optional(Type.Unsafe<number[] | null>({ anyOf: [{ type: "array", items: { type: "integer", minimum: 0, maximum: 255 }, minItems: 1, maxItems: 16 }, { type: "null" }], description: "Optional distinct non-zero exit codes that are intentional for this command (e.g. [1] for a no-match probe). 0 is allowed and ignored: exit 0 is already success. Declared before launch; recorded as expected failures, not incidents needing action. Signals and timeouts are never expected." })),
};

const CommandFields = {
  name: Type.Optional(Type.String({ description: "Human-readable task label." })),
  command: Type.Optional(Type.String({ description: "Shell command to run, or the remote command when ssh is set. Required unless shell:false with argv is used." })),
  argv: Type.Optional(Type.Array(Type.String(), { description: "Argument vector. Use with shell:false to avoid shell parsing." })),
  shell: Type.Optional(Type.Boolean({ description: "Run command through the package's bash-compatible shell. Default true. When the Background tasks sandbox profile turns Shell scripts off, a shell command and a direct shell executable are refused; pass argv with shell:false for a direct executable." })),
  cwd: Type.Optional(Type.String({ description: "Working directory. Defaults to the current pi cwd." })),
  env: Type.Optional(StringMap("Extra environment variables.")),
  max_log_bytes: Type.Optional(Type.Number({ description: "Maximum retained raw-log bytes. Default 4194304 (4 MiB). Older output is compacted while the task runs." })),
  callback: Type.Optional(Type.Boolean({ description: "Queue a follow-up when the task reaches a terminal state. Default true." })),
  timeout_seconds: Type.Optional(Type.Number({ description: TASK_TIMEOUT_HELP })),
  ssh: Type.Optional(SshSchema),
  remote: Type.Optional(RemoteSchema),
  ...IntentFields,
};

/**
 * Opt-in step gate (#619). Chained shell commands report only the last command's
 * status, so a failing test run followed by summary commands reads as success at
 * the status surface. The gate runs the command under bash errexit so its first
 * unhandled failing step decides the task's exit code.
 */
const StepGateField = Type.Optional(Type.Boolean({
  description: "Spawn only: opt in to a step gate for a shell command. The command runs under bash errexit, so its first unhandled failing step ends the task with that step's exit code and a later command cannot mask it; status reports that exit with `(step gate)` and names the failing step. Handled failures (`|| true`, `if`/`while`/`until` conditions, `!`) are not gate failures. Not supported with shell:false or ssh. Default false (ordinary shell semantics).",
}));

const SpawnParams = Type.Object({ ...CommandFields, require_successful_steps: StepGateField });

/**
 * Batch launch. A job is exactly a spawn, so the job schema is the spawn schema;
 * `shared` is that schema minus per-job identity, and a shared `name`/`command`/
 * `argv` is refused here rather than silently applied to every job that omits it.
 */
const BatchJobParams = Type.Object({
  ...CommandFields,
  require_successful_steps: StepGateField,
}, { description: "One independent background task. Supply its own command, or shell:false with argv; one invalid job refuses the whole batch before anything starts." });

const BatchSharedParams = Type.Omit(
  Type.Object({ ...CommandFields, require_successful_steps: StepGateField }),
  ["name", "command", "argv"],
  {
    additionalProperties: false,
    description: "Launch options applied to every job. A job's own value wins, and an explicit false, 0, or null overrides the shared value instead of inheriting it. name, command, and argv are per job: set them on each job, not here.",
  },
);

const BatchParams = Type.Object({
  batchName: Type.Optional(Type.String({ description: "Optional label for the whole batch. Recorded on every launched task and shown in the launch result." })),
  shared: Type.Optional(BatchSharedParams),
  jobs: Type.Array(BatchJobParams, {
    minItems: 1,
    maxItems: 100,
    description: "One to 100 independent jobs. The whole batch is refused before launch if any job is invalid.",
  }),
});

const BlindChecksField = Type.Optional(Type.Integer({ minimum: 0, description: "Flag the watch as possibly blind after this many checks in a row exit 0, write stderr, and match neither success_when nor failure_when: one incident that needs action, with the latest stderr line. The watch keeps running; a check with no stderr or a matched condition recovers it. Default 3; 0 turns it off." }));

/**
 * How to write a watch check (#359): a check that swallows its own errors reports "pending"
 * forever. Shared by bg_task_watch and the bg_task wrapper.
 */
const WATCH_CHECK_GUIDANCE = "Waits up to 15s for the first check and returns its exit code with stdout and stderr tails; if it is still running, says so. "
  + "Write the check so a broken check is visible: do not end it with `exit 0` or `|| true`, because a check that exits non-zero is recorded and escalates. "
  + "Map an unknown or unparseable state to failure (exit non-zero), not to pending. Prefer structured output, e.g. `--format=json | jq -er '.status'`, over fragile format strings. "
  + "A check that exits 0 but writes stderr without matching a condition for blind_checks (default 3) checks in a row is flagged as needing action; if that stderr is expected, redirect it (2>/dev/null) or set blind_checks:0.";

const WatchParams = Type.Object({
  ...CommandFields,
  interval_seconds: Type.Optional(Type.Number({ description: "Polling interval in seconds. Default 30." })),
  success_when: ConditionSchema,
  failure_when: Type.Optional(ConditionSchema),
  blind_checks: BlindChecksField,
});

const IdParams = Type.Object({
  id: Type.String({ description: "Background task id." }),
  verbose: Type.Optional(Type.Boolean({ description: "Return raw metadata JSON with environment values omitted, bounded like raw evidence (16 KiB default, max_bytes up to 64 KiB, paged with cursor when larger). Default false returns the compact model-facing summary. Use true only for debugging or explicit recovery." })),
  ...CursorFields,
});
const HistoryField = {
  diagnostics: Type.Optional(Type.Boolean({ description: "For status: sample registered task process identity, CPU time, state and wait evidence. Requires Process access Read in each enabled sandbox profile (Main and Background tasks); unavailable under Main confinement. No arguments, environment or remote probes; a snapshot cannot prove useful work or a hang." })),
  history: Type.Optional(Type.Boolean({ description: "If true, return an incident page that also lists failure history: expected failures and recovered or superseded incidents. Default output lists only failures that need action and counts the rest." })),
};
const StatusParams = Type.Object({
  id: Type.String({ description: "Background task id." }),
  verbose: Type.Optional(Type.Boolean({ description: "Return raw metadata JSON with environment values omitted, bounded like raw evidence (16 KiB default, max_bytes up to 64 KiB, paged with cursor when larger). Default false returns the compact model-facing summary. Use true only for debugging or explicit recovery." })),
  ...HistoryField,
  ...CursorFields,
});
const LogParams = Type.Object({
  id: Type.String({ description: "Background task id." }),
  lines: Type.Optional(Type.Number({ description: "Number of trailing display rows. Default 10 for compact model ingestion. Set 0 to page retained raw bytes from the oldest retained offset." })),
  tail_lines: Type.Optional(Type.Number({ description: "Deprecated alias for lines. lines wins when both are given." })),
  raw: Type.Optional(Type.Boolean({ description: "Page retained raw log bytes (16 KiB default, 64 KiB hard cap) instead of the compact excerpt. Capture and retention loss are disclosed; this is not a full-history archive." })),
  ...CursorFields,
});

const ActionParams = Type.Object({
  request_id: Type.Optional(Type.String({ description: "Stable cancellation request identity for action:stop. Reuse after disconnect." })),
  action: Type.Union([
    Type.Literal("spawn"),
    Type.Literal("watch"),
    Type.Literal("list"),
    Type.Literal("status"),
    Type.Literal("log"),
    Type.Literal("stop"),
    Type.Literal("clear"),
    Type.Literal("rebind"),
  ]),
  id: Type.Optional(Type.String()),
  status: Type.Optional(Type.Array(Type.String())),
  limit: Type.Optional(Type.Number()),
  lines: Type.Optional(Type.Number({ description: "action:log trailing display rows (default 10; 0 pages raw bytes)." })),
  tail_lines: Type.Optional(Type.Number({ description: "Deprecated alias for lines." })),
  verbose: Type.Optional(Type.Boolean()),
  ...CommandFields,
  require_successful_steps: StepGateField,
  interval_seconds: Type.Optional(Type.Number()),
  success_when: Type.Optional(ConditionSchema),
  failure_when: Type.Optional(ConditionSchema),
  blind_checks: BlindChecksField,
  raw: Type.Optional(Type.Boolean()),
  ...HistoryField,
  ...CursorFields,
});

const StatusActionParams = Type.Object({
  request_id: Type.Optional(Type.String({ description: "Stable cancellation request identity for action:stop. Reuse after disconnect." })),
  action: Type.Union([Type.Literal("list"), Type.Literal("status"), Type.Literal("log"), Type.Literal("stop"), Type.Literal("clear")]),
  id: Type.Optional(Type.String()),
  status: Type.Optional(Type.Array(Type.String())),
  limit: Type.Optional(Type.Number()),
  lines: Type.Optional(Type.Number({ description: "action:log trailing display rows (default 10; 0 pages raw bytes)." })),
  tail_lines: Type.Optional(Type.Number({ description: "Deprecated alias for lines." })),
  verbose: Type.Optional(Type.Boolean()),
  raw: Type.Optional(Type.Boolean()),
  ...HistoryField,
  ...CursorFields,
});

const WaitForOperationsParams = Type.Object({
  task_ids: Type.Array(Type.String({ minLength: 1, maxLength: 128 }), {
    minItems: 1,
    maxItems: 100,
    description: "Durable local task ids owned by this session. Every listed operation must reach a terminal outcome.",
  }),
  continuation_note: Type.String({
    minLength: 1,
    maxLength: 2_000,
    description: "The next reasoning step after the result. This cannot change tools, model, role, permissions or authorization.",
  }),
}, {
  additionalProperties: false,
  description: "Register an all-settled durable wait on owned background operations. Returns immediately; the parent stays responsive and is notified when every dependency is terminal. A final answer that says you are waiting is not a registration.",
});

const TerminalRevisionSchema = Type.Object({
  operation_id: Type.String({ minLength: 1, maxLength: 200 }),
  task_id: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
  revision: Type.Integer({ minimum: 1 }),
}, { additionalProperties: false });

const AcknowledgeParams = Type.Object({
  wait_id: Type.String({ minLength: 1, maxLength: 200 }),
  generation: Type.Integer({ minimum: 1 }),
  terminal_revisions: Type.Union([
    Type.Array(TerminalRevisionSchema, { minItems: 1, maxItems: 100 }),
    Type.Record(Type.String(), Type.Integer({ minimum: 1 })),
  ], { description: "The exact terminal revisions that were read. An object maps operation_id (or task_id) to revision." }),
  disposition: Type.Union([Type.Literal("continue"), Type.Literal("blocked"), Type.Literal("assignment-complete")]),
  note: Type.String({ maxLength: 4_000, description: "What the evidence means for the next step. This does not complete a Goal or assignment by itself." }),
}, {
  additionalProperties: false,
  description: "Interpret the exact terminal evidence of a wait and consume that generation. Requires a prior status/log read of each revision. Acknowledging does not complete the assignment.",
});

const WaitCancelParams = Type.Object({
  wait_id: Type.String({ minLength: 1, maxLength: 200 }),
  generation: Type.Integer({ minimum: 1 }),
  reason: Type.String({ minLength: 1, maxLength: 1_024 }),
}, {
  additionalProperties: false,
  description: "Cancel one durable wait generation. This detaches observation ownership; it does not stop the background task. Stopping the task is a separate explicit action.",
});

const WaitListParams = Type.Object({
  pending_only: Type.Optional(Type.Boolean({ description: "Only generations that can still accept a result. Default false lists consumed and cancelled history too." })),
}, { additionalProperties: false, description: "List durable operation waits owned by the current session and workspace." });


const BACKGROUND_ORCHESTRATION_GUIDELINES = [
  "Follow the Harness execution policy when scheduling independent background operations; subagent delegation mode does not require background commands to run serially.",
  "Use background tasks for genuinely long-running processes or repeated checks. Run short commands in the foreground.",
  "When a structured plan is active, keep it as the coordinator ledger: launch relevant background work early, continue unblocked foreground work without polling, and update the plan after inspecting each terminal result or failure.",
  "Do not treat launch as completion of the parent milestone; relevant background work must be terminal, inspected, and integrated before verification or completion.",
];

function hasSshSessionId(ssh: unknown): ssh is { session_id: unknown } {
  return ssh !== null && typeof ssh === "object" && Object.hasOwn(ssh, "session_id");
}

function readSshSessionId(ssh: unknown): string | undefined {
  if (!hasSshSessionId(ssh)) return;
  if (typeof ssh.session_id !== "string" || !ssh.session_id.trim() || ssh.session_id.includes("\0")) {
    throw new Error("ssh.session_id must be a non-empty string without NUL bytes.");
  }
  const override = Object.keys(ssh).find(key => key !== "session_id");
  if (override !== undefined) throw new Error(`ssh.session_id cannot be combined with ssh.${override}.`);
  return ssh.session_id;
}

function assertSshSessionRuntime(runtime: ToolRuntime, origin: BackgroundTaskCallbackOrigin): asserts runtime is ToolRuntime & Pick<BackgroundTaskRuntime, "rebindTask"> {
  if (typeof runtime.rebindTask !== "function") throw new Error("This Background Tasks runtime does not support ssh.session_id.");
  if (!origin.sessionId || !origin.cwd) throw new Error("ssh.session_id requires the owning Pi session and workspace.");
}

function validateSshSessionLaunch(params: Record<string, unknown>, kind: "spawn" | "watch"): string | undefined {
  const sessionId = readSshSessionId(params.ssh);
  if (sessionId === undefined) return;
  if (kind === "spawn" && (params.remote as { session?: unknown } | undefined)?.session === "direct") {
    throw new Error("ssh.session_id spawn requires remote tmux. Omit remote.session or set it to tmux.");
  }
  return sessionId;
}

function validateBatchSshSessions(params: SpawnBatchParams): boolean {
  const shared = params.shared;
  readSshSessionId(shared?.ssh);
  let usesSession = false;
  // A job replaces the shared ssh and remote objects as a whole, as in spawnTaskBatch.
  const jobs = Array.isArray(params.jobs) ? params.jobs : [];
  for (const [index, job] of jobs.entries()) {
    try {
      const sessionId = validateSshSessionLaunch({ ssh: job?.ssh === undefined ? shared?.ssh : job.ssh,
        remote: job?.remote === undefined ? shared?.remote : job.remote }, "spawn");
      usesSession ||= sessionId !== undefined;
    } catch (error) {
      throw new Error(`Invalid batch job ${index + 1}: ${readableError(error)}`);
    }
  }
  return usesSession;
}

function rejectSshSessionSelector(params: Record<string, unknown>): void {
  if (hasSshSessionId(params.ssh)) throw new Error("ssh.session_id is only supported for spawning, watching, or rebinding a background task.");
}

// Existing clients and the Server hash the complete published schema. The extra
// selector and rebind action only exist in the foreground that owns the login.
const wireSchemas = new WeakMap<object, object>();
export function backgroundWireSchema(parameters: object) {
  return wireSchemas.get(parameters) ?? parameters;
}

function publishedParameters(name: string, parameters: object) {
  const ssh = Type.Optional(PublishedSshSchema);
  switch (name) {
    case "bg_task_spawn": return Type.Object({ ...SpawnParams.properties, ssh });
    case "bg_task_watch": return Type.Object({ ...WatchParams.properties, ssh });
    case "bg_task": return Type.Object({ ...ActionParams.properties, ssh,
      action: Type.Union(ActionParams.properties.action.anyOf.filter(item => item.const !== "rebind")) });
    case "bg_task_spawn_batch": {
      const { shared, jobs } = BatchParams.properties;
      return { ...BatchParams, properties: { ...BatchParams.properties,
        shared: { ...shared, properties: { ...shared.properties, ssh: PublishedSshSchema } },
        jobs: { ...jobs, items: { ...jobs.items, properties: { ...jobs.items.properties, ssh: PublishedSshSchema } } },
      } };
    }
    default: return parameters;
  }
}

export function registerTools(pi: ExtensionAPI, runtime?: ToolRuntime, refreshNavigator = refreshBackgroundTasksNavigator, options: { resumeLocal?: boolean; directLocal?: (id: string) => boolean; foregroundSsh?: boolean } = {}): void {
  let activeSession: BackgroundTaskCallbackOrigin | undefined;
  const getActiveSession = () => activeSession;
  const schemas = new Map<string, object>();
  const register: ExtensionAPI["registerTool"] = (definition) => {
    // A reload must not share schema identity with the previous registration.
    const wire = publishedParameters(definition.name, definition.parameters);
    const parameters = { ...(options.foregroundSsh ? definition.parameters : wire) } as typeof definition.parameters;
    let description = definition.description;
    if (options.foregroundSsh && wire !== definition.parameters) {
      wireSchemas.set(parameters, wire);
      description += " To reuse a live login pass ssh:{session_id} alone from ssh_session open. Omit remote.workdir for the channel's initial directory. Managed jobs require remote tmux.";
      if (definition.name === "bg_task") description += " Use action:rebind with the original task id and ssh:{session_id} after reconnecting.";
    }
    schemas.set(definition.name, parameters);
    pi.registerTool({ ...definition, parameters, description });
  };
  advertiseBackgroundAdapter(pi, schemas, options.directLocal);

  pi.on("session_start", async (_event, ctx) => {
    setCallbackBatchContext(pi, ctx);
    activeSession = getCallbackOrigin(ctx);
    if (options.resumeLocal !== false) {
      const { resumeRunningTask } = runtime ?? await import("./runtime.js");
      const { runTaskMaintenance } = await import("./maintenance.js");
      for (const meta of listMetasForOrigin(activeSession)) {
        if (meta.status === "running" || (meta.callback !== false && !meta.callbackSentAt && !meta.callbackSuppressedAt)) {
          resumeRunningTask(pi, meta, getActiveSession);
        }
      }
      runTaskMaintenance({ activeOrigin: activeSession });
    }
  });
  pi.on("agent_start", (_event, ctx) => {
    setCallbackBatchContext(pi, ctx);
    getCallbackBatcher(pi).setForegroundRunning(true);
  });
  pi.on("session_tree", (_event, ctx) => { setCallbackBatchContext(pi, ctx); });
  pi.on("agent_end", () => { getCallbackBatcher(pi).setForegroundRunning(false); });
  pi.on("agent_settled", (_event, ctx) => {
    getCallbackBatcher(pi).setForegroundRunning(false);
    setCallbackBatchContext(pi, ctx);
  });
  pi.on("tool_execution_start", (event) => { getCallbackBatcher(pi).toolStarted(event.toolCallId); });
  pi.on("tool_execution_end", async (event) => { await getCallbackBatcher(pi).toolEnded(event.toolCallId); });
  if (options.resumeLocal !== false) pi.on("session_before_switch", () => {
    activeSession = undefined;
    cancelCallbackBatch(pi);
  });
  pi.on("session_shutdown", () => {
    activeSession = undefined;
    cancelCallbackBatch(pi);
  });

  register({
    name: "bg_task_spawn",
    label: "BG Spawn",
    description: "Start a long-running background process and return immediately with its task id. For remote work, prefer structured ssh: pass ssh:{host,user} and put the remote command in command; spawn defaults to a remote tmux session with durable local logs and real remote stop. For short synchronous remote commands that should return output now, use remote_bash from pi-better-ssh. If tmux is missing, the preset attempts to install tmux non-interactively and fails closed with operator guidance when setup cannot proceed. Explicit remote.session=direct skips tmux, but direct mode has weaker stop semantics and may leave the remote process running. Pass require_successful_steps:true for a chained shell command whose earlier failing steps must not be masked by a later command's exit 0: it runs under bash errexit and ends at the first unhandled failing step. Never wait or poll in the foreground.",
    promptGuidelines: BACKGROUND_ORCHESTRATION_GUIDELINES,
    parameters: SpawnParams,
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const origin = getCallbackOrigin(ctx);
      activeSession = origin;
      const sessionId = validateSshSessionLaunch(params, "spawn");
      if (sessionId !== undefined || directRegistry.getStore()) {
        const selected = runtime ?? await import("./runtime.js");
        if (sessionId !== undefined) assertSshSessionRuntime(selected, origin);
        return receiptedSpawn(pi, params, ctx, origin, getActiveSession, selected, refreshNavigator);
      }
      let receipt: DurableLaunch | undefined;
      const durable = await durableLaunchText(pi, "process", params, ctx, launch => { receipt = launch; });
      if (durable !== undefined) {
        refreshNavigator(ctx);
        return toolResult(durable, launchReceipt(receipt));
      }
      const { spawnTask } = runtime ?? await import("./runtime.js");
      const launched = reportLaunch(() => spawnTask(pi, params, ctx.cwd, origin, getActiveSession));
      refreshNavigator(ctx);
      return toolResult(launched);
    },
  });

  register({
    name: "bg_task_spawn_batch",
    label: "BG Spawn Batch",
    description: "Start up to 100 independent background processes at once and return immediately with a batch id, one task id per launched job, and any job that was refused. Each job is a normal background task with its own process, log, and metadata, and records the batch id and batch name. Every job is preflighted first, so one invalid job refuses the batch before any process starts. Never wait or poll in the foreground; inspect, log, or stop each task by its id.",
    promptGuidelines: BACKGROUND_ORCHESTRATION_GUIDELINES,
    parameters: BatchParams,
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const origin = getCallbackOrigin(ctx);
      activeSession = origin;
      const usesSession = validateBatchSshSessions(params);
      const selected = usesSession ? runtime ?? await import("./runtime.js") : runtime;
      if (usesSession && selected) assertSshSessionRuntime(selected, origin);
      const { formatBatchLaunch, spawnTaskBatch } = await import("./batch.js");
      const launched = spawnTaskBatch(pi, params, ctx.cwd, origin, getActiveSession, {}, selected);
      refreshNavigator(ctx);
      return toolResult({ text: formatBatchLaunch(launched), isError: launched.launched.length === 0 && launched.failed.length > 0 }, launched);
    },
  });

  register({
    name: "bg_task_watch",
    label: "BG Watch",
    description: `Poll a command in the background until success_when, failure_when, or timeout matches. For remote work, prefer structured ssh: pass ssh:{host,user} and provide the remote command in command; each interval opens a direct one-shot SSH poll without tmux installation. For short synchronous remote commands that should return output now, use remote_bash from pi-better-ssh. Returns its task id once the first check finishes. ${WATCH_CHECK_GUIDANCE} Default timeout 900 seconds; pass timeout_seconds:0 to use the 24-hour maximum.`,
    promptGuidelines: BACKGROUND_ORCHESTRATION_GUIDELINES,
    parameters: WatchParams,
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const origin = getCallbackOrigin(ctx);
      activeSession = origin;
      const sessionId = validateSshSessionLaunch(params, "watch");
      if (sessionId !== undefined || directRegistry.getStore()) {
        const selected = runtime ?? await import("./runtime.js");
        if (sessionId !== undefined) assertSshSessionRuntime(selected, origin);
        return receiptedWatch(pi, params, ctx, origin, getActiveSession, selected, refreshNavigator, signal);
      }
      let receipt: DurableLaunch | undefined;
      const durable = await durableLaunchText(pi, "watch", params, ctx, launch => { receipt = launch; });
      if (durable !== undefined) {
        refreshNavigator(ctx);
        return toolResult(durable, launchReceipt(receipt));
      }
      const launched = await launchWatchOutcome(pi, params, ctx.cwd, origin, getActiveSession, FIRST_WATCH_CHECK_WAIT_MS, signal, runtime);
      refreshNavigator(ctx);
      return toolResult(launched);
    },
  });

  register({
    name: "bg_task_list",
    label: "BG List",
    description: "List durable background tasks as compact rows under a 1 KiB UTF-8 budget (10 entries default), newest first. Current-session only unless all:true. Nonblocking. Pass the returned nextCursor as cursor to page further (every task is reachable), or statusCursor to get a small no-change response or failure-only updates; a higher limit/max_bytes gives a larger explicit page.",
    parameters: ListParams,
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      rejectSshSessionSelector(params);
      activeSession = getCallbackOrigin(ctx);
      return text(await durableAwareList(pi, params, activeSession, ctx));
    },
  });

  register({
    name: "bg_task_status",
    label: "BG Status",
    description: "Inspect one background task. Default output is a compact model-facing summary (1 KiB UTF-8) with matched condition, exit/signal, stop error, and failure counts before progress. Current-session only unless all:true; unknown ownership is a gap, not missing or healthy. Pass verbose:true only when full raw metadata is explicitly needed. Environment values are omitted. A raw log nextCursor passed as cursor continues the raw log page; an incidentCursor pages incidents that need action; history:true lists failure history too. After a terminal callback, call this first and call bg_task_log only if the summary is insufficient.",
    parameters: StatusParams,
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      rejectSshSessionSelector(params);
      const origin = getCallbackOrigin(ctx);
      activeSession = origin;
      const durable = await durableStatusText(pi, params.id, ctx, params);
      if (durable !== undefined) return text(durable);
      return text(taskStatus(pi, params.id, params, statusOptions(params, origin)));
    },
  });

  register({
    name: "bg_task_log",
    label: "BG Log",
    description: "Read a background task log. Default output is a compact 10-line terminal-aware tail for model ingestion (1 KiB UTF-8). Current-session only unless all:true. Pass lines for a bounded tail (tail_lines is a deprecated alias); lines:0 pages the retained raw log from the oldest retained offset (16 KiB pages, 64 KiB hard cap) with a caller-owned cursor. Capture and retention loss are disclosed; this is not a full-history archive. Nonblocking.",
    parameters: LogParams,
    renderResult(result: unknown, options: unknown, theme: unknown) {
      return renderBackgroundTaskLogDisplay(result, options, theme);
    },
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      rejectSshSessionSelector(params);
      const origin = getCallbackOrigin(ctx);
      activeSession = origin;
      const durable = await durableLogText(pi, params.id, params, ctx);
      if (durable !== undefined) return text(durable);
      return logText(params.id, logOptions(params, origin));
    },
  });

  register({
    name: "bg_task_stop",
    label: "BG Stop",
    description: "Cancel a watcher or terminate a background task. A managed SSH task requires its original Pi session and workspace. For other tasks, all:true can override the current-session scope. For a tmux-backed SSH task, stop kills its remote tmux session before marking it cancelled. Direct SSH stop only tears down the local client and may leave the remote process running.",
    parameters: Type.Object({ ...IdParams.properties, request_id: Type.Optional(Type.String({ description: "Stable cancellation request identity. Reuse this value after a disconnect." })) }),
    async execute(toolCallId, params, _signal, _onUpdate, ctx) {
      rejectSshSessionSelector(params);
      const origin = getCallbackOrigin(ctx);
      activeSession = origin;
      const durable = await durableStopText(pi, params.id, ctx, params.request_id ?? toolCallId);
      if (durable !== undefined) {
        refreshNavigator(ctx);
        return text(durable);
      }
      const result = await formatStop(pi, params.id, ctx, getActiveSession, statusOptions(params, origin), runtime ?? await import("./runtime.js"));
      refreshNavigator(ctx);
      return text(result);
    },
  });

  register({
    name: "bg_task",
    label: "BG Task",
    description: "Action wrapper for background tasks: spawn, watch, list, status, log, stop, or clear. For remote work, prefer structured ssh: pass ssh:{host,user} and provide the remote command in command. For action:spawn, require_successful_steps:true runs a chained shell command under bash errexit so it ends at its first unhandled failing step instead of only reporting its last command's exit. For short synchronous remote commands that should return output now, use remote_bash from pi-better-ssh. SSH spawn defaults to durable tmux; SSH watches use direct one-shot polls without tmux installation; remote.session=direct is a weaker-stop spawn escape hatch. Spawn returns immediately; do not poll in foreground. For action:watch: " + WATCH_CHECK_GUIDANCE + " For action:status, default compact output and use verbose:true only for full metadata. For action:log, default compact tail and use lines:0 to page retained raw bytes. Standalone tools and these wrappers share the same output assembler. List/status/log default to the current session; pass all:true to override. Stop and clear change only current-session tasks: clear dismisses every owned terminal task, or one task with id (all:true allows another session's task by id).",
    promptGuidelines: BACKGROUND_ORCHESTRATION_GUIDELINES,
    parameters: ActionParams,
    renderResult(result: unknown, options: unknown, theme: unknown) {
      return renderBackgroundTaskLogDisplay(result, options, theme);
    },
    async execute(toolCallId, params, signal, _onUpdate, ctx) {
      const origin = getCallbackOrigin(ctx);
      activeSession = origin;
      const selected = runtime ?? await import("./runtime.js");
      switch (params.action) {
        case "rebind": {
          if (typeof params.id !== "string" || !params.id.trim()) throw new Error("rebind requires a background task id.");
          const sessionId = readSshSessionId(params.ssh);
          if (sessionId === undefined) throw new Error("rebind requires ssh:{session_id}.");
          if (Object.keys(params).some(key => key !== "action" && key !== "id" && key !== "ssh")) {
            throw new Error("rebind accepts only action, id, and ssh:{session_id}.");
          }
          assertSshSessionRuntime(selected, origin);
          signal?.throwIfAborted();
          const meta = await selected.rebindTask(pi, params.id, sessionId, ctx, getActiveSession);
          refreshNavigator(ctx);
          return text(formatStatus(meta, scopeOptions(origin)), { id: meta.id });
        }
        case "spawn":
          if (validateSshSessionLaunch(params, "spawn") !== undefined) {
            assertSshSessionRuntime(selected, origin);
            return receiptedSpawn(pi, params, ctx, origin, getActiveSession, selected, refreshNavigator);
          }
          break;
        case "watch":
          if (validateSshSessionLaunch(params, "watch") !== undefined) {
            assertSshSessionRuntime(selected, origin);
            if (!params.success_when) throw new Error("watch requires success_when.");
            return receiptedWatch(pi, { ...params, success_when: params.success_when }, ctx, origin, getActiveSession, selected, refreshNavigator, signal);
          }
          break;
        default:
          rejectSshSessionSelector(params);
      }
      return actionText(pi, { ...params, request_id: params.request_id ?? toolCallId }, ctx, origin, getActiveSession, signal, selected, refreshNavigator);
    },
  });

  register({
    name: "bg_status",
    label: "BG Status",
    description: "Action wrapper for inspecting background tasks: list, status, log, stop, or clear. Nonblocking. Status is compact by default; log returns a compact tail by default. Use verbose:true or lines:0 only for explicit full-data recovery. Shares the same output assembler as the standalone tools. Current-session default; pass all:true to override. Stop and clear change only current-session tasks (clear with id and all:true for another session's task).",
    parameters: StatusActionParams,
    renderResult(result: unknown, options: unknown, theme: unknown) {
      return renderBackgroundTaskLogDisplay(result, options, theme);
    },
    async execute(toolCallId, params, _signal, _onUpdate, ctx) {
      rejectSshSessionSelector(params);
      activeSession = getCallbackOrigin(ctx);
      return actionText(pi, { ...params, request_id: params.request_id ?? toolCallId }, ctx, activeSession, getActiveSession, undefined, runtime ?? await import("./runtime.js"), refreshNavigator);
    },
  });

  register({
    name: "wait_for_operations",
    label: "Wait for Operations",
    description: "Register an all-settled durable wait on background operations owned by this session and return immediately. The parent stays responsive; a completion notification arrives when every listed operation is terminal. Reading the status/log and acknowledging the exact revisions is required before the wait is consumed. This never enqueues, merges, pushes, or resumes a model by itself.",
    promptGuidelines: [
      "Call wait_for_operations when no independent work remains; a final answer that says you are waiting is not a registration.",
      "After a settled wait, inspect bg_task_status and bg_task_log, then acknowledge_operation_result with the exact revisions.",
    ],
    parameters: WaitForOperationsParams,
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const host = getObservedWaitHost(pi);
      if (!host?.available) {
        return text((await import("./observed-waits.js")).observedWaitServiceUnavailableReason(pi)
          ?? "Observed waits are unavailable in this session; inspect tasks directly and continue without a durable wait.");
      }
      try {
        const wait = host.usesServerResults
          ? await host.superviseParentWait(ctx, params.task_ids, params.continuation_note)
          : host.waitForParent(ctx, params.task_ids, params.continuation_note);
        return text((await import("./observed-waits.js")).formatWaitView(wait), wait);
      } catch (error) {
        return text(`Wait was not registered: ${readableError(error)}`);
      }
    },
  });

  register({
    name: "acknowledge_operation_result",
    label: "Acknowledge Operation Result",
    description: "Consume one ready wait generation after interpreting its exact terminal evidence. Requires a prior bg_task_status or bg_task_log read of every listed revision. The disposition (continue, blocked, assignment-complete) is recorded against the evidence; it does not complete a Goal or assignment by itself.",
    parameters: AcknowledgeParams,
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const host = getObservedWaitHost(pi);
      if (!host?.available) {
        return text((await import("./observed-waits.js")).observedWaitServiceUnavailableReason(pi)
          ?? "Observed waits are unavailable in this session; no wait was consumed.");
      }
      try {
        const ack = host.acknowledgeForParent(ctx, {
          waitId: params.wait_id,
          generation: params.generation,
          terminalRevisions: params.terminal_revisions,
          disposition: params.disposition,
          note: params.note,
        });
        return text(`Acknowledged ${ack.waitId} generation ${ack.generation} as ${ack.disposition}; phase ${ack.phase}. Released ${ack.releasedPinIds.length} evidence pin(s).`, ack);
      } catch (error) {
        return text(`Wait was not acknowledged: ${readableError(error)}`);
      }
    },
  });

  register({
    name: "bg_task_wait_cancel",
    label: "BG Wait Cancel",
    description: "Cancel one durable wait generation owned by this session. This detaches observation ownership and voids unconsumed deliveries; it does not stop the background task. Stop the task separately with bg_task_stop when that is the intent.",
    parameters: WaitCancelParams,
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const host = getObservedWaitHost(pi);
      if (!host?.available) return text("Observed waits are unavailable; no wait was cancelled.");
      try {
        const wait = host.cancelWaitForParent(ctx, params.wait_id, params.generation, params.reason);
        return text(`Cancelled ${wait.waitId} generation ${wait.generation}. The operation itself was not stopped.`, wait);
      } catch (error) {
        return text(`Wait was not cancelled: ${readableError(error)}`);
      }
    },
  });

  register({
    name: "bg_task_wait_list",
    label: "BG Wait List",
    description: "List durable waits owned by the current session and workspace. Compact rows; consumed and cancelled generations are included unless pending_only is true.",
    parameters: WaitListParams,
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const host = getObservedWaitHost(pi);
      if (!host?.available) return text("Observed waits are unavailable in this session.");
      try {
        const waits = host.listWaitsForParent(ctx, { pendingOnly: params.pending_only === true });
        if (waits.length === 0) return text("No durable waits for this session.");
        const { formatWaitView } = await import("./observed-waits.js");
        return text(waits.map((wait: WaitView) => formatWaitView(wait)).join("\n\n"), waits);
      } catch (error) {
        return text(`Waits could not be listed: ${readableError(error)}`);
      }
    },
  });

  registerDeliveryObserver(pi, {
    launch: async (params, ctx) => {
      const host = getObservedWaitHost(pi);
      if (!host?.available) {
        throw new Error("Durable observed waits are unavailable; refusing to launch an unsupervised delivery watcher.");
      }
      const launched = await host.launchParent({
        kind: "process",
        params: params as unknown as Record<string, unknown>,
        ctx,
      });
      return { id: launched.id };
    },
    wait: (taskIds, note, ctx) => {
      const host = getObservedWaitHost(pi);
      if (!host?.available) {
        throw new Error("Durable observed waits are unavailable; the delivery wait was not registered.");
      }
      return host.waitForParent(ctx, taskIds, note);
    },
  });
}

type LaunchTextResult = { text: string; isError?: boolean };

export function text(textValue: string, details?: unknown) {
  return { content: [{ type: "text" as const, text: textValue }], details };
}

function toolResult(result: LaunchTextResult, details?: unknown) {
  return result.isError
    ? { ...text(result.text, details), isError: true as const }
    : text(result.text, details);
}

function receiptedSpawn(pi: ExtensionAPI, params: SpawnTaskParams, ctx: ExtensionContext, origin: BackgroundTaskCallbackOrigin,
  getActiveSession: () => BackgroundTaskCallbackOrigin | undefined, runtime: ToolRuntime, refreshNavigator: typeof refreshBackgroundTasksNavigator) {
  const meta = runtime.spawnTask(pi, params, ctx.cwd, origin, getActiveSession);
  refreshNavigator(ctx);
  return text(formatLaunch(meta), { id: meta.id });
}

async function receiptedWatch(pi: ExtensionAPI, params: WatchTaskParams, ctx: ExtensionContext, origin: BackgroundTaskCallbackOrigin,
  getActiveSession: () => BackgroundTaskCallbackOrigin | undefined, runtime: ToolRuntime, refreshNavigator: typeof refreshBackgroundTasksNavigator, signal?: AbortSignal) {
  const meta = runtime.startWatchTask(pi, params, ctx.cwd, origin, getActiveSession);
  const outcome = await runtime.awaitFirstWatchCheck(meta.id, FIRST_WATCH_CHECK_WAIT_MS, signal);
  const latest = readMeta(meta.id) ?? meta;
  refreshNavigator(ctx);
  return text(formatLaunch(latest, outcome), { id: meta.id });
}

function launchReceipt(launch?: DurableLaunch) {
  return launch ? { id: launch.id, operationId: launch.operationId, kind: launch.kind,
    owner: launch.owner, started: launch.started, claimed: launch.claimed } : undefined;
}

/** Requested byte budget: canonical `max_bytes`, else the deprecated `maxBytes` alias (#321). */
function requestedMaxBytes(params: Record<string, unknown>): number | undefined {
  const value = readOutputControls(params).maxBytes;
  return typeof value === "number" ? value : undefined;
}

function statusOptions(params: Record<string, unknown>, origin?: BackgroundTaskCallbackOrigin): OutputOptions {
  return {
    verbose: params.verbose === true,
    history: params.history === true,
    cursor: typeof params.cursor === "string" ? params.cursor : undefined,
    maxBytes: requestedMaxBytes(params),
    all: params.all === true,
    ...scopeOptions(origin),
  };
}

function taskStatus(pi: ExtensionAPI, id: string, params: Record<string, unknown>, options: OutputOptions): string {
  const inspection = inspectMeta(id);
  const enriched: OutputOptions = { ...options };
  const kind = cursorKind(options.cursor);
  if (params.diagnostics === true && !options.history && (!kind || kind === "s" || kind === "t") &&
      inspection.meta && classifyOwnership(inspection.meta, options) === "allow") {
    enriched.processDiagnostics = inspectTaskProcess(inspection.meta, backgroundProcessDiagnosticsAccess(pi));
    // Fresh samples bypass status suppression, not raw or incident pagination.
    if (kind === "s") enriched.cursor = undefined;
  }
  return formatStatus(inspection, enriched);
}

function logOptions(params: Record<string, unknown>, origin?: BackgroundTaskCallbackOrigin): OutputOptions {
  // Canonical `lines`, else the deprecated `tail_lines` alias (#321).
  const lines = readOutputControls(params).lines;
  return {
    tailLines: typeof lines === "number" ? lines : undefined,
    raw: params.raw === true,
    cursor: typeof params.cursor === "string" ? params.cursor : undefined,
    maxBytes: requestedMaxBytes(params),
    all: params.all === true,
    ...scopeOptions(origin),
  };
}

function listOptions(params: Record<string, unknown>, origin?: BackgroundTaskCallbackOrigin): OutputOptions {
  return {
    statuses: params.status as string[] | undefined,
    limit: typeof params.limit === "number" ? params.limit : undefined,
    cursor: typeof params.cursor === "string" ? params.cursor : undefined,
    maxBytes: requestedMaxBytes(params),
    all: params.all === true,
    ...scopeOptions(origin),
  };
}

/** Combine one indexed Managed page with the owning foreground's in-memory Direct rows. */
export async function mixedBackgroundList(pi: ExtensionAPI, params: Record<string, unknown>, ctx: ExtensionContext,
  direct: DirectBackgroundFrontend, signal?: AbortSignal, directOnly = false) {
  const options = listOptions(params, getCallbackOrigin(ctx));
  const records = selectDirectListRecords(direct.records(), options);
  if (directOnly) return text(formatList(options, { records: [] }, { records, read: direct.read }));
  if (!records.length) return undefined;
  const snapshot = await backgroundObservation(pi, ctx, true, options.all, {
    limit: listEntryLimit(options.limit), statuses: options.statuses, cursor: options.cursor,
  }, { timeoutMs: 60_000, signal });
  signal?.throwIfAborted();
  const index = snapshot.backgroundIndex;
  if (snapshot.status !== "ready" || !index?.page?.resource) {
    throw new Error(snapshot.reason ?? "Background history is unavailable for the combined list");
  }
  return text(formatList(options, index, { records, read: direct.read }));
}

async function actionText(
  pi: ExtensionAPI,
  params: Record<string, unknown>,
  ctx: ExtensionContext,
  callbackOrigin: BackgroundTaskCallbackOrigin,
  getActiveSession: () => BackgroundTaskCallbackOrigin | undefined,
  signal: AbortSignal | undefined,
  runtime: ToolRuntime,
  refreshNavigator: typeof refreshBackgroundTasksNavigator,
) {
  if (params.action === "log" && params.id) {
    const durable = await durableLogText(pi, String(params.id), params, ctx);
    if (durable !== undefined) return text(durable);
    return logText(String(params.id), logOptions(params, callbackOrigin));
  }
  let receipt: DurableLaunch | undefined;
  return toolResult(await runAction(pi, params, ctx, callbackOrigin, getActiveSession, signal, runtime, refreshNavigator,
    launch => { receipt = launch; }), launchReceipt(receipt));
}

async function runAction(
  pi: ExtensionAPI,
  params: Record<string, unknown>,
  ctx: ExtensionContext,
  callbackOrigin: BackgroundTaskCallbackOrigin,
  getActiveSession: () => BackgroundTaskCallbackOrigin | undefined,
  signal: AbortSignal | undefined,
  runtime: ToolRuntime,
  refreshNavigator: typeof refreshBackgroundTasksNavigator,
  onLaunch?: (launch: DurableLaunch) => void,
): Promise<LaunchTextResult> {
  const { spawnTask } = runtime;
  const withNavigatorRefresh = (ctx: ExtensionContext, result: string | LaunchTextResult): LaunchTextResult => {
    refreshNavigator(ctx);
    return typeof result === "string" ? { text: result } : result;
  };
  switch (params.action) {
    case "spawn": {
      const durable = await durableLaunchText(pi, "process", params, ctx, onLaunch);
      if (durable !== undefined) return withNavigatorRefresh(ctx, durable);
      return withNavigatorRefresh(ctx, reportLaunch(() => spawnTask(pi, params, ctx.cwd, callbackOrigin, getActiveSession)));
    }
    case "watch": {
      if (!params.success_when) return { text: "Invalid parameters: watch requires success_when." };
      const durable = await durableLaunchText(pi, "watch", params, ctx, onLaunch);
      if (durable !== undefined) return withNavigatorRefresh(ctx, durable);
      return withNavigatorRefresh(ctx, await launchWatchOutcome(pi, params as unknown as WatchTaskParams, ctx.cwd, callbackOrigin, getActiveSession, FIRST_WATCH_CHECK_WAIT_MS, signal, runtime));
    }
    case "list":
      return { text: await durableAwareList(pi, params, callbackOrigin, ctx) };
    case "status": {
      if (!params.id) return { text: "Invalid parameters: status requires id." };
      const durable = await durableStatusText(pi, String(params.id), ctx, params);
      if (durable !== undefined) return { text: durable };
      return { text: taskStatus(pi, String(params.id), params, statusOptions(params, callbackOrigin)) };
    }
    case "log": {
      if (!params.id) return { text: "Invalid parameters: log requires id." };
      const durable = await durableLogText(pi, String(params.id), params, ctx);
      if (durable !== undefined) return { text: durable };
      return { text: formatLog(String(params.id), logOptions(params, callbackOrigin)) };
    }
    case "stop": {
      if (!params.id) return { text: "Invalid parameters: stop requires id." };
      const durable = await durableStopText(pi, String(params.id), ctx, typeof params.request_id === "string" ? params.request_id : undefined);
      if (durable !== undefined) return withNavigatorRefresh(ctx, durable);
      return withNavigatorRefresh(ctx, await formatStop(pi, String(params.id), ctx, getActiveSession, statusOptions(params, callbackOrigin), runtime));
    }
    case "clear": {
      if (directRegistry.getStore()) return withNavigatorRefresh(ctx, formatClear(params, statusOptions(params, callbackOrigin)));
      const host = getObservedWaitHost(pi);
      await host?.refreshManagedResults();
      const durableId = typeof params.id === "string" && params.id && host?.isDurableTask(params.id) === true;
      if (durableId) {
        return withNavigatorRefresh(ctx, dismissDurableForClear(pi, params, callbackOrigin)
          ?? `Durable operation ${String(params.id)} was not dismissed.`);
      }
      const legacy = formatClear(params, statusOptions(params, callbackOrigin));
      const durable = dismissDurableForClear(pi, params, callbackOrigin);
      return withNavigatorRefresh(ctx, durable === undefined ? legacy : `${legacy}\n${durable}`);
    }
    default:
      return { text: `Unknown action: ${String(params.action)}` };
  }
}

/** Ordinary lists reuse retained activity; explicit filtered/paged lists open history. */
async function durableAwareList(
  pi: ExtensionAPI,
  params: Record<string, unknown>,
  origin: BackgroundTaskCallbackOrigin | undefined,
  ctx: ExtensionContext,
): Promise<string> {
  const options = listOptions(params, origin);
  if (directRegistry.getStore()) return formatList(options);
  const history = backgroundListNeedsHistory(params);
  const snapshot = origin && !unavailableSessionOrigins.has(origin) ? await backgroundObservation(pi, ctx, history, params.all === true,
    { limit: options.limit, statuses: options.statuses, cursor: options.cursor }) : undefined;
  if (snapshot && snapshot.status !== "ready") throw new Error(snapshot.reason ?? "Background activity is unverified");
  if (snapshot) return formatObservedList(options, snapshot);
  const legacy = formatList(options);
  const host = getObservedWaitHost(pi);
  if ((!snapshot && !host?.available) || !origin || typeof params.cursor === "string") return legacy;
  const wanted = Array.isArray(params.status) && params.status.length > 0
    ? new Set(params.status.filter((status): status is string => typeof status === "string"))
    : undefined;
  const limit = Math.max(1, Math.min(Math.floor(typeof params.limit === "number" ? params.limit : 10), 100));
  const durable = (snapshot ? snapshot.rows.filter((row: any) => row.meta.durable).map((row: any) => row.meta) as import("./observed-waits.js").DurableTaskProjection[] : host?.listDurableTasks(origin) ?? [])
    .filter((task) => !wanted || (task.active ? wanted.has("running") : wanted.has(task.status)))
    .slice(0, limit);
  if (durable.length === 0) return legacy;
  const rows = durable.map((task) => {
    const elapsed = Math.max(0, Math.round(((task.endedAt ?? Date.now()) - task.startedAt) / 1000));
    const label = task.name ? `${task.name} · ` : "";
    const command = (task.command ?? task.argv?.join(" ") ?? "").replace(/\s+/g, " ").trim();
    const exit = task.exitCode !== null ? ` exit=${task.exitCode}` : "";
    const waits = task.waits.length ? ` waits=${task.waits.length}` : "";
    return `  ${task.id}  ${task.status}  ${task.kind}  ${elapsed}s  ${label}${command}${exit}${waits}`.slice(0, 500);
  });
  return [
    `durable background operations (supervised, current session): ${durable.length}`,
    ...rows,
    "Inspect with bg_task_status/bg_task_log; stop with bg_task_stop; dismiss a terminal operation with clear.",
    legacy,
  ].join("\n");
}

/** Dismiss matching terminal durable operations without touching the legacy registry. */
function dismissDurableForClear(
  pi: ExtensionAPI,
  params: Record<string, unknown>,
  origin: BackgroundTaskCallbackOrigin | undefined,
): string | undefined {
  const host = getObservedWaitHost(pi);
  if (!host?.available || !origin) return undefined;
  const id = typeof params.id === "string" && params.id ? params.id : undefined;
  if (id) {
    if (!host.isDurableTask(id)) return undefined;
    const task = host.readDurableTask(origin, id);
    if (!task) return `Durable operation ${id} belongs to another session; it was not dismissed.`;
    const dismissed = host.dismissDurableTask(origin, id);
    if (!dismissed && !task.terminal) return `Durable operation ${id} is ${task.status}; stop it before dismissing it.`;
    return dismissed
      ? `Dismissed durable operation ${id}. Its terminal evidence remains available through bg_task_status and bg_task_log.`
      : `Durable operation ${id} was not dismissed.`;
  }
  const terminal = host.listDurableTasks(origin, { fresh: true }).filter((task) => task.terminal);
  let dismissed = 0;
  for (const task of terminal) if (host.dismissDurableTask(origin, task.id)) dismissed += 1;
  return dismissed > 0
    ? `Dismissed ${dismissed} terminal durable operation${dismissed === 1 ? "" : "s"}.`
    : undefined;
}

function readableError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Route a local launch through the durable supervisor when the observed-waits
 * host is installed. `undefined` means "use the legacy task route": remote/SSH
 * work, an extension without the durable host, or a session not yet activated.
 * A failed activation is never permission to start a second legacy command.
 * Admission and sandboxing happen inside the host, through the
 * same `resolve*SandboxPlan` helpers the legacy route uses.
 */
async function durableLaunchText(
  pi: ExtensionAPI,
  kind: DurableTaskKind,
  params: Record<string, unknown>,
  ctx: ExtensionContext,
  onLaunch?: (launch: DurableLaunch) => void,
): Promise<LaunchTextResult | undefined> {
  if (directRegistry.getStore()) return undefined;
  const host = getObservedWaitHost(pi);
  if (!host || params.ssh || !host.available && !host.hasActivated) return undefined;
  try {
    const launched = await host.launchParent({ kind, params, ctx });
    onLaunch?.(launched);
    return { text: host.formatLaunch(launched) };
  } catch (error) {
    if (error instanceof ForegroundSandboxBlockedError) return { text: error.message, isError: true };
    throw error;
  }
}

async function durableStatusText(pi: ExtensionAPI, id: string, ctx: ExtensionContext, params: Record<string, unknown>): Promise<string | undefined> {
  if (directRegistry.getStore()) return undefined;
  const host = getObservedWaitHost(pi);
  if (!host || !host.isDurableTask(id)) return undefined;
  try {
    const view = await host.settledStatusForParent(ctx, id);
    if (params.verbose === true || cursorKind(typeof params.cursor === "string" ? params.cursor : undefined) === "t") {
      const origin = { cwd: ctx.cwd, sessionId: ctx.sessionManager.getSessionId() };
      const task = host.readDurableTask(origin, id);
      if (!task) return `Background task ${id} is outside the current session scope.`;
      const meta = {
        ...task, kind: task.kind === "watch" ? "command_watch" : "process", status: view.status,
        argv: task.argv ? [...task.argv] : undefined,
        logPath: task.logPaths.stdout, callbackOrigin: origin,
        lastExitCode: view.exitCode, result: task.terminal ? { exitCode: view.exitCode, signal: view.signal } : undefined,
      };
      return formatDurableStatusMetadata(meta, statusOptions(params, origin));
    }
    return host.formatStatus(view);
  } catch (error) {
    return readableError(error);
  }
}

async function durableLogText(
  pi: ExtensionAPI,
  id: string,
  params: Record<string, unknown>,
  ctx: ExtensionContext,
): Promise<string | undefined> {
  if (directRegistry.getStore()) return undefined;
  const host = getObservedWaitHost(pi);
  if (!host || !host.isDurableTask(id)) return undefined;
  try {
    await host.settledStatusForParent(ctx, id);
    const requested = typeof params.lines === "number" ? params.lines
      : typeof params.tail_lines === "number" ? params.tail_lines : 40;
    // `lines: 0` means the retained raw log on the legacy route; the durable
    // store keeps the bounded tails, so show a wider tail instead of an empty page.
    const lines = requested === 0 ? 200 : Math.max(1, Math.floor(requested));
    return host.formatLog(host.logForParent(ctx, id, { lines }));
  } catch (error) {
    return readableError(error);
  }
}

async function durableStopText(pi: ExtensionAPI, id: string, ctx: ExtensionContext, requestId?: string): Promise<string | undefined> {
  if (directRegistry.getStore()) return undefined;
  const host = getObservedWaitHost(pi);
  if (!host || !host.isDurableTask(id)) return undefined;
  try {
    const status = host.formatStatus(await host.stopForParent(ctx, id, requestId));
    return requestId ? `Cancellation request: ${requestId}\n${status}` : status;
  } catch (error) {
    return readableError(error);
  }
}

/**
 * Report a launch, or why the foreground sandbox refused it.
 *
 * A blocked launch is returned with `isError: true` so the caller sees a loud
 * failure: the task was never started, and nothing about it is retried unconfined.
 */
function reportLaunch(launch: () => BackgroundTaskMeta): LaunchTextResult {
  try {
    return { text: formatLaunch(launch()) };
  } catch (error) {
    if (error instanceof ForegroundSandboxBlockedError) return { text: error.message, isError: true };
    throw error;
  }
}

async function launchWatchOutcome(
  pi: ExtensionAPI,
  params: WatchTaskParams,
  cwd: string,
  callbackOrigin: BackgroundTaskCallbackOrigin | undefined,
  getActiveSession: () => BackgroundTaskCallbackOrigin | undefined,
  waitMs = FIRST_WATCH_CHECK_WAIT_MS,
  signal?: AbortSignal,
  runtime?: ToolRuntime,
): Promise<LaunchTextResult> {
  const { startWatchTask, awaitFirstWatchCheck } = runtime ?? await import("./runtime.js");
  let meta: BackgroundTaskMeta;
  try {
    meta = startWatchTask(pi, params, cwd, callbackOrigin, getActiveSession);
  } catch (error) {
    if (error instanceof ForegroundSandboxBlockedError) return { text: error.message, isError: true };
    throw error;
  }
  // Esc (the tool's abort signal) ends the wait at once; the watch itself keeps running.
  const outcome = await awaitFirstWatchCheck(meta.id, waitMs, signal);
  const latest = readMeta(meta.id) ?? meta;
  if (outcome && !("pending" in outcome && isTerminalStatus(latest.status))) return { text: formatLaunch(latest, outcome) };
  return { text: formatLaunch(latest) };
}

/**
 * Start a watch and wait, bounded by `waitMs`, for its first check, so the launch result
 * shows what the check really prints (#359). Local and SSH watches share this path.
 */
export async function launchWatch(
  pi: ExtensionAPI,
  params: WatchTaskParams,
  cwd: string,
  callbackOrigin: BackgroundTaskCallbackOrigin | undefined,
  getActiveSession: () => BackgroundTaskCallbackOrigin | undefined,
  waitMs = FIRST_WATCH_CHECK_WAIT_MS,
  signal?: AbortSignal,
  runtime?: ToolRuntime,
): Promise<string> {
  return (await launchWatchOutcome(pi, params, cwd, callbackOrigin, getActiveSession, waitMs, signal, runtime)).text;
}

/** Origins whose session identity could not be read (the host threw). */
const unavailableSessionOrigins = new WeakSet<BackgroundTaskCallbackOrigin>();

function getCallbackOrigin(ctx: ExtensionContext | undefined): BackgroundTaskCallbackOrigin {
  let sessionId: string | undefined;
  let unavailable = false;
  try {
    sessionId = ctx?.sessionManager?.getSessionId();
  } catch {
    sessionId = undefined;
    unavailable = true;
  }
  const origin: BackgroundTaskCallbackOrigin = { cwd: ctx?.cwd ?? "", sessionId,
    branchId: ctx?.sessionManager?.getLeafId?.() ?? null };
  if (unavailable) unavailableSessionOrigins.add(origin);
  return origin;
}

function scopeOptions(origin?: BackgroundTaskCallbackOrigin): Pick<OutputOptions, "origin" | "sessionUnavailable"> {
  return {
    origin,
    ...(origin && unavailableSessionOrigins.has(origin) ? { sessionUnavailable: true } : {}),
  };
}

function logText(id: string, options: OutputOptions) {
  const body = formatLog(id, options);
  if (!inspectMeta(id).meta) return text(body);
  return text(body, buildBackgroundTaskLogDisplayDetails(body));
}

export function buildBackgroundTaskLogDisplayDetails(body: string) {
  const fullLines = String(body ?? "").split(/\r?\n/);
  const head = fullLines[0] || "bg_task_log";
  const rest = fullLines.slice(1);
  const compactLines = nonEmptyPreviewLines(rest);
  return {
    kind: "background-task-log-display",
    head,
    fullLineCount: fullLines.length,
    compactLines,
    foldedLineCount: Math.max(0, rest.length - compactLines.length),
  };
}

export function renderBackgroundTaskLogDisplay(result: unknown, options: unknown = {}, theme: unknown = {}) {
  const fullText = resultTextContent(result);
  const details = ((result as { details?: unknown })?.details as ReturnType<typeof buildBackgroundTaskLogDisplayDetails> | undefined);
  if (!details || details.kind !== "background-task-log-display") return renderLines(fullText.split(/\r?\n/));
  const expanded = (options as { expanded?: boolean })?.expanded === true;
  const meta = `${details.fullLineCount} lines`;

  if (expanded) {
    return renderLines([
      `${themed(theme, "accent", "bg_task_log")} ${themed(theme, "dim", `· ${meta}`)}`,
      themed(theme, "dim", "Full displayed log. Click or collapse to fold."),
      "",
      ...fullText.split(/\r?\n/),
    ], "wrap");
  }

  const folded = details.foldedLineCount > 0
    ? themed(theme, "dim", `Folded ${details.foldedLineCount} display lines. Click or expand for the requested log payload.`)
    : themed(theme, "dim", "Compact log. Expand for full display if needed.");
  return renderLines([
    `${themed(theme, "accent", "bg_task_log")} ${themed(theme, "dim", `· ${meta}`)}`,
    details.head,
    "",
    themed(theme, "dim", "preview"),
    ...details.compactLines,
    folded,
  ]);
}

function resultTextContent(result: unknown): string {
  const content = (result as { content?: Array<{ text?: string }> })?.content;
  if (Array.isArray(content)) return content.map((part) => part.text ?? "").join("\n");
  return String(result ?? "");
}

function nonEmptyPreviewLines(lines: string[]): string[] {
  const nonEmpty = lines.filter((line) => line.trim().length > 0).slice(0, 8);
  return nonEmpty.length ? nonEmpty : lines.slice(0, 3);
}

function themed(theme: unknown, color: string, value: string): string {
  const fg = (theme as { fg?: (color: string, text: string) => string })?.fg;
  return typeof fg === "function" ? fg(color, value) : value;
}

function renderLines(lines: string[], mode: "truncate" | "wrap" = "truncate") {
  return {
    render(width: number = 80) {
      return mode === "wrap"
        ? lines.flatMap((line) => wrapLineToVisibleWidth(line, width))
        : lines.map((line) => truncateToVisibleWidth(line, width));
    },
    invalidate() { /* stateless */ },
  };
}

/**
 * Split one display line into rows of at most `width` terminal columns.
 *
 * Measures columns rather than characters: a CJK grapheme or emoji occupies two,
 * so counting characters emitted rows wider than the width Pi asked for. Pi
 * asserts every rendered line fits the terminal and exits the process when one
 * does not, which turned any log holding double-width text into a crash that
 * replayed on resume, because the tool result stays in session history.
 */
function wrapLineToVisibleWidth(line: string, width: number): string[] {
  const str = String(line ?? "");
  const max = Math.max(1, Number(width) || 80);
  if (piVisibleWidth(str) <= max) return [str];
  const wrapped = piWrapTextWithAnsi(str, max);
  return (wrapped.length > 0 ? wrapped : [str]).map((row) => fitToVisibleWidth(row, max));
}

function truncateToVisibleWidth(value: string, width: number): string {
  const max = Math.max(0, Math.floor(width || 0));
  return fitToVisibleWidth(String(value ?? ""), max);
}

/** Last resort for anything a wrap missed: never return a line wider than `max`. */
function fitToVisibleWidth(value: string, max: number): string {
  const str = String(value ?? "");
  const limit = Math.max(0, Math.floor(max || 0));
  if (piVisibleWidth(str) <= limit) return str;
  return piTruncateToWidth(str, limit, "");
}

async function formatStop(
  pi: ExtensionAPI,
  id: string,
  _ctx: ExtensionContext,
  getActiveSession?: () => BackgroundTaskCallbackOrigin | undefined,
  options: OutputOptions = {},
  runtime?: Pick<BackgroundTaskRuntime, "stopTask">,
): Promise<string> {
  const { stopTask } = runtime ?? await import("./runtime.js");
  const existing = inspectMeta(id);
  if (!existing.meta && !existing.found) return formatStopResult(existing, options);
  if (!existing.meta) return formatMissingTask(existing, options);
  const managed = existing.meta.remote?.managed !== undefined;
  const ownership = classifyOwnership(existing.meta, managed ? { ...options, all: false } : options);
  if (managed && (!options.origin?.sessionId || ownership !== "allow")) {
    return `Only the original Pi session and workspace can stop managed SSH task ${id}.`;
  }
  if (ownership !== "allow") return formatMutationRefusal(id, ownership, "stop", options);
  const meta = await stopTask(pi, id, getActiveSession);
  if (!meta) return formatStopResult({ id, found: existing.found, readable: false, error: existing.error }, options);
  return formatStopResult({ id: meta.id, meta, found: true, readable: true }, options);
}

/**
 * Dismiss terminal tasks with the same ownership rule as reads (#322). Bulk
 * clear never crosses the current session scope (stricter than reads, which
 * accept all:true for a list); clear with an id honours all:true like a read
 * by id. Tasks whose ownership cannot be verified are counted, not dismissed.
 */
function formatClear(params: Record<string, unknown>, options: OutputOptions): string {
  if (typeof params.id === "string" && params.id) return formatClearById(params.id, options);
  const statuses = params.status as string[] | undefined;
  const wanted = statuses && statuses.length > 0 ? new Set(statuses) : undefined;
  const statusLabel = wanted ? ` matching ${Array.from(wanted).join(",")}` : "";
  const origin = options.origin;
  if (!origin || options.sessionUnavailable) {
    return "Dismissed 0 terminal background tasks: the current session identity is unavailable, so no task's ownership can be verified. Clear one task with id and all:true.";
  }
  const scoped: OutputOptions = { ...options, all: false };
  const now = Date.now();
  let cleared = 0;
  let unverified = 0;
  for (const meta of listMetasForOrigin(origin)) {
    if (meta.dismissedAt !== undefined) continue;
    if (!isTerminalStatus(meta.status)) continue;
    if (wanted && !wanted.has(meta.status)) continue;
    if (classifyOwnership(meta, scoped) !== "allow") {
      unverified += 1;
      continue;
    }
    meta.dismissedAt = now;
    writeMeta(meta);
    cleared += 1;
  }
  const skipped = unverified
    ? ` ${unverified} terminal task${unverified === 1 ? "" : "s"} with unverifiable ownership ${unverified === 1 ? "was" : "were"} not dismissed; clear one with id and all:true.`
    : "";
  return `Dismissed ${cleared} terminal background task${cleared === 1 ? "" : "s"}${statusLabel}.${skipped}`;
}

function formatClearById(id: string, options: OutputOptions): string {
  const inspection = inspectMeta(id);
  if (!inspection.meta) return formatMissingTask(inspection, options);
  const meta = inspection.meta;
  const ownership = classifyOwnership(meta, options);
  if (ownership !== "allow") return formatMutationRefusal(id, ownership, "clear", options);
  if (!isTerminalStatus(meta.status)) return `Background task ${id} is ${meta.status}; only terminal tasks can be dismissed. Stop it first.`;
  if (meta.dismissedAt !== undefined) return `Background task ${id} was already dismissed.`;
  meta.dismissedAt = Date.now();
  writeMeta(meta);
  return `Dismissed terminal background task ${id} (${meta.status}).`;
}
