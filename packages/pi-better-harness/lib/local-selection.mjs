// WebSocket framing for the in-process contract in pi-better-ui/PROTOCOL.md.
export const UI_VERSION = "pi-ui/1";
export const ANSWER_BYTES = 16 * 1024;
export const PRESENT_BYTES = 512 * 1024;
export const uiId = value => typeof value === "string" && /^[a-f\d-]{36}$/i.test(value);
export const fits = (frame, limit) => Buffer.byteLength(JSON.stringify(frame)) <= limit;
export const staleSelection = "This selection is no longer available. Check the terminal.";
