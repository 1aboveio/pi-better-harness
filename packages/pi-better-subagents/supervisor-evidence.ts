import { randomBytes, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { getAgentDir, parseSessionEntries } from "@earendil-works/pi-coding-agent";
import { credentialFilePaths, STORED_CREDENTIAL_LOCATIONS } from "./shared-sandbox-core.ts";
import { SUPERVISOR_READ_TOOLS, type SupervisorReadTool, type SupervisorStructuredTool, type SupervisorToolAllowlist } from "./supervisor-tool-policy.ts";

/** Grants are supplied by the runtime, never by the catalog, worker or transcript. */
export interface SupervisorEvidenceScope {
    workspace: string;
    sessionId: string;
    branchId: string;
    sessionFile: string;
    sources?: readonly SupervisorEvidenceSource[];
    /** Live runtime fence for the admitted read transport. */
    assertCurrent?(): void;
}

export interface SupervisorEvidenceSource {
    tool: SupervisorStructuredTool;
    adapter: string;
    resource: string;
    requiresNetwork: boolean;
    /** A trusted read operation bound to one resource. Receives no worker arguments. */
    read(signal: AbortSignal): Promise<unknown>;
}

const OUTPUT_LIMIT = 48 * 1024;
const SESSION_LIMIT = 8 * 1024 * 1024;
const PRIVATE_PATH = /^(?:\.env(?:\..*)?|\.git|\.pi|\.ssh|\.aws|\.gnupg|\.config|\.netrc|\.npmrc|\.git-credentials|auth\.json|(?:.*[._-])?(?:credentials?|secrets?)(?:[._-].*)?|.*\.(?:pem|key|p12|pfx)|id_(?:rsa|ed25519|ecdsa|dsa)(?:\..*)?)$/i;
const STORED_CREDENTIAL_SEGMENTS = STORED_CREDENTIAL_LOCATIONS.map(location => `/${location.toLowerCase()}/`);

function isPrivateWorkspacePath(workspace: string, path: string) {
    const parts = relative(workspace, path).split(sep);
    const segments = `/${parts.join("/").toLowerCase()}/`;
    return parts.some(part => PRIVATE_PATH.test(part))
        || STORED_CREDENTIAL_SEGMENTS.some(location => segments.includes(location));
}

function inside(root: string, target: string) {
    const fromRoot = relative(root, target);
    return fromRoot !== ".." && !fromRoot.startsWith(`..${sep}`) && !isAbsolute(fromRoot);
}

async function readRegular(path: string, canonical: string, limit: number, allowPrefix = false) {
    const before = await lstat(canonical);
    if (!before.isFile() || before.nlink !== 1 || (!allowPrefix && before.size > limit)) throw new Error("evidence-file-unavailable");
    const file = await open(canonical, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
        const opened = await file.stat();
        if (opened.dev !== before.dev || opened.ino !== before.ino || opened.nlink !== 1 || !opened.isFile()
            || await realpath(path) !== canonical || (!allowPrefix && opened.size > limit)) throw new Error("evidence-file-changed");
        const buffer = Buffer.alloc(Math.min(opened.size, limit));
        const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
        return { text: buffer.toString("utf8", 0, bytesRead), truncated: opened.size > bytesRead };
    } finally { await file.close(); }
}

async function readSession(scope: SupervisorEvidenceScope) {
    const { text, truncated } = await readRegular(scope.sessionFile, scope.sessionFile, SESSION_LIMIT);
    if (truncated || !text.endsWith("\n")) throw new Error("session-evidence-unavailable");
    const [header, ...entries] = parseSessionEntries(text);
    if (header?.type !== "session" || header.id !== scope.sessionId || await realpath(header.cwd) !== scope.workspace) {
        throw new Error("session-evidence-scope-refused");
    }
    const byId = new Map(entries.map(entry => [entry.id, entry]));
    if (byId.size !== entries.length) throw new Error("session-evidence-unavailable");
    const selected: { id: string; role: string; text: string }[] = [];
    let remaining = OUTPUT_LIMIT / 2;
    let leaf: string | null = scope.branchId;
    let visited = 0;
    while (leaf !== null) {
        const entry = byId.get(leaf);
        if (!entry || entry.type === "session" || ++visited > entries.length) throw new Error("session-evidence-branch-refused");
        leaf = entry.parentId;
        if (entry.type !== "message" || remaining <= 0 || selected.length >= 100) continue;
        const message = entry.message;
        if (message.role !== "user" && message.role !== "assistant" && message.role !== "toolResult") continue;
        const text = (typeof message.content === "string" ? message.content : message.content.flatMap(block =>
            block.type === "text" ? [block.text] : []).join("\n")).slice(0, Math.min(remaining, 4096));
        remaining -= Buffer.byteLength(text);
        selected.push({ id: entry.id, role: message.role, text });
    }
    return { sessionId: scope.sessionId, branchId: scope.branchId, messages: selected.reverse() };
}

export async function openSupervisorEvidence(scope: SupervisorEvidenceScope, selection: SupervisorToolAllowlist | undefined,
    permissions: { projectRead: boolean; network: boolean }, assertCurrent: () => void) {
    if (!scope.sessionId || !scope.branchId || !isAbsolute(scope.workspace) || !isAbsolute(scope.sessionFile)
        || await realpath(scope.workspace) !== scope.workspace || await realpath(scope.sessionFile) !== scope.sessionFile) {
        throw new Error("supervisor-evidence-scope-unverified");
    }
    const workspaceIdentity = await lstat(scope.workspace);
    if (!workspaceIdentity.isDirectory()) throw new Error("supervisor-evidence-scope-unverified");
    const grants = new Map<string, SupervisorEvidenceSource>();
    for (const source of scope.sources ?? []) {
        if (!SUPERVISOR_READ_TOOLS.slice(2).includes(source.tool) || !source.adapter || !source.resource
            || typeof source.read !== "function" || typeof source.requiresNetwork !== "boolean") throw new Error("supervisor-evidence-source-unverified");
        const key = JSON.stringify([source.tool, source.adapter, source.resource]);
        if (grants.has(key)) throw new Error("duplicate-supervisor-evidence-source");
        grants.set(key, { ...source });
    }
    const available = new Set<SupervisorReadTool>(["supervisor_read_session"]);
    if (permissions.projectRead) available.add("supervisor_read_file");
    for (const grant of grants.values()) if (!grant.requiresNetwork || permissions.network) available.add(grant.tool);
    const tools = (selection?.tools ?? SUPERVISOR_READ_TOOLS).filter(name => available.has(name));
    const allowed = new Set(tools);
    const token = randomBytes(32).toString("hex");
    const abort = new AbortController();
    const credentials = credentialFilePaths(homedir(), {}, { includeBroadStores: true });
    const agentDir = await realpath(getAgentDir());

    async function read(tool: SupervisorReadTool, input: Record<string, string>) {
        assertCurrent();
        scope.assertCurrent?.();
        if (abort.signal.aborted || !allowed.has(tool)) throw new Error("supervisor-tool-refused");
        if (tool === "supervisor_read_session") {
            if (input.sessionId !== scope.sessionId) throw new Error("supervisor-session-refused");
            return readSession(scope);
        }
        if (tool === "supervisor_read_file") {
            if (!input.path || input.path.includes(":")) throw new Error("supervisor-path-refused");
            const path = resolve(scope.workspace, input.path);
            if (!inside(scope.workspace, path) || isPrivateWorkspacePath(scope.workspace, path)) {
                throw new Error("supervisor-path-refused");
            }
            const canonical = await realpath(path);
            const root = await lstat(scope.workspace);
            if (root.dev !== workspaceIdentity.dev || root.ino !== workspaceIdentity.ino
                || !inside(scope.workspace, canonical) || inside(agentDir, canonical) || canonical === scope.sessionFile
                || credentials.some(credential => inside(credential, canonical))
                || (canonical !== path && isPrivateWorkspacePath(scope.workspace, canonical))) {
                throw new Error("supervisor-path-refused");
            }
            const result = await readRegular(path, canonical, OUTPUT_LIMIT / 2, true);
            const firstLine = result.text.split("\n", 1)[0] ?? "";
            let firstRecord: { type?: unknown } | undefined;
            try { firstRecord = JSON.parse(firstLine); } catch { /* Ordinary workspace text need not be JSON. */ }
            if (firstRecord?.type === "session") throw new Error("supervisor-path-refused");
            return result;
        }
        const grant = grants.get(JSON.stringify([tool, input.adapter, input.resource]));
        if (!grant || (grant.requiresNetwork && !permissions.network)) throw new Error("supervisor-adapter-refused");
        return grant.read(abort.signal);
    }

    // Fixed, authenticated local transport. There is no worker-selected URL,
    // provider entry point, or argument forwarding into a structured grant.
    const server = createServer({ requestTimeout: 5000, headersTimeout: 5000, maxHeaderSize: 4096 }, async (request, response) => {
        if (request.method !== "POST" || request.url !== "/read" || request.headers.authorization !== `Bearer ${token}`) {
            response.writeHead(403).end();
            return;
        }
        const size = Number(request.headers["content-length"]);
        if (!Number.isInteger(size) || size <= 0 || size > 8192) { response.writeHead(413).end(); return; }
        try {
            const chunks = [];
            for await (const chunk of request) chunks.push(chunk);
            const { tool, input } = JSON.parse(Buffer.concat(chunks).toString("utf8"));
            if (!input || typeof input !== "object" || Array.isArray(input) || Object.values(input).some(value => typeof value !== "string")) {
                throw new Error("supervisor-input-refused");
            }
            const result = JSON.stringify(await read(tool, input));
            assertCurrent();
            scope.assertCurrent?.();
            if (abort.signal.aborted || !result || Buffer.byteLength(result) > OUTPUT_LIMIT) throw new Error("supervisor-evidence-unavailable");
            const reference = { id: `read:${randomUUID()}`, source: tool.slice("supervisor_read_".length),
                target: (input.path ?? input.resource ?? scope.sessionId).slice(0, 256) };
            response.end(JSON.stringify({ reference, evidence: JSON.parse(result) }));
        } catch (error) {
            const reason = error instanceof Error && /^supervisor-(?:tool|session|path|adapter|input)-refused$/.test(error.message)
                ? error.message : "supervisor-evidence-unavailable";
            response.end(JSON.stringify({ refusal: reason }));
        }
    });
    server.maxConnections = 16;
    await new Promise<void>((done, fail) => {
        server.once("error", fail);
        server.listen(0, "127.0.0.1", () => { server.off("error", fail); done(); });
    });
    server.unref();
    const address = server.address();
    if (!address || typeof address === "string") { server.close(); throw new Error("supervisor-evidence-transport-unavailable"); }
    return {
        plan: { version: 1, port: address.port, token, tools },
        close() {
            abort.abort();
            server.close();
            server.closeAllConnections();
        },
    };
}
