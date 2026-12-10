// Generated fixed launch domain from packages/pi-better-sandbox/status.ts. Do not edit directly.
import { basename } from "node:path";
const plain = (_tone, text) => text;
export function footerTone(status) {
    if (status.state === "enabled")
        return "accent";
    if (status.state === "inactive")
        return status.backend === undefined ? "warning" : "accent";
    if (status.state === "unavailable")
        return "warning";
    return "error";
}
export function formatFooterStatus(status, paint = plain) {
    const tone = footerTone(status);
    if (status.state === "enabled" && status.writableRoot !== undefined) {
        return paint(tone, `sandbox · on · ${basename(status.writableRoot)}`);
    }
    if (status.state === "inactive") {
        return paint(tone, status.backend === undefined ? "sandbox · inactive" : "sandbox · available");
    }
    if (status.state === "disabled")
        return paint(tone, "sandbox · OFF");
    if (status.state === "unavailable")
        return paint(tone, "sandbox · UNAVAILABLE");
    return paint(tone, "sandbox · FAILED");
}
export function formatSandboxReport(status) {
    const lines = [
        `Foreground sandbox: ${status.state.toUpperCase()}`,
        `  ${status.reason}`,
        "",
        `Project root:  ${status.projectRoot ?? "(not captured yet)"}`,
        `Writable root: ${status.writableRoot ?? "(none while not enabled)"}`,
        `Reads:         ${status.readPolicy}${status.readPolicy === "unrestricted" ? " (every filesystem path)" : " (selected file permissions)"}`,
        `Network:       ${status.networkPolicy}`,
        `Platform:      ${status.platform}`,
        `Backend:       ${status.backend ?? "(none resolved)"}`,
        `Executable:    ${status.executable ?? "(none resolved)"}`,
        "Write-denied paths:",
    ];
    if (status.denyWrite.length === 0)
        lines.push("  (none)");
    else
        for (const path of status.denyWrite)
            lines.push(`  ${path}`);
    lines.push("", "Confined: run_application, the built-in bash, write, and edit tools, and user-entered ! / !! commands.", "Not confined: pi's own process, pi.exec calls, and unrelated extension code.");
    return lines.join("\n");
}
