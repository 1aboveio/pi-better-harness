import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, linkSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ensurePrivateDirectory, privateDirectory } from "./generation.ts";

const taskId = /^bg_direct_[a-z0-9]+_[a-z0-9]+_\d+$/;
const states = ["running", "succeeded", "failed", "cancelled", "timed_out"] as const;
export interface TaskObservation { id: string; sessionId: string; workspace: string; status: string; exitCode?: number | null }
const filename = (agent: string, id: string) => join(agent, "runtime-task-records-wave0", `${id}.json`);

/** A producer owns only fresh records it published itself. Readers only open one known ID. */
export function taskRecordWriter(agent: string) {
  const last = new Map<string, { observation: string; sessionId: string; workspace: string }>();
  return (task: TaskObservation) => {
    if (!taskId.test(task.id) || !states.some(status => status === task.status)) return;
    const previous = last.get(task.id);
    const value = { version: 1, id: task.id, sessionId: task.sessionId, workspace: task.workspace, status: task.status, exitCode: task.exitCode ?? null };
    const observation = JSON.stringify(value);
    if (previous?.observation === observation) return;
    if (previous && (previous.sessionId !== task.sessionId || previous.workspace !== task.workspace)) throw new Error("Task record owner changed");
    const path = filename(agent, task.id);
    ensurePrivateDirectory(join(agent, "runtime-task-records-wave0"));
    const draft = `${path}.${randomUUID()}.tmp`;
    writeFileSync(draft, observation, { flag: "wx", mode: 0o600 });
    try {
      if (previous) {
        if (readPrivateRecord(path) !== previous.observation) throw new Error("Task record changed outside its owner");
        renameSync(draft, path);
      } else linkSync(draft, path);
      last.set(task.id, { observation, sessionId: task.sessionId, workspace: task.workspace });
    } finally {
      try { unlinkSync(draft); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    }
  };
}

export function observeTaskRecord(agent: string, workspace: string, id: string) {
  if (!taskId.test(id)) throw new Error("Invalid Direct task ID");
  try {
    privateDirectory(join(agent, "runtime-task-records-wave0"));
    const value = JSON.parse(readPrivateRecord(filename(agent, id)));
    if (value?.version !== 1 || value.id !== id || typeof value.workspace !== "string" || typeof value.sessionId !== "string"
        || !value.sessionId || !states.some(status => status === value.status)
        || !(value.exitCode === null || Number.isSafeInteger(value.exitCode))) throw new Error("Unsupported task record");
    if (value.workspace !== workspace) return { status: "unavailable" };
    return { version: 1, id, workspace, sessionId: value.sessionId, status: value.status, exitCode: value.exitCode };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { status: "unavailable" };
    throw error;
  }
}

function readPrivateRecord(path: string) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) || stat.size > 8192) throw new Error("Unsafe task record");
    return readFileSync(fd, "utf8");
  } finally { closeSync(fd); }
}
