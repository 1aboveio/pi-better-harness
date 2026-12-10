// Generated fixed launch domain from packages/pi-better-background-tasks/src/shared-permission-blocker.ts. Do not edit directly.
export const PERMISSION_RESOURCES = Object.freeze([
    "credential-files", "process-inspection", "project-files", "outside-project-files",
    "runtime-control-files", "command-execution", "network-access", "unknown",
]);
const FIELDS = new Set(["version", "kind", "context", "resource", "basis", "operation", "remoteOutcome", "incidentId", "runId", "policySnapshotId"]);
const LOGICAL_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;
const INCIDENT_REFERENCE = /^[A-Za-z0-9][A-Za-z0-9._:|\-]{0,199}$/;
export function isPermissionResource(value) {
    return typeof value === "string" && PERMISSION_RESOURCES.includes(value);
}
export function isPermissionBlocker(value) {
    if (!value || typeof value !== "object" || Array.isArray(value))
        return false;
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null)
        return false;
    if (Reflect.ownKeys(value).some(key => typeof key !== "string" || !FIELDS.has(key)))
        return false;
    const v = value;
    if (v.version !== 1 || v.kind !== "permission-blocker" || !["worker", "foreground"].includes(v.context) ||
        !isPermissionResource(v.resource) || !["policy-refusal", "os-permission-error", "agent-reported"].includes(v.basis) ||
        !["unknown", "not-started"].includes(v.remoteOutcome) ||
        typeof v.operation !== "string" || v.operation.length > 64 || !LOGICAL_ID.test(v.operation))
        return false;
    if (Object.hasOwn(v, "incidentId") && (typeof v.incidentId !== "string" || !INCIDENT_REFERENCE.test(v.incidentId)))
        return false;
    return ["runId", "policySnapshotId"].every(key => !Object.hasOwn(v, key) ||
        (typeof v[key] === "string" && LOGICAL_ID.test(v[key])));
}
export function permissionBlockerKey(blocker) {
    return JSON.stringify([blocker.version, blocker.kind, blocker.context, blocker.resource, blocker.basis,
        blocker.operation, blocker.remoteOutcome, blocker.incidentId ?? null, blocker.runId ?? null, blocker.policySnapshotId ?? null]);
}
