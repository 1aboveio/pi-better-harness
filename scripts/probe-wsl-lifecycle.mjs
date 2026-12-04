import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const self = fileURLToPath(import.meta.url);
const [mode, directory, operation, ...rest] = process.argv.slice(2);

function run(file, args, options = {}) {
  const result = spawnSync(file, args, { timeout: 30000, ...options });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stderr?.toString() || `${file}: ${result.status}`);
  return result.stdout;
}

if (mode === "launcher") {
  // Match the proposed trusted Linux Node -> bwrap boundary, including inherited fds.
  const result = spawnSync("/usr/bin/bwrap", ["--ro-bind", "/", "/", "--bind", directory, directory,
    "--dev", "/dev", "--unshare-pid", "--proc", "/proc", "--unshare-net", "--die-with-parent",
    "--", process.execPath, self, operation, directory], { stdio: "inherit" });
  if (result.error) throw result.error;
  process.exit(result.status ?? 1);
}
if (mode === "echo") {
  const input = readFileSync(0);
  writeFileSync(1, input);
  process.exit(37);
}
if (mode === "task") {
  const child = spawn(process.execPath, [self, "leaf", directory], { stdio: "inherit" });
  child.on("exit", code => process.exit(code ?? 1));
} else if (mode === "leaf") {
  writeFileSync(join(directory, "ready"), "ready");
  // Bound even an orphan's lifetime on this disposable runner.
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline && !existsSync(join(directory, "stop"))) await delay(100);
} else if (mode === "owner") {
  const relay = spawn(operation, rest, { stdio: "ignore", detached: process.env.PROBE_DETACHED === "yes" });
  writeFileSync(join(directory, "relay"), String(relay.pid));
} else if (mode === "inspect") {
  // Inspect from the distro's outer PID namespace. Match complete arguments and
  // the unique per-case directory so the observer cannot count itself.
  const { readdirSync } = await import("node:fs");
  const roles = [];
  for (const entry of readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const args = readFileSync(`/proc/${entry}/cmdline`, "utf8").split("\0");
      if (args[1] === self && ["launcher", "task", "leaf"].includes(args[2]) && args[3] === directory) {
        roles.push(args[2]);
      }
    } catch (error) {
      if (!["ENOENT", "ESRCH", "EACCES"].includes(error.code)) throw error;
    }
  }
  console.log(JSON.stringify(roles.sort()));
} else {
  assert.equal(process.platform, "win32");
  const system = join(process.env.SystemRoot, "System32");
  const wsl = join(system, "wsl.exe");
  const prefix = ["-d", "HarnessDebian", "-u", "harness", "--exec"];
  const linuxPath = path => run(wsl, [...prefix, "/usr/bin/wslpath", "-a", path]).toString().trim();
  const script = linuxPath(self);
  const root = mkdtempSync(join(tmpdir(), "wsl lifecycle "));
  const linux = linuxPath(root);
  const node = [...prefix, "/usr/local/bin/node", script];
  const inspect = () => JSON.parse(run(wsl, [...node, "inspect", linux]));
  const survivors = {};
  try {
    const input = Buffer.alloc(20 * 1024 * 1024);
    for (let index = 0; index < input.length; index++) input[index] = index % 256;
    const echo = [...node, "launcher", linux, "echo"];
    const result = spawnSync(wsl, echo, { input, timeout: 30000, maxBuffer: input.length + 4096 });
    if (result.error) throw result.error;
    assert.equal(result.status, 37, result.stderr?.toString());
    assert.ok(input.equals(result.stdout), "binary stdout differs");
    const log = join(root, "stdout.bin");
    const fd = openSync(log, "w");
    try {
      const logged = spawnSync(wsl, echo, { input, timeout: 30000, stdio: ["pipe", fd, "pipe"] });
      assert.equal(logged.status, 37, logged.error?.message ?? logged.stderr?.toString());
    } finally {
      closeSync(fd);
    }
    assert.ok(input.equals(readFileSync(log)), "redirected file differs");
    console.log("20 MiB binary stdin/EOF, stdout, log handle and exit 37 passed.");
    for (const target of ["relay", "owner", "detached-owner"]) {
      const owner = spawn(process.execPath, [self, "owner", root, wsl, ...node, "launcher", linux, "task"],
        { stdio: "ignore", env: { ...process.env, PROBE_DETACHED: target === "detached-owner" ? "yes" : "no" } });
      try {
        const deadline = Date.now() + 15000;
        while (!existsSync(join(root, "ready")) && Date.now() < deadline) await delay(100);
        assert.deepEqual(inspect(), ["launcher", "leaf", "task"]);
        const pid = target === "relay" ? Number(readFileSync(join(root, "relay"), "utf8")) : owner.pid;
        const args = ["/PID", String(pid), "/F"];
        if (target === "relay") args.push("/T");
        run(join(system, "taskkill.exe"), args);
        await delay(2000);
        survivors[target] = inspect();
        console.log(`After Windows ${target} exit, surviving Linux processes: ${JSON.stringify(survivors[target])}`);
      } finally {
        writeFileSync(join(root, "stop"), "stop");
        const deadline = Date.now() + 10000;
        while (inspect().length && Date.now() < deadline) await delay(100);
        assert.deepEqual(inspect(), [], "fixture cleanup");
        for (const marker of ["stop", "ready", "relay"]) rmSync(join(root, marker), { force: true });
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  assert.deepEqual(survivors, { relay: [], owner: [], "detached-owner": [] }, "cross-OS cancellation gate");
}
