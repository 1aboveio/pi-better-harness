// Generated fixed launch domain from packages/pi-better-subagents/parse.ts. Do not edit directly.
import { closeSync, openSync, readSync, statSync, } from "node:fs";
import { readBoundedTail, tailTerminalDisplay } from "./shared-log-utils.domain.mjs";
import { readAppendedLines, parseLogEvent, logReadMetrics } from "./log-cursor.domain.mjs";
import { evidenceLogPath } from "./registry.domain.mjs";
const DEFAULT_PARSE_TAIL_BYTES = 32 * 1024 * 1024;
const DEFAULT_RAW_TAIL_BYTES = 256 * 1024;
function envBytes(name, fallback) {
    const raw = process.env[name];
    if (!raw)
        return fallback;
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? n : fallback;
}
function maxParseBytes() {
    return envBytes("PI_SUBAGENT_MAX_LOG_PARSE_BYTES", DEFAULT_PARSE_TAIL_BYTES);
}
function maxRawTailBytes() {
    return envBytes("PI_SUBAGENT_MAX_RAW_TAIL_BYTES", DEFAULT_RAW_TAIL_BYTES);
}
function fmtBytes(n) {
    if (n < 1024)
        return `${n} B`;
    const units = ["KB", "MB", "GB"];
    let i = 0;
    let size = n / 1024;
    while (size >= 1024 && i < units.length - 1) {
        size /= 1024;
        i++;
    }
    return `${size.toFixed(1)} ${units[i]}`;
}
const readTail = readBoundedTail;
export function tailLog(id, n, maxBytes = maxRawTailBytes()) {
    const tail = readTail(evidenceLogPath(id), maxBytes);
    if (tail.error || tail.text.trim() === "")
        return "(no output yet)";
    const out = tailTerminalDisplay(tail.text, n).trim();
    return out === "" ? "(no output yet)" : out;
}
function messageText(msg) {
    if (!msg)
        return "";
    const c = msg.content;
    const joined = typeof c === "string"
        ? c
        : Array.isArray(c)
            ? c.filter((b) => b?.type === "text" && typeof b.text === "string").map((b) => b.text).join("")
            : "";
    return joined.trim() ? joined : "";
}
const DEFAULT_TRANSCRIPT_TAIL_BYTES = 2 * 1024 * 1024;
const DEFAULT_TRANSCRIPT_ENTRIES = 40;
function transcriptContent(msg) {
    if (!msg)
        return [];
    if (typeof msg.content === "string") {
        return msg.content.trim() ? [{ type: "text", text: msg.content }] : [];
    }
    if (!Array.isArray(msg.content))
        return [];
    return msg.content.filter((block) => block && ((block.type === "text" && typeof block.text === "string" && block.text.trim()) ||
        (block.type === "thinking" && typeof block.thinking === "string")));
}
export function readRunTranscript(id, options = {}) {
    const maxBytes = Math.max(1024, options.maxBytes ?? DEFAULT_TRANSCRIPT_TAIL_BYTES);
    const maxEntries = Math.max(1, options.maxEntries ?? DEFAULT_TRANSCRIPT_ENTRIES);
    const tail = readTail(options.logPath ?? evidenceLogPath(id), maxBytes);
    if (tail.error)
        return { entries: [], truncated: false, diagnostic: `Log unreadable: ${tail.error}` };
    const lines = tail.text.split(/\r?\n/);
    if (tail.truncated)
        lines.shift();
    const entries = [];
    const tools = new Map();
    let anonymousTool = 0;
    let liveAssistant;
    for (const line of lines) {
        const event = tryParse(line.trim());
        if (!event)
            continue;
        const type = event.type;
        if (type === "message_end") {
            const message = event.message;
            if (message?.role !== "assistant")
                continue;
            const content = transcriptContent(message);
            if (content.length)
                entries.push({ type: "assistant", content, streaming: false });
            liveAssistant = undefined;
            continue;
        }
        if (type === "message_update") {
            const message = event.message;
            if (message?.role !== "assistant")
                continue;
            const content = transcriptContent(message);
            if (content.length)
                liveAssistant = { type: "assistant", content, streaming: true };
            continue;
        }
        if (type === "tool_execution_start") {
            const idValue = typeof event.toolCallId === "string" ? event.toolCallId : undefined;
            const key = idValue ?? `anonymous:${anonymousTool++}`;
            const tool = {
                type: "tool",
                id: idValue,
                name: typeof event.toolName === "string" ? event.toolName : "unknown",
                args: event.args,
                isError: false,
                state: "running",
            };
            entries.push(tool);
            tools.set(key, tool);
            continue;
        }
        if (type === "tool_execution_end") {
            const idValue = typeof event.toolCallId === "string" ? event.toolCallId : undefined;
            let tool = idValue ? tools.get(idValue) : undefined;
            if (!tool && typeof event.toolName === "string") {
                tool = [...tools.values()].reverse().find((candidate) => candidate.name === event.toolName && candidate.state === "running");
            }
            if (!tool) {
                tool = {
                    type: "tool",
                    id: idValue,
                    name: typeof event.toolName === "string" ? event.toolName : "unknown",
                    isError: event.isError === true,
                    state: "completed",
                };
                entries.push(tool);
            }
            tool.result = event.result;
            tool.isError = event.isError === true;
            tool.state = "completed";
        }
    }
    if (liveAssistant)
        entries.push(liveAssistant);
    return {
        entries: entries.slice(-maxEntries),
        truncated: tail.truncated || entries.length > maxEntries,
        diagnostic: tail.truncated ? `Showing the latest ${fmtBytes(maxBytes)} of the transcript.` : undefined,
    };
}
export const LIFECYCLE_SCAN_CHUNK_BYTES = 64 * 1024;
export const LIFECYCLE_RECORD_PREFIX_BYTES = 4 * 1024;
const LIFECYCLE_FIELD_VALUE_MAX_CHARS = 1024;
const LIFECYCLE_FIELD_KEY_MAX_CHARS = 64;
const LIFECYCLE_TOP_LEVEL_KEYS = new Set(["type", "toolCallId", "toolName"]);
function emptyLifecycleEvidence(diagnostics = []) {
    return { sawEnd: false, unmatchedToolCalls: [], complete: false, diagnostics };
}
function applyLifecycleFields(fields, openToolCalls, state) {
    const type = fields.type;
    if (!type)
        return;
    if (type === "agent_end" || type === "agent_settled")
        state.sawEnd = true;
    const toolCallId = fields.toolCallId;
    if (type === "tool_execution_start") {
        const toolName = fields.toolName ?? "unknown";
        openToolCalls.set(toolCallId ?? `anonymous:${state.anonymousToolCall++}`, {
            id: toolCallId,
            toolName,
        });
    }
    if (type === "tool_execution_end") {
        if (toolCallId) {
            openToolCalls.delete(toolCallId);
        }
        else if (fields.toolName) {
            const matching = [...openToolCalls].find(([, call]) => call.toolName === fields.toolName);
            if (matching)
                openToolCalls.delete(matching[0]);
        }
    }
}
function unescapeJsonStringContent(raw) {
    try {
        return JSON.parse(`"${raw}"`);
    }
    catch {
        return null;
    }
}
const LIFECYCLE_JSON_MAX_DEPTH = 1024;
function createStructuralRecordScan() {
    return {
        containers: [],
        expect: "value",
        inString: false,
        stringIsKey: false,
        escapeMode: 0,
        inPrimitive: false,
        primitiveKind: null,
        primitiveIndex: 0,
        numberState: "start",
        started: false,
        finished: false,
        malformed: false,
        skipLine: false,
        currentKey: null,
        capturingKey: false,
        keyBuf: "",
        capturingValue: false,
        valueBuf: "",
        seenLifecycleKeys: new Set(),
    };
}
function depthOf(scan) {
    return scan.containers.length;
}
function markMalformed(scan) {
    scan.malformed = true;
}
function decodeCapturedKey(raw) {
    return unescapeJsonStringContent(raw);
}
function noteTopLevelLifecycleKey(scan, decodedKey) {
    if (!LIFECYCLE_TOP_LEVEL_KEYS.has(decodedKey))
        return;
    if (scan.seenLifecycleKeys.has(decodedKey)) {
        markMalformed(scan);
        return;
    }
    scan.seenLifecycleKeys.add(decodedKey);
}
function assignTopLevelLifecycleValue(scan) {
    const key = scan.currentKey;
    if (!key || !LIFECYCLE_TOP_LEVEL_KEYS.has(key))
        return;
    if (!scan.seenLifecycleKeys.has(key)) {
        markMalformed(scan);
        return;
    }
    const value = unescapeJsonStringContent(scan.valueBuf);
    if (value === null) {
        markMalformed(scan);
        return;
    }
    if (key === "type")
        scan.type = value;
    else if (key === "toolCallId")
        scan.toolCallId = value;
    else if (key === "toolName")
        scan.toolName = value;
}
function appendCaptured(scan, chunk) {
    if (scan.capturingKey && scan.keyBuf.length < LIFECYCLE_FIELD_KEY_MAX_CHARS) {
        scan.keyBuf += chunk;
    }
    else if (scan.capturingValue && scan.valueBuf.length < LIFECYCLE_FIELD_VALUE_MAX_CHARS) {
        scan.valueBuf += chunk;
    }
}
function finishPrimitive(scan) {
    if (!scan.inPrimitive || !scan.primitiveKind)
        return false;
    if (scan.primitiveKind === "number") {
        if (scan.numberState === "minus" ||
            scan.numberState === "fracDot" ||
            scan.numberState === "expE" ||
            scan.numberState === "expSign" ||
            scan.numberState === "start") {
            markMalformed(scan);
            return false;
        }
    }
    else {
        const expected = scan.primitiveKind === "true" ? 4 : scan.primitiveKind === "false" ? 5 : 4;
        if (scan.primitiveIndex !== expected) {
            markMalformed(scan);
            return false;
        }
    }
    scan.inPrimitive = false;
    scan.primitiveKind = null;
    scan.primitiveIndex = 0;
    scan.numberState = "start";
    scan.expect = "commaOrEnd";
    scan.currentKey = null;
    return true;
}
function startPrimitive(scan, ch) {
    scan.inPrimitive = true;
    scan.primitiveIndex = 1;
    if (ch === "t") {
        scan.primitiveKind = "true";
        return;
    }
    if (ch === "f") {
        scan.primitiveKind = "false";
        return;
    }
    if (ch === "n") {
        scan.primitiveKind = "null";
        return;
    }
    scan.primitiveKind = "number";
    if (ch === "-") {
        scan.numberState = "minus";
        return;
    }
    if (ch === "0") {
        scan.numberState = "intZero";
        return;
    }
    if (ch >= "1" && ch <= "9") {
        scan.numberState = "int";
        return;
    }
    markMalformed(scan);
}
function feedPrimitiveChar(scan, ch) {
    if (!scan.primitiveKind) {
        markMalformed(scan);
        return;
    }
    if (scan.primitiveKind !== "number") {
        const target = scan.primitiveKind === "true" ? "true" : scan.primitiveKind === "false" ? "false" : "null";
        if (scan.primitiveIndex >= target.length || ch !== target[scan.primitiveIndex]) {
            markMalformed(scan);
            return;
        }
        scan.primitiveIndex++;
        return;
    }
    switch (scan.numberState) {
        case "minus":
            if (ch === "0") {
                scan.numberState = "intZero";
                return;
            }
            if (ch >= "1" && ch <= "9") {
                scan.numberState = "int";
                return;
            }
            markMalformed(scan);
            return;
        case "intZero":
            if (ch === ".") {
                scan.numberState = "fracDot";
                return;
            }
            if (ch === "e" || ch === "E") {
                scan.numberState = "expE";
                return;
            }
            markMalformed(scan);
            return;
        case "int":
            if (ch >= "0" && ch <= "9")
                return;
            if (ch === ".") {
                scan.numberState = "fracDot";
                return;
            }
            if (ch === "e" || ch === "E") {
                scan.numberState = "expE";
                return;
            }
            markMalformed(scan);
            return;
        case "fracDot":
            if (ch >= "0" && ch <= "9") {
                scan.numberState = "frac";
                return;
            }
            markMalformed(scan);
            return;
        case "frac":
            if (ch >= "0" && ch <= "9")
                return;
            if (ch === "e" || ch === "E") {
                scan.numberState = "expE";
                return;
            }
            markMalformed(scan);
            return;
        case "expE":
            if (ch === "+" || ch === "-") {
                scan.numberState = "expSign";
                return;
            }
            if (ch >= "0" && ch <= "9") {
                scan.numberState = "expDigit";
                return;
            }
            markMalformed(scan);
            return;
        case "expSign":
            if (ch >= "0" && ch <= "9") {
                scan.numberState = "expDigit";
                return;
            }
            markMalformed(scan);
            return;
        case "expDigit":
            if (ch >= "0" && ch <= "9")
                return;
            markMalformed(scan);
            return;
        default:
            markMalformed(scan);
    }
}
function isValueStartChar(ch) {
    return (ch === "\"" ||
        ch === "{" ||
        ch === "[" ||
        ch === "t" ||
        ch === "f" ||
        ch === "n" ||
        ch === "-" ||
        (ch >= "0" && ch <= "9"));
}
function canStartValue(scan) {
    return scan.expect === "value" || scan.expect === "valueOrEnd";
}
function afterValueClosed(scan) {
    scan.expect = "commaOrEnd";
    scan.currentKey = null;
}
function pushContainer(scan, kind) {
    if (scan.containers.length >= LIFECYCLE_JSON_MAX_DEPTH) {
        markMalformed(scan);
        return;
    }
    scan.containers.push(kind);
    scan.expect = kind === "object" ? "objectKeyOrEnd" : "valueOrEnd";
    scan.currentKey = null;
}
function popContainer(scan, kind) {
    if (scan.containers.length === 0 || scan.containers[scan.containers.length - 1] !== kind) {
        markMalformed(scan);
        return;
    }
    scan.containers.pop();
    if (scan.containers.length === 0) {
        scan.finished = true;
        scan.expect = "commaOrEnd";
        return;
    }
    afterValueClosed(scan);
}
function feedStructuralRecordChar(scan, ch) {
    if (scan.malformed || scan.finished || scan.skipLine)
        return;
    if (scan.inString) {
        if (scan.escapeMode >= 2) {
            if (!/[0-9a-fA-F]/.test(ch)) {
                markMalformed(scan);
                return;
            }
            appendCaptured(scan, ch);
            scan.escapeMode++;
            if (scan.escapeMode >= 6)
                scan.escapeMode = 0;
            return;
        }
        if (scan.escapeMode === 1) {
            if (ch === "u") {
                appendCaptured(scan, "\\u");
                scan.escapeMode = 2;
                return;
            }
            if (ch === "\"" ||
                ch === "\\" ||
                ch === "/" ||
                ch === "b" ||
                ch === "f" ||
                ch === "n" ||
                ch === "r" ||
                ch === "t") {
                appendCaptured(scan, `\\${ch}`);
                scan.escapeMode = 0;
                return;
            }
            markMalformed(scan);
            return;
        }
        if (ch === "\\") {
            scan.escapeMode = 1;
            return;
        }
        if (ch === "\"") {
            scan.inString = false;
            scan.escapeMode = 0;
            if (scan.stringIsKey) {
                scan.stringIsKey = false;
                if (scan.capturingKey) {
                    scan.capturingKey = false;
                    const decoded = decodeCapturedKey(scan.keyBuf);
                    if (decoded === null) {
                        markMalformed(scan);
                        return;
                    }
                    noteTopLevelLifecycleKey(scan, decoded);
                    if (scan.malformed)
                        return;
                    scan.currentKey = decoded;
                }
                else {
                    scan.currentKey = null;
                }
                scan.expect = "objectColon";
                return;
            }
            if (scan.capturingValue) {
                scan.capturingValue = false;
                assignTopLevelLifecycleValue(scan);
                if (scan.malformed)
                    return;
            }
            afterValueClosed(scan);
            return;
        }
        if (ch.charCodeAt(0) < 0x20) {
            markMalformed(scan);
            return;
        }
        appendCaptured(scan, ch);
        return;
    }
    if (scan.inPrimitive) {
        if (ch === " " || ch === "\t" || ch === "\r") {
            finishPrimitive(scan);
            return;
        }
        if (ch === "," || ch === "}" || ch === "]") {
            if (!finishPrimitive(scan))
                return;
        }
        else {
            feedPrimitiveChar(scan, ch);
            return;
        }
    }
    if (ch === " " || ch === "\t" || ch === "\r")
        return;
    if (!scan.started) {
        if (ch === "{") {
            scan.started = true;
            pushContainer(scan, "object");
            return;
        }
        scan.skipLine = true;
        return;
    }
    if (ch === "\"") {
        const d = depthOf(scan);
        if (d >= 1 &&
            scan.containers[d - 1] === "object" &&
            (scan.expect === "objectKeyOrEnd" || scan.expect === "objectKey")) {
            scan.inString = true;
            scan.stringIsKey = true;
            scan.escapeMode = 0;
            if (d === 1) {
                scan.capturingKey = true;
                scan.keyBuf = "";
            }
            return;
        }
        if (canStartValue(scan)) {
            scan.inString = true;
            scan.stringIsKey = false;
            scan.escapeMode = 0;
            if (d === 1 &&
                scan.currentKey !== null &&
                LIFECYCLE_TOP_LEVEL_KEYS.has(scan.currentKey)) {
                scan.capturingValue = true;
                scan.valueBuf = "";
            }
            return;
        }
        markMalformed(scan);
        return;
    }
    if (ch === ":") {
        if (scan.expect !== "objectColon") {
            markMalformed(scan);
            return;
        }
        scan.expect = "value";
        return;
    }
    if (ch === "{") {
        if (!canStartValue(scan)) {
            markMalformed(scan);
            return;
        }
        pushContainer(scan, "object");
        return;
    }
    if (ch === "[") {
        if (!canStartValue(scan)) {
            markMalformed(scan);
            return;
        }
        pushContainer(scan, "array");
        return;
    }
    if (ch === "}") {
        if (depthOf(scan) === 0 ||
            scan.containers[depthOf(scan) - 1] !== "object" ||
            (scan.expect !== "objectKeyOrEnd" && scan.expect !== "commaOrEnd")) {
            markMalformed(scan);
            return;
        }
        popContainer(scan, "object");
        return;
    }
    if (ch === "]") {
        if (depthOf(scan) === 0 ||
            scan.containers[depthOf(scan) - 1] !== "array" ||
            (scan.expect !== "valueOrEnd" && scan.expect !== "commaOrEnd")) {
            markMalformed(scan);
            return;
        }
        popContainer(scan, "array");
        if (depthOf(scan) === 0) {
            markMalformed(scan);
        }
        return;
    }
    if (ch === ",") {
        if (scan.expect !== "commaOrEnd") {
            markMalformed(scan);
            return;
        }
        const cur = scan.containers[depthOf(scan) - 1];
        if (cur === "object") {
            scan.expect = "objectKey";
            scan.currentKey = null;
            return;
        }
        if (cur === "array") {
            scan.expect = "value";
            return;
        }
        markMalformed(scan);
        return;
    }
    if (canStartValue(scan) && isValueStartChar(ch)) {
        startPrimitive(scan, ch);
        return;
    }
    markMalformed(scan);
}
export function scanLifecycleEvidence(id) {
    const path = evidenceLogPath(id);
    let totalBytes = 0;
    try {
        totalBytes = statSync(path).size;
    }
    catch {
        return emptyLifecycleEvidence(["Lifecycle scan failed: log not found"]);
    }
    if (totalBytes === 0) {
        return { sawEnd: false, unmatchedToolCalls: [], complete: true, diagnostics: [] };
    }
    let fd;
    try {
        fd = openSync(path, "r");
    }
    catch (e) {
        return emptyLifecycleEvidence([`Lifecycle scan failed: open failed: ${e.message}`]);
    }
    const openToolCalls = new Map();
    const state = { sawEnd: false, anonymousToolCall: 0 };
    const diagnostics = [];
    const buf = Buffer.alloc(Math.min(LIFECYCLE_SCAN_CHUNK_BYTES, totalBytes));
    let offset = 0;
    let complete = true;
    let scan = createStructuralRecordScan();
    const markUntrusted = (msg) => {
        complete = false;
        if (!diagnostics.includes(msg))
            diagnostics.push(msg);
    };
    const finishRecord = () => {
        if (scan.skipLine || !scan.started) {
            scan = createStructuralRecordScan();
            return;
        }
        if (scan.malformed ||
            scan.inString ||
            scan.escapeMode !== 0 ||
            scan.inPrimitive ||
            scan.containers.length !== 0 ||
            !scan.finished) {
            markUntrusted("Lifecycle scan found unfinished or malformed NDJSON record");
            scan = createStructuralRecordScan();
            return;
        }
        applyLifecycleFields({
            type: scan.type,
            toolCallId: scan.toolCallId,
            toolName: scan.toolName,
        }, openToolCalls, state);
        scan = createStructuralRecordScan();
    };
    try {
        while (offset < totalBytes) {
            const toRead = Math.min(buf.length, totalBytes - offset);
            let read = 0;
            try {
                read = readSync(fd, buf, 0, toRead, offset);
            }
            catch (e) {
                return emptyLifecycleEvidence([
                    `Lifecycle scan failed: read failed: ${e.message}`,
                ]);
            }
            if (read <= 0)
                break;
            offset += read;
            const chunk = buf.toString("utf-8", 0, read);
            for (let i = 0; i < chunk.length; i++) {
                const ch = chunk[i];
                if (ch === "\n") {
                    finishRecord();
                    continue;
                }
                if (scan.finished) {
                    if (ch !== " " && ch !== "\t" && ch !== "\r") {
                        scan.malformed = true;
                    }
                    continue;
                }
                if (scan.skipLine)
                    continue;
                feedStructuralRecordChar(scan, ch);
            }
        }
        if (scan.started || scan.malformed) {
            finishRecord();
        }
        else if (scan.skipLine) {
        }
    }
    finally {
        closeSync(fd);
    }
    return {
        sawEnd: complete ? state.sawEnd : false,
        unmatchedToolCalls: [...openToolCalls.values()],
        complete,
        diagnostics,
    };
}
export function withLifecycleEvidence(run, evidence) {
    const diagnostics = [...run.diagnostics];
    for (const d of evidence.diagnostics) {
        if (!diagnostics.includes(d))
            diagnostics.push(d);
    }
    if (!evidence.complete) {
        return {
            ...run,
            sawEnd: false,
            unmatchedToolCalls: evidence.unmatchedToolCalls,
            diagnostics,
        };
    }
    return {
        ...run,
        sawEnd: evidence.sawEnd,
        unmatchedToolCalls: evidence.unmatchedToolCalls,
        diagnostics,
    };
}
export function parseRunForLifecycle(id) {
    return withLifecycleEvidence(parseRun(id), scanLifecycleEvidence(id));
}
const PARSE_EVENT_TYPES = new Set([
    "agent_end",
    "agent_settled",
    "message_end",
    "turn_end",
    "message_update",
    "tool_execution_start",
    "tool_execution_end",
]);
const LEADING_TYPE = /^\s*\{\s*"type"\s*:\s*"([A-Za-z0-9_.-]+)"/;
function peekType(line) {
    return LEADING_TYPE.exec(line)?.[1];
}
const MAX_TRACKED_PARSE_RUNS = 64;
const parseStates = new Map();
export function encodeParseLogState(state) {
    return { ...state, openToolCalls: [...state.openToolCalls] };
}
export function decodeParseLogState(saved) {
    if (!saved?.usage || !Array.isArray(saved.openToolCalls) || !Array.isArray(saved.toolCalls)
        || !Number.isSafeInteger(saved.cursor?.offset) || saved.cursor.offset < 0)
        throw new Error("Invalid display checkpoint");
    return { ...saved, openToolCalls: new Map(saved.openToolCalls) };
}
export function resetParseRunCursor(id) {
    if (id === undefined)
        parseStates.clear();
    else
        parseStates.delete(id);
}
function freshState(cursor) {
    return {
        cursor,
        usage: { input: 0, output: 0, cacheRead: 0, costUSD: 0, total: 0 },
        finalText: "",
        lastActivity: "",
        toolCalls: [],
        toolCallCount: 0,
        openToolCalls: new Map(),
        anonymousToolCall: 0,
        sawEnd: false,
        windowTruncated: false,
        totalBytes: 0,
        sawAnyEvent: false,
    };
}
function speculativeCopy(state) {
    return {
        ...state,
        usage: { ...state.usage },
        toolCalls: [...state.toolCalls],
        openToolCalls: new Map(state.openToolCalls),
    };
}
function rememberParseState(id, state) {
    parseStates.delete(id);
    parseStates.set(id, state);
    while (parseStates.size > MAX_TRACKED_PARSE_RUNS) {
        const oldest = parseStates.keys().next();
        if (oldest.done)
            break;
        parseStates.delete(oldest.value);
    }
}
function selectParsableLines(lines) {
    const parsed = [];
    let liveUpdate;
    for (let i = lines.length - 1; i >= 0 && !liveUpdate; i--) {
        const s = lines[i].trim();
        if (!s || s[0] !== "{")
            continue;
        if (peekType(s) !== "message_update")
            continue;
        const event = tryParse(s);
        if (!event)
            continue;
        if (activityTextOf(event) !== undefined)
            liveUpdate = { index: i, event };
    }
    for (let i = 0; i < lines.length; i++) {
        if (liveUpdate && i === liveUpdate.index) {
            parsed.push(liveUpdate);
            continue;
        }
        const s = lines[i].trim();
        if (!s || s[0] !== "{")
            continue;
        const type = peekType(s);
        if (type === "message_update")
            continue;
        if (type !== undefined && !PARSE_EVENT_TYPES.has(type))
            continue;
        const event = tryParse(s);
        if (event)
            parsed.push({ index: i, event });
    }
    return parsed;
}
function tryParse(line) {
    try {
        return parseLogEvent(line);
    }
    catch {
        return undefined;
    }
}
function activityTextOf(e) {
    const m = e.message;
    const t = messageText(m);
    if (t)
        return t;
    if (Array.isArray(m?.content)) {
        const think = m.content.find((b) => b?.type === "thinking");
        if (think?.thinking)
            return `(thinking) ${think.thinking}`;
    }
    return undefined;
}
function foldParseEvent(state, e) {
    logReadMetrics.displayFolded++;
    const type = e.type;
    state.sawAnyEvent = true;
    if (type === "agent_end") {
        if (Array.isArray(e.messages)) {
            for (let i = e.messages.length - 1; i >= 0; i--) {
                const m = e.messages[i];
                if (m?.role === "assistant") {
                    const t = messageText(m);
                    if (t)
                        state.finalText = t;
                    break;
                }
            }
        }
        state.sawEnd = true;
    }
    if (type === "agent_settled")
        state.sawEnd = true;
    if (type === "message_end") {
        const m = e.message;
        if (m?.role === "assistant") {
            const t = messageText(m);
            if (t) {
                state.lastActivity = t;
                state.finalText = t;
            }
            const errorMessage = typeof m.errorMessage === "string" ? m.errorMessage.trim() : "";
            state.modelError = m.stopReason === "error"
                ? errorMessage || "assistant stopReason=error"
                : undefined;
            const u = m?.usage;
            if (u) {
                state.usage.input += u.input ?? 0;
                state.usage.output += u.output ?? 0;
                state.usage.cacheRead += u.cacheRead ?? 0;
                state.usage.costUSD += u.cost?.total ?? 0;
            }
        }
    }
    if (type === "turn_end") {
        const m = e.message;
        if (m?.role === "assistant") {
            const t = messageText(m);
            if (t) {
                state.lastActivity = t;
                if (!state.finalText)
                    state.finalText = t;
            }
        }
    }
    if (type === "message_update") {
        const t = activityTextOf(e);
        if (t)
            state.lastActivity = t;
    }
    const toolCallId = typeof e.toolCallId === "string" ? e.toolCallId : undefined;
    if (type === "tool_execution_start") {
        const toolName = typeof e.toolName === "string" ? e.toolName : "unknown";
        if (state.toolCalls[state.toolCalls.length - 1] !== toolName)
            state.toolCalls.push(toolName);
        state.toolCallCount += 1;
        state.openToolCalls.set(toolCallId ?? `anonymous:${state.anonymousToolCall++}`, { id: toolCallId, toolName });
    }
    if (type === "tool_execution_end") {
        const operation = e.result?.details?.deniedWorktreeGitOperation;
        if (e.isError && typeof operation === "string" && /^[a-z-]{1,24}$/.test(operation))
            state.deniedWorktreeGitOperation = operation;
        if (toolCallId) {
            state.openToolCalls.delete(toolCallId);
        }
        else if (typeof e.toolName === "string") {
            const matching = [...state.openToolCalls].find(([, call]) => call.toolName === e.toolName);
            if (matching)
                state.openToolCalls.delete(matching[0]);
        }
    }
}
export function parseRun(id, options = {}) {
    const key = options.logPath ?? id;
    const states = options.states ?? parseStates;
    const previous = states.get(key);
    const path = options.logPath ?? evidenceLogPath(id);
    let catchUp = false;
    if (options.summaryOnly) {
        try {
            catchUp = statSync(path).size > 1024 * 1024;
        }
        catch { }
    }
    const read = readAppendedLines(path, previous?.cursor, catchUp ? Math.min(maxParseBytes(), 1024 * 1024) : maxParseBytes(), catchUp);
    const state = read.restarted || !previous ? freshState(read.cursor) : previous;
    state.cursor = read.cursor;
    state.catchingUp = read.more;
    if (read.totalBytes > 0)
        state.totalBytes = read.totalBytes;
    if (read.truncated)
        state.windowTruncated = true;
    state.error = read.error;
    if (options.states)
        states.set(key, state);
    else
        rememberParseState(key, state);
    if (read.error !== undefined) {
        return {
            finalText: "", lastActivity: "", toolCalls: [], unmatchedToolCalls: [], sawEnd: false,
            usage: { input: 0, output: 0, cacheRead: 0, costUSD: 0, total: 0 },
            diagnostics: [`Log unreadable: ${read.error}`],
        };
    }
    for (const { event } of selectParsableLines(read.lines))
        foldParseEvent(state, event);
    if (options.summaryOnly) {
        state.finalText = "";
        state.lastActivity = "";
        state.toolCalls = state.toolCalls.slice(-256);
    }
    const view = read.partial ? speculativeCopy(state) : state;
    if (read.partial) {
        for (const { event } of selectParsableLines([read.partial]))
            foldParseEvent(view, event);
    }
    const diagnostics = [];
    if (state.catchingUp)
        diagnostics.push(`Usage catch-up pending after byte ${state.cursor.offset} of ${state.totalBytes}.`);
    if (options.summaryOnly && state.cursor.missing)
        diagnostics.push(`Incomplete usage: missing bytes [${state.cursor.missing[0]}, ${state.cursor.missing[1]}).`);
    if (view.windowTruncated) {
        diagnostics.push(`Log truncated: this session began reading at the last ${fmtBytes(maxParseBytes())} ` +
            `of ${fmtBytes(view.totalBytes)}. Events before that point are not counted in tokens/tools.`);
    }
    if (!view.sawAnyEvent) {
        if (view.totalBytes === 0) {
            return {
                finalText: "", lastActivity: "", toolCalls: [], unmatchedToolCalls: [], sawEnd: false,
                usage: { input: 0, output: 0, cacheRead: 0, costUSD: 0, total: 0 }, diagnostics: [],
            };
        }
        diagnostics.push("No parseable assistant/tool events found in the log tail.");
    }
    const usage = { ...view.usage, total: view.usage.input + view.usage.output };
    return {
        finalText: view.finalText,
        lastActivity: view.lastActivity,
        ...(view.deniedWorktreeGitOperation ? { deniedWorktreeGitOperation: view.deniedWorktreeGitOperation } : {}),
        toolCalls: [...view.toolCalls],
        toolCallCount: view.toolCallCount,
        unmatchedToolCalls: [...view.openToolCalls.values()],
        sawEnd: view.sawEnd,
        modelError: view.modelError,
        usage,
        diagnostics,
    };
}
export function parseRunDisplay(id, options) {
    const parsed = parseRun(id, options);
    const state = options.states.get(options.logPath ?? id);
    if (state) {
        state.finalText = "";
        state.lastActivity = "";
        state.toolCalls = state.toolCalls.slice(-1);
        state.openToolCalls.clear();
        state.modelError = undefined;
    }
    return { usage: parsed.usage, tool: parsed.toolCalls.at(-1) ?? "", diagnostics: parsed.diagnostics };
}
export function formatSubagentOutputBody(head, tools, parsedBody, rawTail, diagnostics) {
    let body;
    if (parsedBody) {
        body = parsedBody;
    }
    else {
        body = rawTail === "(no output yet)"
            ? "(no output yet)"
            : `(no parsed output yet)\n\n--- raw log tail ---\n${rawTail}`;
    }
    const diag = diagnostics.length ? `\n[parser: ${diagnostics.join("; ")}]` : "";
    void tools;
    return `${head}${diag}\n${body}`;
}
export function formatSubagentResultBody(head, finalText, rawTail, diagnostics) {
    let body = finalText || `(no final answer parsed)\n\n--- raw log tail ---\n${rawTail}`;
    const diag = diagnostics.length ? `\n[parser: ${diagnostics.join("; ")}]` : "";
    return `${head}${diag}\n${body}`;
}
