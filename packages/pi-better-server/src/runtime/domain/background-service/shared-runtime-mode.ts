// Generated from packages/harness-settings/runtime-mode.ts. Do not edit directly.
export const EXECUTION_MODES = ["auto", "managed", "direct"] as const;
export const EXECUTION_OVERRIDES = ["inherit", ...EXECUTION_MODES] as const;
export type ExecutionMode = typeof EXECUTION_MODES[number];
export type ExecutionOverride = typeof EXECUTION_OVERRIDES[number];
export type RuntimeComponent = "subagents" | "backgroundTasks";
export type RuntimeBackend = "managed" | "direct";

export interface ResolvedRuntimeMode {
  requestedMode: ExecutionOverride;
  effectiveMode: ExecutionMode;
  source: "component" | "global" | "default";
}

export function isExecutionMode(value: unknown): value is ExecutionMode {
  return EXECUTION_MODES.some(mode => mode === value);
}

export function isExecutionOverride(value: unknown): value is ExecutionOverride {
  return value === "inherit" || isExecutionMode(value);
}

export function resolveRuntimeMode(global: unknown, override: unknown): ResolvedRuntimeMode {
  if (isExecutionMode(override)) return { requestedMode: override, effectiveMode: override, source: "component" };
  if (isExecutionMode(global)) return { requestedMode: "inherit", effectiveMode: global, source: "global" };
  return { requestedMode: "inherit", effectiveMode: "auto", source: "default" };
}

export type RuntimeFailureReason = "infrastructure-unavailable" | "policy-refused" | "unsafe-trust-boundary"
  | "cancelled" | "unsupported-capability" | "outcome-unknown";

export interface RuntimeFailure {
  reason: RuntimeFailureReason;
  stage: string;
  message: string;
  // Evidence for the entire submission, including every item in a batch.
  admission: "not-submitted" | "confirmed-not-admitted" | "unknown" | "partial" | "admitted";
}

/** Use only at the canonical installer call, before the caller creates an admission grant. */
export function managedStartupFailure(error: unknown): RuntimeFailure | undefined {
  if (!(error instanceof Error)) return;
  const startup = error as Error & { code?: string; phase?: unknown };
  if (startup.code === "MANAGED_STARTUP_UNAVAILABLE" && typeof startup.phase === "string" && startup.phase) {
    return { reason: "infrastructure-unavailable", stage: startup.phase, message: error.message, admission: "not-submitted" };
  }
}

export type RuntimeAvailability = { status: "untested" | "available" } | { status: "unavailable"; failure: RuntimeFailure };

export interface RuntimeModeStatus extends ResolvedRuntimeMode {
  version: 1;
  component: RuntimeComponent;
  backends: Record<RuntimeBackend, { supported: boolean; availability: RuntimeAvailability }>;
  backend?: RuntimeBackend;
  fallback?: RuntimeFailure;
}

export const RUNTIME_MODE_STATUS_REQUEST = "harness-runtime-mode:request-v1";
export interface RuntimeModeStatusRequest {
  reply(status: RuntimeModeStatus): void;
}

export function canFallbackToDirect(input: {
  mode: ExecutionMode;
  managedFailure: RuntimeFailure;
  supportsDirect: boolean;
  directPreflight: "passed" | "denied" | "untested";
  cancelled: boolean;
}): boolean {
  const { mode, managedFailure, supportsDirect, directPreflight, cancelled } = input;
  return mode === "auto" && !cancelled && supportsDirect && directPreflight === "passed"
    && managedFailure.reason === "infrastructure-unavailable"
    && (managedFailure.admission === "not-submitted" || managedFailure.admission === "confirmed-not-admitted");
}
