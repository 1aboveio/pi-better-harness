// Generated fixed launch domain from packages/pi-better-subagents/child-steer.ts. Do not edit directly.
import { readFileSync, renameSync, writeFileSync } from "node:fs";
export const STEER_FILE_ENV = "PI_SUBAGENT_STEER_FILE";
const POLL_MS = 2_000;
export function steerReceiptPath(requestPath) {
    return `${requestPath}.delivered`;
}
export function readSteerReceipt(requestPath) {
    try {
        const value = JSON.parse(readFileSync(steerReceiptPath(requestPath), "utf8"));
        return typeof value?.id === "string" && typeof value.at === "number" && Number.isFinite(value.at) ? { id: value.id, at: value.at } : undefined;
    }
    catch {
        return undefined;
    }
}
export function readSteerRequest(path) {
    try {
        const value = JSON.parse(readFileSync(path, "utf8"));
        return typeof value?.id === "string" && typeof value.text === "string" && value.text.trim() !== ""
            ? { id: value.id, text: value.text }
            : undefined;
    }
    catch {
        return undefined;
    }
}
export default function childSteer(pi) {
    const path = process.env[STEER_FILE_ENV];
    if (!path)
        return;
    const delivered = new Set();
    const queued = new Map();
    let timer;
    let isIdle;
    const check = () => {
        const request = readSteerRequest(path);
        if (!request || delivered.has(request.id))
            return;
        try {
            if (isIdle?.() === true)
                return;
        }
        catch {
            return;
        }
        delivered.add(request.id);
        try {
            queued.set(request.text, request.id);
            pi.sendUserMessage(request.text, { deliverAs: "steer" });
        }
        catch {
            queued.delete(request.text);
            delivered.delete(request.id);
        }
    };
    pi.on("message_end", (event) => {
        const message = event?.message;
        if (message?.role !== "user" || queued.size === 0)
            return;
        const content = message.content;
        const text = typeof content === "string" ? content
            : Array.isArray(content) ? content.filter((part) => part?.type === "text").map((part) => part.text).join("\n") : "";
        const id = queued.get(text);
        if (id === undefined)
            return;
        queued.delete(text);
        try {
            const receipt = steerReceiptPath(path);
            writeFileSync(`${receipt}.tmp`, JSON.stringify({ id, at: Date.now() }));
            renameSync(`${receipt}.tmp`, receipt);
        }
        catch { }
    });
    pi.on("session_start", (_event, ctx) => {
        isIdle = typeof ctx?.isIdle === "function" ? () => ctx.isIdle() : undefined;
        if (timer)
            clearInterval(timer);
        timer = setInterval(check, POLL_MS);
        timer.unref?.();
    });
    pi.on("session_shutdown", () => {
        if (timer)
            clearInterval(timer);
        timer = undefined;
    });
}
