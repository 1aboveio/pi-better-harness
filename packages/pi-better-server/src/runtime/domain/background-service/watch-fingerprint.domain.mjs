// Generated fixed launch domain from packages/pi-better-background-tasks/src/watch-fingerprint.ts. Do not edit directly.
import { createHash } from "node:crypto";
export const WATCH_FINGERPRINT_VERSION = "v1";
const TERMINAL_ESCAPE = /\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b\[[0-?]*[ -/]*[@-~]/g;
function settledTerminalText(text) {
    return text
        .replace(TERMINAL_ESCAPE, "")
        .split("\n")
        .map((line) => {
        const body = line.endsWith("\r") ? line.slice(0, -1) : line;
        return (body.split("\r").at(-1) ?? "").replace(/[ \t]+$/, "");
    })
        .join("\n")
        .replace(/\n+$/, "");
}
function canonicalJsonText(value) {
    if (Array.isArray(value))
        return `[${value.map(canonicalJsonText).join(",")}]`;
    if (value && typeof value === "object") {
        const record = value;
        const entries = Object.keys(record).sort()
            .map((key) => `${JSON.stringify(key)}:${canonicalJsonText(record[key])}`);
        return `{${entries.join(",")}}`;
    }
    return JSON.stringify(value) ?? "null";
}
function canonicalWatchStdout(stdout) {
    const settled = settledTerminalText(stdout);
    try {
        return `json:${canonicalJsonText(JSON.parse(settled))}`;
    }
    catch {
        return `text:${settled}`;
    }
}
export function watchOutcomeFingerprint(result) {
    const reported = result.error;
    const error = typeof reported === "string" ? settledTerminalText(reported) : null;
    const payload = JSON.stringify([
        result.exitCode,
        result.signal ?? null,
        result.timedOut === true,
        error,
        canonicalWatchStdout(result.stdout),
        settledTerminalText(result.stderr),
    ]);
    return `${WATCH_FINGERPRINT_VERSION}:${createHash("sha256").update(payload).digest("hex")}`;
}
