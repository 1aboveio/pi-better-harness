import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";

export async function until(label, lookup, timeout = 15_000) {
  const deadline = performance.now() + timeout;
  while (performance.now() < deadline) {
    const value = await lookup();
    if (value) return value;
    await delay(20);
  }
  throw new Error(`${label}: timed out after ${timeout} ms`);
}

export function workerReady({ entered, defaultMarker }) {
  if (!existsSync(entered) || !existsSync(defaultMarker)) return;
  const raw = readFileSync(entered, "utf8");
  const marker = readFileSync(defaultMarker, "utf8");
  if (!raw || !marker) return;
  const entry = JSON.parse(raw);
  assert.ok(Number.isSafeInteger(entry.pid) && entry.pid > 0, "invalid worker PID");
  assert.equal(String(entry.pid), marker, "worker and default extension PID mismatch");
  return entry;
}

export function launchPi({ pi, args, cwd, env, sessionFile, stderr }) {
  const start = performance.now();
  const child = spawn(process.execPath, [pi, ...args, ...(sessionFile ? ["--session", sessionFile] : [])], {
    cwd, env, stdio: ["pipe", "pipe", stderr],
  });
  const events = [];
  let exit, sequence = 0, closing;
  const exited = new Promise(resolve => {
    child.once("error", error => resolve(exit = { error: error.message }));
    child.once("close", (code, signal) => resolve(exit ??= { code, signal }));
  });
  child.stdin.on("error", () => {});
  createInterface({ input: child.stdout }).on("line", line => {
    try { events.push({ at: performance.now(), data: JSON.parse(line) }); } catch { /* Pi can print startup messages before RPC. */ }
  });
  const find = (name, match, offset = 0, timeout) => until(name, () => {
    if (exit) throw new Error(`Pi ${child.pid} exited at ${name}: ${JSON.stringify(exit)}`);
    return events.slice(offset).find(({ data }) => match(data));
  }, timeout);
  async function rpc(type, fields = {}, timeout) {
    const id = `${++sequence}`;
    const sent = performance.now();
    child.stdin.write(`${JSON.stringify({ id, type, ...fields })}\n`);
    const { at, data } = await find(`RPC ${type}`, row => row.type === "response" && row.id === id, 0, timeout);
    assert.ok(data.success, `RPC ${type}: ${data.error ?? "failed"}`);
    return { result: data.data, ackMs: at - sent };
  }
  return {
    pid: child.pid, events, find, rpc, start,
    async mode(expected) {
      const components = ["backgroundTasks", "subagents"];
      return until("installed Background and Subagent backend", async () => {
        const offset = events.length;
        await rpc("prompt", { message: "/kv-mode" });
        const { data } = await find("runtime mode reply", row => row.type === "extension_ui_request" && row.message?.startsWith("kv-mode "), offset);
        const statuses = JSON.parse(data.message.slice("kv-mode ".length));
        const backends = components.map(component => statuses.find(status => status.component === component)?.backend);
        const unavailable = statuses.find(status => components.includes(status.component) && status.availability?.[expected]?.status === "unavailable");
        assert.ok(!unavailable, `installed ${expected} backend unavailable: ${JSON.stringify(statuses)}`);
        if (backends.some(backend => !backend || backend === "pending")) return;
        assert.deepEqual(backends, [expected, expected], "installed execution backend mismatch");
        return statuses;
      }, 65_000);
    },
    close() {
      return closing ??= (async () => {
        child.stdin.end();
        const kill = setTimeout(() => child.kill("SIGKILL"), 5_000);
        try { assert.deepEqual(await exited, { code: 0, signal: null }, `Pi ${child.pid} shutdown failed`); }
        finally { clearTimeout(kill); }
      })();
    },
  };
}
