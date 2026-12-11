import { constants } from "node:fs";
import { lstat, open as openFile, opendir, readFile, readdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { parseSessionEntries } from "@earendil-works/pi-coding-agent";
import { assertSource } from "./experiment-spec.mjs";

const sessionId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const logName = /_([a-f0-9-]{36})\.jsonl$/i;
const maxLogBytes = 64 * 1024 * 1024;
const discoveryLogBytes = 2 * 1024 * 1024;
const sameFile = (a, b) => a.dev === b.dev && a.ino === b.ino && a.size === b.size &&
  a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;

function nativeManager(header, rows) {
  const byId = new Map(rows.filter(row => row?.id).map(row => [row.id, row]));
  return { getSessionId:() => header.id, getCwd:() => header.cwd, getEntry:entry => byId.get(entry),
    getLeafId:() => rows.findLast(row => row?.id)?.id, getSessionName:() => rows.findLast(row => row?.type === "session_info")?.name };
}

async function retainedFile(path) {
  const stat = await lstat(path);
  if (!stat.isFile() || await realpath(path) !== path) throw Error("Native session source is unavailable.");
  return stat;
}

// The directory capability comes from the host; a filter never supplies a filesystem path.
async function discoveryIndex(root, id, signal) {
  const paths = new Map();
  let visited = 0, limited = false, unreadable = 0;
  async function list(directory, top) {
    signal.throwIfAborted();
    try {
      if (await realpath(directory) !== directory) return;
      for await (const item of await opendir(directory)) {
        signal.throwIfAborted();
        if (++visited > 8192) { limited = true; return; }
        const path = join(directory, item.name);
        if (top && item.isDirectory()) await list(path, false);
        const candidate = item.isFile() && logName.exec(item.name)?.[1];
        if (candidate && sessionId.test(candidate) && (!id || id === candidate)) {
          paths.set(candidate, paths.has(candidate) ? null : path);
        }
        if (limited) return;
      }
    } catch (error) {
      signal.throwIfAborted();
      if (error.code !== "ENOENT") unreadable++;
    }
  }
  await list(root, true);
  return { paths, limited, unreadable };
}

async function readDiscoveryLog(path, id, workspace, allowance, signal, onBytes = () => {}) {
  let file, bytes = 0;
  try {
    signal.throwIfAborted();
    const before = await retainedFile(path);
    file = await openFile(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    if (!sameFile(before, await file.stat()) || await realpath(path) !== path) return { status:"unreadable", bytes };
    const headerBuffer = Buffer.alloc(Math.min(8192, before.size, allowance));
    let newline = -1;
    while (bytes < headerBuffer.length && newline < 0) {
      signal.throwIfAborted();
      const read = await file.read(headerBuffer, bytes, Math.min(512, headerBuffer.length - bytes), bytes);
      if (!read.bytesRead) break;
      newline = headerBuffer.subarray(bytes, bytes + read.bytesRead).indexOf(10);
      if (newline >= 0) newline += bytes;
      bytes += read.bytesRead;
      onBytes(read.bytesRead);
    }
    signal.throwIfAborted();
    if (newline < 0) return { status:bytes === allowance || before.size > bytes ? "truncated" : "unreadable", bytes,
      budgetLimited:bytes === allowance && before.size > allowance };
    const header = JSON.parse(headerBuffer.toString("utf8", 0, newline));
    if (header?.type !== "session" || header.id !== id || typeof header.cwd !== "string") return { status:"unreadable", bytes };
    if (workspace && workspace !== header.cwd) return { status:"excluded", bytes };
    if (before.size > Math.min(allowance, discoveryLogBytes)) return { status:"truncated", eligible:true, bytes,
      budgetLimited:before.size > allowance && before.size <= discoveryLogBytes };
    const buffer = Buffer.alloc(before.size);
    headerBuffer.copy(buffer, 0, 0, bytes);
    while (bytes < buffer.length) {
      signal.throwIfAborted();
      const read = await file.read(buffer, bytes, Math.min(64 * 1024, buffer.length - bytes), bytes);
      if (!read.bytesRead) return { status:"unreadable", eligible:true, bytes };
      bytes += read.bytesRead;
      onBytes(read.bytesRead);
    }
    if (!sameFile(before, await retainedFile(path))) return { status:"unreadable", eligible:true, bytes };
    const log = buffer.toString("utf8");
    const [parsed, ...rows] = parseSessionEntries(log);
    if (parsed?.id !== id || rows.length > 5000 || !log.endsWith("\n") || rows.length !== log.trimEnd().split("\n").length - 1) {
      return { status:"truncated", eligible:true, bytes };
    }
    return { status:"read", eligible:true, bytes, stat:before, rows, manager:nativeManager(header, rows) };
  } catch {
    signal.throwIfAborted();
    return { status:"unreadable", bytes };
  } finally { await file?.close(); }
}

async function entries(path) {
  try { return await readdir(path, { withFileTypes:true }); }
  catch (error) { if (error.code !== "ENOENT") throw error; return []; }
}

export function consoleExperimentSources(agentDir, scope, eventRequest) {
  const root = join(agentDir, "sessions");
  // Each API request gets its own lookup. Within a run, adapters share the selected logs.
  const managers = new Map();
  let files;
  async function index() {
    if (await realpath(root).catch(error => { if (error.code !== "ENOENT") throw error; }) !== root) return new Map();
    const index = new Map();
    function add(folder, items) {
      for (const file of items) {
        const id = file.isFile() && logName.exec(file.name)?.[1];
        if (!id || !sessionId.test(id)) continue;
        index.set(id, index.has(id) ? null : join(folder, file.name));
      }
    }
    const top = await entries(root);
    add(root, top);
    for (const folder of top.filter(item => item.isDirectory())) {
      const path = join(root, folder.name);
      add(path, await entries(path));
    }
    return index;
  }
  async function open(id) {
    if (typeof id !== "string" || !sessionId.test(id)) return;
    if (managers.has(id)) return managers.get(id);
    const path = (await (files ??= index())).get(id);
    if (!path) return;
    try {
      const stat = await lstat(path);
      if (!stat.isFile() || stat.size > maxLogBytes || await realpath(path) !== path) return;
      // Opening a writable SessionManager can migrate the original log.
      const [header, ...rows] = parseSessionEntries(await readFile(path, "utf8"));
      if (header?.type !== "session" || header.id !== id || typeof header.cwd !== "string") return;
      const manager = nativeManager(header, rows);
      managers.set(id, manager);
      return manager;
    } catch (error) {
      if (error.code && error.code !== "ENOENT") throw error;
    }
  }

  async function resolve(selection) {
    if (selection.scope !== undefined && selection.scope !== scope) throw Error("Source is outside this Console's agent directory.");
    const manager = await open(selection.sessionId);
    return resolveSelection(selection, manager);
  }

  async function resolveSelection(selection, manager) {
    if (selection.scope !== undefined && selection.scope !== scope) throw Error("Source is outside this Console's agent directory.");
    if (!manager || selection.workspace && manager.getCwd() !== selection.workspace) throw Error("Scoped native session is unavailable.");
    let { branchId, entryId, cutoff } = selection;
    let event;
    if (selection.eventId) {
      event = await eventRequest("event-detail", { sessionId:manager.getSessionId(), workspace:manager.getCwd(), eventId:selection.eventId });
      if (event?.id !== selection.eventId || event.sessionId !== manager.getSessionId() || event.workspace !== manager.getCwd() || !event.targetLog ||
          event.targetLog.sessionId !== event.sessionId || event.targetLog.workspace !== event.workspace)
        throw Error("Scoped Supervisor event has no retained target entry.");
      if (branchId && branchId !== event.targetLog.branchId || entryId && entryId !== event.targetLog.entryId)
        throw Error("Selected branch or entry differs from the Supervisor event.");
      ({ branchId, entryId } = event.targetLog);
      cutoff = new Date(event.at).toISOString();
    }
    branchId ||= manager.getLeafId();
    if (!branchId || !manager.getEntry(branchId)) throw Error("Selected native branch is unavailable.");
    const branch = [];
    const visited = new Set();
    for (let id = branchId; id !== null;) {
      const entry = manager.getEntry(id);
      if (!entry || visited.has(id) || visited.size >= 50_000) throw Error("Native branch is incomplete or exceeds the preview limit.");
      branch.push(entry);
      visited.add(id);
      id = entry.parentId;
    }
    const points = branch.filter(item => item.type === "message" && ["user", "assistant", "toolResult"].includes(item.message.role));
    entryId ||= points.find(item => item.message.role === "assistant" && ["stop", "toolUse"].includes(item.message.stopReason))?.id ?? branchId;
    const chosen = manager.getEntry(entryId);
    if (!chosen || !visited.has(entryId)) throw Error("Selected entry is outside the native branch.");
    if (event && (!visited.has(event.branch) || branch.indexOf(chosen) > branch.findIndex(item => item.id === event.branch)))
      throw Error("Supervisor event branch is unavailable at the selected entry.");
    cutoff ||= new Date(chosen.timestamp).toISOString();
    const source = { scope, sessionId:manager.getSessionId(), branchId, entryId, cutoff };
    assertSource(source, scope);
    if (branch.slice(branch.indexOf(chosen)).some(item => !(Date.parse(item.timestamp) <= Date.parse(cutoff))))
      throw Error("Selected entry falls after the evidence cutoff.");
    return { manager, workspace:manager.getCwd(), source, event, branch:branch.reverse(), points:points.slice(0, 100).map(item => ({
      id:item.id, at:item.timestamp, role:item.message.role,
    })) };
  }
  return {
    resolve,
    discoveryIndex:(id, signal) => discoveryIndex(root, id, signal),
    readDiscoveryLog,
    resolveDiscovery:resolveSelection,
    async unchanged(path, stat) {
      try { return sameFile(stat, await retainedFile(path)); }
      catch { return false; }
    },
    async search(query) {
      const results = [];
      const needle = query.trim().toLowerCase();
      const candidates = [...(await (files ??= index())).entries()].filter(([,path]) => path).sort((a,b) => b[1].split(/[\\/]/).at(-1).localeCompare(a[1].split(/[\\/]/).at(-1)));
      for (const [id] of candidates) {
        const manager = await open(id);
        if (!manager) continue;
        const name = manager.getSessionName() || id;
        const workspace = manager.getCwd();
        if ([name, workspace, id].some(value => value.toLowerCase().includes(needle))) results.push({ id, name, workspace });
        if (results.length === 30) break;
      }
      return results;
    },
  };
}
