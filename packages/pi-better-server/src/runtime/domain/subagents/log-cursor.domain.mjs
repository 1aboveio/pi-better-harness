// Generated fixed launch domain from packages/pi-better-subagents/log-cursor.ts. Do not edit directly.
import { closeSync, openSync, readSync, statSync, fstatSync } from "node:fs";
const HEAD_SAMPLE_BYTES = 256;
export const logReadMetrics = { bytes: 0, reads: 0, parsedEvents: 0, displayFolded: 0, healthFolded: 0 };
let batch;
export function withLogReadBatch(observe) {
    const previous = batch;
    batch = { reads: new Map(), events: new Map(), ranges: new Map() };
    try {
        return observe();
    }
    finally {
        batch = previous;
    }
}
export function parseLogEvent(line) {
    if (batch?.events.has(line))
        return batch.events.get(line);
    const event = JSON.parse(line);
    logReadMetrics.parsedEvents++;
    batch?.events.set(line, event);
    return event;
}
export const DEFAULT_MAX_READ_BYTES = 32 * 1024 * 1024;
function errText(err) {
    return err instanceof Error ? err.message : String(err);
}
function readAt(fd, position, length, path) {
    const buf = Buffer.allocUnsafe(length);
    const ranges = batch?.ranges.get(path) ?? [];
    let filled = 0;
    while (filled < length) {
        const at = position + filled;
        const cached = ranges.find(range => range.start <= at && range.start + range.data.length > at);
        if (cached) {
            const offset = at - cached.start;
            const n = Math.min(length - filled, cached.data.length - offset);
            cached.data.copy(buf, filled, offset, offset + n);
            filled += n;
            continue;
        }
        const next = Math.min(position + length, ...ranges.filter(range => range.start > at).map(range => range.start));
        const n = readSync(fd, buf, filled, next - at, at);
        if (n <= 0)
            break;
        if (batch) {
            ranges.push({ start: at, data: buf.subarray(filled, filled + n) });
            batch.ranges.set(path, ranges);
        }
        filled += n;
        logReadMetrics.bytes += n;
    }
    return filled === length ? buf : buf.subarray(0, filled);
}
function readHead(fd, size, path) {
    const length = Math.min(HEAD_SAMPLE_BYTES, size);
    if (length <= 0)
        return "";
    return readAt(fd, 0, length, path).toString("latin1");
}
function headsAgree(previous, current) {
    const shared = Math.min(previous.length, current.length);
    if (shared === 0)
        return true;
    return previous.slice(0, shared) === current.slice(0, shared);
}
export function readAppendedLines(path, previous, maxBytes = DEFAULT_MAX_READ_BYTES, cumulative = false) {
    const key = JSON.stringify([path, previous, maxBytes, cumulative]);
    const cached = batch?.reads.get(key);
    if (cached)
        return cached;
    const result = readLines(path, previous, maxBytes, cumulative);
    batch?.reads.set(key, result);
    return result;
}
function readLines(path, previous, maxBytes, cumulative) {
    logReadMetrics.reads++;
    const empty = (error) => ({
        lines: [],
        cursor: previous ?? { offset: 0, head: "" },
        totalBytes: 0,
        truncated: false,
        restarted: false,
        error,
    });
    let size;
    try {
        size = statSync(path).size;
    }
    catch (err) {
        return empty(errText(err));
    }
    let fd;
    try {
        fd = openSync(path, "r");
    }
    catch (err) {
        return empty(errText(err));
    }
    try {
        const info = fstatSync(fd);
        size = info.size;
        const generation = `${info.dev}:${info.ino}:${info.birthtimeMs}`;
        const head = readHead(fd, size, path);
        const resumable = previous !== undefined
            && (previous.generation === undefined || previous.generation === generation)
            && !(previous.size === size && previous.modified !== undefined && previous.modified !== info.mtimeMs)
            && previous.offset <= size
            && headsAgree(previous.head, head);
        const restarted = previous !== undefined && !resumable;
        let coverageStart = resumable ? previous.coverageStart ?? 0 : 0;
        let missing = resumable ? previous.missing : undefined;
        let skipLeading = resumable ? previous.skipLeading : false;
        const cursor = (offset) => ({ offset, head, generation, size, modified: info.mtimeMs, coverageStart, missing, skipLeading });
        let start = resumable ? previous.offset : 0;
        let truncated = false;
        if (!cumulative && size - start > maxBytes) {
            start = size - maxBytes;
            coverageStart = start;
            missing = [missing?.[0] ?? (resumable ? previous.offset : 0), start];
            truncated = true;
        }
        const startedMidLine = truncated || skipLeading;
        if (size === start) {
            return { lines: [], cursor: cursor(start), totalBytes: size, truncated, restarted };
        }
        const end = cumulative ? Math.min(size, start + maxBytes) : size;
        const buf = readAt(fd, start, end - start, path);
        const lastNewline = buf.lastIndexOf(0x0a);
        if (lastNewline === -1) {
            const oversized = cumulative && end < size;
            if (oversized)
                missing = [missing?.[0] ?? start, end];
            if (oversized)
                skipLeading = true;
            const offset = startedMidLine || oversized ? start + buf.length : start;
            const partial = startedMidLine ? undefined : buf.toString("utf-8");
            return { lines: [], partial: oversized ? undefined : partial, cursor: cursor(offset), totalBytes: size, truncated: truncated || oversized, restarted, more: end < size };
        }
        const text = buf.subarray(0, lastNewline + 1).toString("utf-8");
        const lines = text.split("\n");
        lines.pop();
        if (startedMidLine) {
            lines.shift();
            missing = [missing?.[0] ?? 0, start + buf.indexOf(0x0a) + 1];
            coverageStart = Math.max(coverageStart, missing[1]);
            skipLeading = false;
        }
        const trailing = buf.subarray(lastNewline + 1);
        const partial = end === size && trailing.length > 0 ? trailing.toString("utf-8") : undefined;
        return {
            lines,
            partial,
            cursor: cursor(start + lastNewline + 1),
            totalBytes: size,
            truncated,
            restarted,
            more: end < size,
        };
    }
    catch (err) {
        return empty(errText(err));
    }
    finally {
        try {
            closeSync(fd);
        }
        catch { }
    }
}
