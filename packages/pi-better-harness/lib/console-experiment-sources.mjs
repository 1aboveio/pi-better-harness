import { lstat, readFile, readdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { parseSessionEntries } from "@earendil-works/pi-coding-agent";
import { assertSource } from "./experiment-spec.mjs";

const sessionId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const logName = /_([a-f0-9-]{36})\.jsonl$/i;
const maxLogBytes = 64 * 1024 * 1024;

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
      const byId = new Map(rows.filter(row => row.id).map(row => [row.id, row]));
      const manager = { getSessionId:() => id, getCwd:() => header.cwd, getEntry:entry => byId.get(entry),
        getLeafId:() => [...byId.keys()].at(-1), getSessionName:() => rows.findLast(row => row.type === "session_info")?.name };
      managers.set(id, manager);
      return manager;
    } catch (error) {
      if (error.code && error.code !== "ENOENT") throw error;
    }
  }

  async function resolve(selection) {
    if (selection.scope !== undefined && selection.scope !== scope) throw Error("Source is outside this Console's agent directory.");
    const manager = await open(selection.sessionId);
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
