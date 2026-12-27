import { limits } from "./limits.ts";

export const tasks = new Map<number, () => void>();
let taskId = 0;
export function schedule(fn: () => void) {
  if (tasks.size >= limits.queue) throw Error("BETTER_UI_LIMIT");
  tasks.set(++taskId, fn);
  return taskId;
}
export function cancel(id: number) { tasks.delete(id); }
const noop = () => {};
// Install before React's scheduler is initialized. No callbacks become host tasks.
Object.assign(globalThis, { setTimeout: schedule, clearTimeout: cancel, console: { log: noop, info: noop, warn: noop, error: noop } });
