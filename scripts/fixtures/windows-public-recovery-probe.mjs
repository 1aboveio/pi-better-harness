import { existsSync, writeSync } from "node:fs";
import { join } from "node:path";

export function diagnosticKinds(text) {
  const patterns = {
    "offline-cache-miss": /offline cache miss/i,
    "startup-timeout": /startup (?:timed out|exceeded)/i,
    "windows-path-refusal": /untrusted Allow|no usable Windows runtime root|unsafe Windows/i,
    "owner-missing": /ENOENT[^\n]*daemon-owner/i,
    "owner-ambiguous": /ambiguous owner/i,
    "access-denied": /EACCES|EPERM|access (?:is )?denied/i,
    "socket-refused": /ECONNREFUSED/i,
    "capability-mismatch": /capability-mismatch/i,
    "daemon-listening": /listening (?:at|on)/i,
    "daemon-shutdown": /\b(?:shutdown|SIGTERM)\b/i,
  };
  return Object.keys(patterns).filter(kind => patterns[kind].test(text));
}

export default function recoveryProbe(pi) {
  pi.on("tool_execution_end", event => {
    if (event.toolName !== "subagent_result" || !event.isError) return;
    let status;
    pi.events.emit("harness-runtime-mode:request-v1", {
      reply(value) { if (value.component === "subagents") status = value; },
    });
    const managed = status?.backends.managed.availability;
    const failure = managed?.failure;
    // The decision can contain paths and error text. Export only diagnostic categories.
    writeSync(2, JSON.stringify({ check: "windows-offline-startup-decision", pid: process.pid,
      observed: Boolean(status), mode: status?.effectiveMode, backend: status?.backend,
      managed: managed?.status, stage: failure?.stage, reason: failure?.reason,
      ownerPresentAtResult: existsSync(join(process.env.PI_CODING_AGENT_DIR, "server", "daemon-owner")),
      kinds: diagnosticKinds(failure?.message ?? "") }) + "\n");
  });
}
