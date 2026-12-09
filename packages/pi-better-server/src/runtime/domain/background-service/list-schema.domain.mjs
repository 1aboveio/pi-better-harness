// Generated fixed launch domain from packages/pi-better-background-tasks/src/list-schema.ts. Do not edit directly.
import { Type } from "typebox";
export const CursorFields = {
    cursor: Type.Optional(Type.String({ description: "Caller-owned continuation cursor from a previous page. Replay returns the same page or a no-change/failure-only notice; nextCursor continues. Independent callers do not consume each other. Cursors are bound to the selected session scope." })),
    max_bytes: Type.Optional(Type.Number({ description: "Optional UTF-8 byte budget. Defaults: status/log/list 1 KiB, raw evidence 16 KiB. Larger explicit pages are allowed up to the shared hard cap (status 2 KiB, log/list 4 KiB, raw 64 KiB). Hard caps are OUTPUT_BUDGET_MAX_BYTES." })),
    maxBytes: Type.Optional(Type.Number({ description: "Deprecated alias for max_bytes. max_bytes wins when both are given." })),
    all: Type.Optional(Type.Boolean({ description: "Inspect, list, stop, or clear-by-id tasks across every session. Default false is current-session only. Unknown ownership is reported as a gap, never as missing or healthy; stop and clear refuse tasks outside the current session." })),
};
export const ListParams = Type.Object({
    status: Type.Optional(Type.Array(Type.String({ description: "Statuses to include." }))),
    limit: Type.Optional(Type.Number({ description: "Maximum tasks to show. Default 10, max 100." })),
    ...CursorFields,
});
export function isDefaultBackgroundList(tool, params) {
    return tool === "bg_task_list" && !!params && typeof params === "object" && !Array.isArray(params) && !Object.keys(params).length;
}
