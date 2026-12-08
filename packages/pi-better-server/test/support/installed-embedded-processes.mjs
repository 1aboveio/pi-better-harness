import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";

export function fixtureProcesses(root, foregroundPids = []) {
  const output = execFileSync("ps", ["-ww", "-axo", "pid=,ppid=,args="], { encoding: "utf8" });
  const table = output.trimEnd().split("\n").map(line => {
    const [, pid, parent, args] = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    return { pid: Number(pid), parent: Number(parent), args };
  });
  const selected = new Set([...foregroundPids, ...table.filter(row => row.pid !== process.pid && row.args.includes(`${root}/`)).map(row => row.pid)]);
  for (;;) {
    const size = selected.size;
    for (const row of table) if (selected.has(row.parent)) selected.add(row.pid);
    if (selected.size === size) break;
  }
  return table.filter(row => selected.has(row.pid));
}

export function inspectEmbedded(root, foregroundPids, taskPids, report, worker) {
  const observed = fixtureProcesses(root, foregroundPids);
  report.processes = observed;
  const expected = [...foregroundPids, ...taskPids];
  if (worker) {
    const subagents = dirname(worker.extension);
    const workerRuntime = observed.find(row => row.pid === worker.parent);
    assert.ok(workerRuntime?.args.includes(`${join(subagents, "child-runtime.mjs")} --runtime-generation-lease `));
    const supervisor = observed.find(row => row.pid === workerRuntime.parent);
    assert.ok(supervisor?.args.includes(`${join(subagents, "direct-worker.mjs")} --runtime-generation-lease `));
    assert.equal(supervisor.parent, foregroundPids[0]);
    expected.push(worker.pid, workerRuntime.pid, supervisor.pid);
  }
  // Linux can expose a synchronous task start-time lookup between ps and lsof.
  // Only recognize that exact leaf command from a foreground we started.
  const lookups = observed.filter(row => {
    if (process.platform !== "linux" || !foregroundPids.includes(row.parent) || observed.some(child => child.parent === row.pid)) return false;
    const match = /^(?:\/usr\/bin\/|\/bin\/)?ps -o lstart= -p ([1-9]\d*)$/.exec(row.args);
    if (!match || !taskPids.includes(Number(match[1])) || expected.includes(row.pid)) return false;
    const proc = `/proc/${row.pid}`;
    try { return realpathSync(`${proc}/exe`) === realpathSync("/usr/bin/ps"); }
    catch (error) {
      if (error.code !== "ENOENT") throw error;
      try {
        const stat = readFileSync(`${proc}/stat`, "utf8");
        return stat[stat.lastIndexOf(")") + 2] === "Z";
      } catch (statError) { if (statError.code === "ENOENT") return true; throw statError; }
    }
  });
  report.processIdentityLookups = lookups;
  const processes = observed.filter(row => !lookups.includes(row));
  assert.deepEqual(processes.map(row => row.pid).sort(), expected.sort(),
    `Expected only the Pi foregrounds and admitted task processes: ${JSON.stringify(processes)}`);

  const files = execFileSync("lsof", ["-nP", "-a", "-p", processes.map(row => row.pid).join(","), "-F", "pftn"], { encoding: "utf8" });
  const nodes = new Set();
  const sockets = [];
  let pid, fd, type;
  for (const field of files.trimEnd().split("\n")) {
    const value = field.slice(1);
    switch (field[0]) {
      case "p": pid = Number(value); break;
      case "f": fd = value; type = undefined; break;
      case "t": type = value; break;
      case "n":
        if (fd === "txt" && /\/node$/.test(value) && realpathSync(value) === realpathSync(process.execPath)) nodes.add(pid);
        if (["unix", "IPv4", "IPv6"].includes(type)) sockets.push({ pid, type, name: value });
        break;
    }
  }
  report.hostNodePids = [...nodes];
  report.sockets = sockets;
  assert.deepEqual([...nodes].sort(), processes.map(row => row.pid).sort(), "All observed execution must use the host Node image");
  assert.ok(sockets.every(({ type, name }) => type === "unix" && /^(?:->|\(none\)$|type=)/.test(name)),
    `Unexpected network or named local socket: ${JSON.stringify(sockets)}`);
  report.runtimeArtifacts = ["managed-runtime", "server", "server-registration-v1.json", "daemon-owner", "guardian-owner"]
    .filter(path => existsSync(join(root, "agent", path)));
  assert.deepEqual(report.runtimeArtifacts, []);
}
