// Generated fixed launch domain from packages/pi-better-subagents/native-instruction-recording.mjs. Do not edit directly.
export const nativeInstructionEntry = "pi-better-harness:native-instructions";
const textLimit = 512 * 1024;
// Only system instructions are eligible. Never retain request payloads, headers,
// environment, provider options, or text that contains common credential forms.
const credentials = /-----BEGIN [A-Z ]*PRIVATE KEY-----|\bBearer\s+[\w.+/=-]{12,}|\b(?:sk-[\w-]{16,}|gh[pousr]_[\w]{16,}|AKIA[A-Z0-9]{16})\b/i;
export function registerNativeInstructionRecording(pi) {
    let prior;
    let options;
    let starting = false;
    let reason;
    function restore(ctx) {
        prior = undefined;
        const manager = ctx.sessionManager;
        for (let entry = manager.getLeafEntry(); entry; entry = entry.parentId === null ? undefined : manager.getEntry(entry.parentId)) {
            if (entry.type === "custom" && entry.customType === nativeInstructionEntry) {
                prior = entry.data;
                break;
            }
        }
    }
    function retain(ctx, mode, text, boundary) {
        const leaf = ctx.sessionManager.getLeafEntry();
        const previous = leaf?.type === "custom" && leaf.customType === nativeInstructionEntry ? leaf.data : prior;
        const sameMode = previous?.mode === mode || (mode === "legacy" && previous?.mode === "loaded");
        if (previous?.version === 1 && sameMode && previous.text === text && !previous.gap)
            return;
        let gap;
        if (mode !== "native") {
            if (typeof text !== "string")
                gap = "system-prompt-unavailable";
            else if (Buffer.byteLength(text) > textLimit)
                gap = "system-prompt-limit";
            else if (credentials.test(text))
                gap = "system-prompt-credential";
        }
        if (gap && previous?.version === 1 && previous.mode === mode && previous.gap === gap)
            return;
        const record = { version: 1, mode, boundary, ...(gap ? { gap } : text === undefined ? {} : { text }) };
        pi.appendEntry(nativeInstructionEntry, record);
        prior = record;
    }
    pi.on("session_start", (event, ctx) => {
        reason = event.reason ?? "startup";
        restore(ctx);
        // The loader has already replaced Pi's base prompt. The transcript will
        // not reflect it until a request writes its next system message.
        retain(ctx, "loaded", ctx.getSystemPrompt?.(), reason);
    });
    pi.on("session_tree", (_event, ctx) => {
        reason = "branch";
        restore(ctx);
    });
    pi.on("before_agent_start", event => {
        // Pi 1.x passes the same normalized options to each handler. Inspect the
        // completed chain at agent_start, including later handlers' forced prompts.
        options = event.systemPromptOptions;
        starting = true;
    });
    pi.on("agent_start", (_event, ctx) => {
        if (!starting)
            return;
        starting = false;
        const mode = options?.sections ? (options.forceSystemPrompt === undefined ? "native" : "forced") : "legacy";
        const text = mode === "native" ? undefined : options?.forceSystemPrompt ?? ctx.getSystemPrompt?.();
        options = undefined;
        const boundary = reason ?? "run";
        reason = undefined;
        // Pi persists native section deltas itself. For older Pi and forced
        // projections, keep the actual effective text once per change instead.
        retain(ctx, mode, text, boundary);
    });
}
