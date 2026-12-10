// Generated fixed launch domain from packages/pi-better-background-tasks/src/shared-operation-coordinator/src/validate.ts. Do not edit directly.
import { isAbsolute } from "node:path";
import { StoreError } from "./errors.domain.mjs";
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:@/+-]{0,199}$/;
const ID_LIMITS = {
    operationId: 200,
    taskId: 200,
    launchToken: 200,
    sessionId: 200,
    branchId: 200,
    goalId: 200,
    waitId: 200,
    claimId: 200,
    claimToken: 200,
    eventId: 200,
    attemptId: 200,
    checkpointId: 200,
    writerLeaseId: 200,
    hostId: 200,
    runnerId: 200,
    processStartToken: 200,
    ownerId: 200,
    reservedCheckpointId: 200,
};
const TEXT_LIMITS = {
    workspace: 1024,
    ref: 1024,
    continuationNote: 8192,
    note: 8192,
    reason: 1024,
    summary: 2048,
    observerField: 200,
    authorityRef: 512,
    intentRef: 200,
};
const OWNER_KINDS = ["parent-session", "worker-conversation"];
const EVIDENCE_KINDS = [
    "terminal-record",
    "log",
    "summary",
    "artifact",
];
const IDENTIFIER_FIELD = /^[A-Za-z][A-Za-z0-9._-]*$/;
const SECRET_PATTERNS = [
    { label: "a private key block", pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
    { label: "a bearer token", pattern: /\bbearer\s+[A-Za-z0-9._~+/=-]{8,}/i },
    { label: "a provider api key", pattern: /\b(?:sk|pk|rk|ghp|gho|ghs|ghu|xox[abp])[-_][A-Za-z0-9_-]{12,}/ },
    { label: "an AWS access key id", pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
    { label: "a JSON web token", pattern: /\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\./ },
    {
        label: "an environment assignment",
        pattern: /(?:^|[\s;,(])(?:[A-Za-z0-9]+[_-])*(?:SECRET|TOKEN|PASSWORD|PASSWD|PASSPHRASE|CREDENTIALS?|API[_-]?KEY|ACCESS[_-]?KEY|PRIVATE[_-]?KEY|AUTH[_-]?KEY|SIGNING[_-]?KEY|ENCRYPTION[_-]?KEY)(?:[_-][A-Za-z0-9]+)*\s*[=:]\s*\S+/i,
    },
    {
        label: "a credential file path",
        pattern: /(?:^|[\s"'(])(?:\.ssh\/id_[a-z0-9]+|\.aws\/credentials|\.netrc|\.npmrc|id_rsa\b)/i,
    },
];
function fail(field, detail) {
    throw new StoreError("validation", `Invalid ${field}: ${detail}`);
}
function assertPlainString(field, value, max, multiline = false) {
    if (typeof value !== "string")
        fail(field, "must be a string");
    if (value.length === 0)
        fail(field, "must not be empty");
    if (value.length > max)
        fail(field, `must be at most ${max} characters`);
    const controls = multiline ? /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/ : /[\u0000-\u001f\u007f]/;
    if (controls.test(value))
        fail(field, multiline ? "must not contain control characters" : "must be a single line without control characters");
    for (const { label, pattern } of SECRET_PATTERNS) {
        if (pattern.test(value))
            fail(field, `must not contain ${label}`);
    }
    return value;
}
export function requireText(field, value, max) {
    return assertPlainString(field, value, max).trim();
}
export function requireMessageText(field, value, max) {
    const text = assertPlainString(field, value, max, true);
    if (!text.trim())
        fail(field, "must not be blank");
    if (/[\uD800-\uDFFF]/u.test(text))
        fail(field, "must be well-formed Unicode");
    return text;
}
export function optionalText(field, value, max) {
    if (value === undefined || value === null)
        return null;
    if (typeof value !== "string")
        fail(field, "must be a string");
    if (value.trim() === "")
        return null;
    return assertPlainString(field, value, max).trim();
}
export function requireId(field, value) {
    if (typeof value !== "string")
        fail(field, "must be a string");
    if (!ID_PATTERN.test(value)) {
        fail(field, "must start with a letter or digit and contain only letters, digits, and . _ : @ / + -");
    }
    const max = ID_LIMITS[field] ?? 200;
    if (value.length > max)
        fail(field, `must be at most ${max} characters`);
    for (const { label, pattern } of SECRET_PATTERNS) {
        if (pattern.test(value))
            fail(field, `must not contain ${label}`);
    }
    return value;
}
export function requirePath(field, value) {
    if (typeof value !== "string")
        fail(field, "must be a string");
    if (value === ":memory:")
        return value;
    if (value.trim() === "")
        fail(field, "must not be empty");
    if (value.length > 4096)
        fail(field, "must be at most 4096 characters");
    if (/[\u0000-\u001f\u007f]/.test(value))
        fail(field, "must not contain control characters");
    for (const { label, pattern } of SECRET_PATTERNS) {
        if (pattern.test(value))
            fail(field, `must not contain ${label}`);
    }
    return value;
}
export function requireWorkspace(value) {
    const workspace = assertPlainString("owner.workspace", value, TEXT_LIMITS.workspace).trim();
    if (!isAbsolute(workspace))
        fail("owner.workspace", "must be an absolute path");
    return workspace;
}
export function requireOwnerKind(field, value) {
    if (!OWNER_KINDS.includes(value)) {
        fail(field, `must be one of ${OWNER_KINDS.join(", ")}`);
    }
    return value;
}
export function requireEvidenceKind(field, value) {
    if (!EVIDENCE_KINDS.includes(value)) {
        fail(field, `must be one of ${EVIDENCE_KINDS.join(", ")}`);
    }
    return value;
}
export function requireEnum(field, value, allowed) {
    if (!allowed.includes(value))
        fail(field, `must be one of ${allowed.join(", ")}`);
    return value;
}
export function requireCounter(field, value) {
    if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
        fail(field, "must be a non-negative integer");
    }
    return value;
}
export function requireOptionalCounter(field, value) {
    if (value === undefined || value === null)
        return null;
    return requireCounter(field, value);
}
export function requireBoolean(field, value) {
    if (typeof value !== "boolean")
        fail(field, "must be a boolean");
    return value;
}
export function normalizeOwner(field, value) {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
        fail(field, "must be an object");
    }
    const owner = value;
    return {
        kind: requireOwnerKind(`${field}.kind`, owner.kind),
        sessionId: requireId(`${field}.sessionId`, owner.sessionId),
        workspace: requireWorkspace(owner.workspace),
        branchId: owner.branchId === undefined || owner.branchId === null
            ? null
            : requireId(`${field}.branchId`, owner.branchId),
        goalId: owner.goalId === undefined || owner.goalId === null
            ? null
            : requireId(`${field}.goalId`, owner.goalId),
    };
}
export function requireObserver(field, value) {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
        fail(field, "must be an object with kind and version");
    }
    const observer = value;
    const kind = requireText(`${field}.kind`, observer.kind, TEXT_LIMITS.observerField);
    const version = requireText(`${field}.version`, observer.version, TEXT_LIMITS.observerField);
    if (!IDENTIFIER_FIELD.test(kind))
        fail(`${field}.kind`, "must be an identifier");
    return { kind, version };
}
export function ownerKey(owner) {
    return [owner.kind, owner.sessionId, owner.branchId ?? ""].join("\u0000");
}
export function sameOwner(a, b) {
    return a.kind === b.kind
        && a.sessionId === b.sessionId
        && a.workspace === b.workspace
        && (a.branchId ?? null) === (b.branchId ?? null)
        && (a.goalId ?? null) === (b.goalId ?? null);
}
export function describeOwnerDiff(a, b) {
    const fields = ["kind", "sessionId", "workspace", "branchId", "goalId"];
    const differing = fields.filter((field) => (a[field] ?? null) !== (b[field] ?? null));
    return differing.length === 0 ? "none" : differing.join(", ");
}
