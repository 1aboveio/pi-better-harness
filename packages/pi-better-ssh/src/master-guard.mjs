// Run in a short-lived Node process at authentication and at shutdown, including
// when the owning Pi process no longer exists. Never take a PID from disk.
import { execFileSync, spawnSync } from "node:child_process";
import { lstatSync, readFileSync, readlinkSync, statSync, unlinkSync } from "node:fs";
import { basename } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const [action, control, host, value] = process.argv.slice(1);
const uid = process.getuid();

function socketId() {
  const stat = lstatSync(control, { bigint: true });
  if (!stat.isSocket() || stat.uid !== BigInt(uid)) return;
  return `${stat.dev}:${stat.ino}:${stat.ctimeNs}`;
}

function inspect(file, args) {
  return execFileSync(file, args, {
    encoding: "utf8", timeout: 1000, killSignal: "SIGKILL", stdio: ["ignore", "pipe", "ignore"],
    env: { PATH: "/usr/bin:/bin:/usr/sbin", LC_ALL: "C", TZ: "UTC0" },
  });
}

function identity(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 1 || pid > 0x7fffffff) return;
  const socket = socketId();
  if (!socket) return;
  if (process.platform === "linux") {
    const root = `/proc/${pid}`;
    if (statSync(root).uid !== uid || basename(readlinkSync(`${root}/exe`)) !== "ssh") return;
    const argv = readFileSync(`${root}/cmdline`, "utf8").split("\0");
    const master = argv.indexOf("-M");
    if (master < 0 || argv[master + 1] !== "-S" || argv[master + 2] !== control || argv.at(-2) !== host) return;
    const stat = readFileSync(`${root}/stat`, "utf8");
    const start = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
    if (/^\d+$/.test(start)) return { pid, socket, start };
  }
  if (process.platform === "darwin") {
    // OpenSSH binds control.<random> and then links it to the public socket.
    // The kernel retains the original name, unique even within one ps second.
    const names = inspect("/usr/sbin/lsof", ["-nP", "-a", "-p", String(pid), "-U", "-Fn"]);
    const bound = names.split("\n").find(line => line === `n${control}` || line.startsWith(`n${control}.`));
    if (!bound) return;
    const ps = inspect("/bin/ps", ["-ww", "-p", String(pid), "-o", "uid=,lstart=,comm=,args="]);
    const row = ps.trim().match(/^(\d+)\s+(.{24})\s+(\S+)\s+(.+)$/);
    if (!row || Number(row[1]) !== uid || basename(row[3]) !== "ssh") return;
    if (!row[4].includes(` -M -S ${control} `) || !row[4].endsWith(` -- ${host}`)) return;
    return { pid, socket, start: row[2], bound };
  }
}

async function closeMaster() {
  const saved = value ? JSON.parse(value) : undefined;
  // Do not even send an exit request to a replacement control socket.
  if (saved && saved.socket !== socketId()) return;
  const result = spawnSync("ssh", ["-F", "/dev/null", "-S", control, "-O", "exit", "--", host], {
    stdio: "ignore", timeout: 1000, killSignal: "SIGKILL",
  });
  if (result.status === 0 || !saved) return;
  const current = identity(saved.pid);
  if (!current || JSON.stringify(current) !== value || current.socket !== socketId()) return;
  process.kill(current.pid, "SIGKILL");
  // SIGKILL bypasses OpenSSH's socket cleanup. Remove only the original socket
  // after the process is gone, even if Pi cannot clean its private directory.
  for (let attempt = 0; attempt < 20; attempt++) {
    try { process.kill(current.pid, 0); }
    catch (error) {
      if (error.code === "ESRCH" && current.socket === socketId()) unlinkSync(control);
      return;
    }
    await delay(20);
  }
}

try {
  if (action === "capture") {
    const record = identity(Number(value));
    if (record) process.stdout.write(JSON.stringify(record));
  } else if (action === "close") await closeMaster();
} catch {
  // Missing process, socket or proof of ownership: never guess a signal target.
}