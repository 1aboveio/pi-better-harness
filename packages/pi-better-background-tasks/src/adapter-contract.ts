import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getObservedWaitHost } from "./observed-wait-client.js";
import { inspectMeta } from "./registry.js";

/** Optional-peer contract, mirrored by pi-better-sandbox/background-admission.ts. */
export const BACKGROUND_ADAPTER_REQUEST = "pi-better-background-tasks:adapter-request";
export const BACKGROUND_ADAPTER_VERSION = 1;

type Admission = "local-launch" | "registry";
type Request = {
  version: number;
  name: string;
  input: unknown;
  executionControls?: boolean;
  reply(value: { version: number; parameters: object; admission: Admission; executionControls: 1 }): void;
};

/** The schemas belong to one registerTools invocation, never to a module singleton. */
export function advertiseBackgroundAdapter(pi: ExtensionAPI, schemas: ReadonlyMap<string, object>, directLocal?: (id: string) => boolean): void {
  const unsubscribe = pi.events?.on(BACKGROUND_ADAPTER_REQUEST, (data: unknown) => {
    const request = data as Partial<Request> | undefined;
    if (request?.version !== BACKGROUND_ADAPTER_VERSION || typeof request.name !== "string" ||
        typeof request.reply !== "function") return;
    const parameters = schemas.get(request.name);
    if (!parameters) return;
    const admission = classify(pi, request.name, request.input, directLocal);
    if (admission) request.reply({ version: BACKGROUND_ADAPTER_VERSION, parameters, admission, executionControls: 1 });
  });
  pi.on("session_shutdown", () => { if (typeof unsubscribe === "function") unsubscribe(); });
}

function classify(pi: ExtensionAPI, name: string, input: unknown, directLocal?: (id: string) => boolean): Admission | undefined {
  if (!input || typeof input !== "object" || Array.isArray(input)) return;
  const params = input as Record<string, unknown>;
  let action: unknown;
  switch (name) {
    case "bg_task_spawn": action = "spawn"; break;
    case "bg_task_spawn_batch": {
      // A batch is a local launch only when no job is remote: per-job ssh options
      // are decided by the batch launcher, not in this trusted process.
      const jobs = Array.isArray(params.jobs) ? params.jobs : [];
      const remote = jobs.some((job) => job !== null && typeof job === "object" &&
        Boolean((job as Record<string, unknown>).ssh));
      return remote || (params.shared as { ssh?: unknown } | undefined)?.ssh ? undefined : "local-launch";
    }
    case "bg_task_watch": action = "watch"; break;
    case "bg_task_list": action = "list"; break;
    case "bg_task_status": action = "status"; break;
    case "bg_task_log": action = "log"; break;
    case "bg_task_stop": action = "stop"; break;
    case "bg_task": action = params.action; break;
    case "bg_status":
      if (params.action === "spawn" || params.action === "watch") return;
      action = params.action;
      break;
    default: return;
  }
  if (action === "spawn" || action === "watch") return params.ssh ? undefined : "local-launch";
  if (action === "list" || action === "status" || action === "log" || action === "clear") return "registry";
  if (action !== "stop" || typeof params.id !== "string" || !params.id) return;
  if (directLocal?.(params.id)) return "registry";
  // Never trust caller flags about locality. Missing/corrupt metadata is not proof
  // of a local stop; a remote stop can execute SSH in the trusted Pi process.
  const meta = inspectMeta(params.id).meta;
  if (meta && !meta.ssh && !meta.remote && (meta.kind === "process" || meta.kind === "command_watch")) return "registry";
  // A durable local task has no legacy registry meta. Only the currently active
  // owning session/workspace may admit it as a registry operation; the exact tool
  // source and schema are still verified by the caller before this reply is
  // trusted. A foreign session or worker-owned id stays unauthorized.
  if (getObservedWaitHost(pi)?.ownsDurableTask(params.id) === true) return "registry";
}
