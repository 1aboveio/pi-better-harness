// Run from the repo root: node --import tsx --test packages/pi-better-ssh/test/real-master.mjs
// Requires local OpenSSH client/server, tmux and lsof. Uses loopback and disposable keys.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { startInstalledSsh } from "../../pi-better-server/test/support/installed-embedded-ssh.mjs";

async function until(message, check) {
  const deadline = Date.now() + 12000;
  do {
    const result = check();
    if (result) return result;
    await delay(50);
  } while (Date.now() < deadline);
  assert.fail(message);
}

const ownerCode = `
  import { startLoginServer } from './packages/pi-better-ssh/src/login-server.ts';
  const [root, control, mode] = process.argv.slice(1);
  const host = 'embedded-fixture';
  const guard = await startLoginServer(['-S', root + '/socket', '-f', '/dev/null'],
    ['-s', 'login', '/bin/sh', '-c',
      'ssh -f -N -M -S "$1" -o ControlPersist=no -o BatchMode=yes -- "$2" || exit 1; exec /bin/sh',
      'fixture', control, host], root, () => {}, {control, host}, mode === 'expiry' ? 6 : undefined);
  process.once('message', async () => { await guard.checkMaster(); process.send('registered'); });
`;

for (const mode of ["death", "expiry", "mismatch"]) test(`detached SSH master: ${mode}`, async () => {
  const root = mkdtempSync("/tmp/pi-master-");
  const env = { HOME: root, PATH: process.env.PATH, TMUX: "", TMUX_TMPDIR: root, TERM: "xterm-256color" };
  const control = join(root, "control");
  const host = "embedded-fixture";
  const run = (file, args) => spawnSync(file, args, { env, encoding: "utf8", timeout: 1500, killSignal: "SIGKILL" });
  const tmux = command => run("tmux", ["-S", join(root, "socket"), command]);
  const check = () => run("ssh", ["-F", "/dev/null", "-S", control, "-O", "check", "--", host]);
  let pid, owner, sshd;
  function state() {
    const ps = run("/bin/ps", ["-ww", "-p", String(pid), "-o", "tty=,stat=,args="]);
    if (ps.status === 1 && !ps.stdout.trim()) return;
    assert.equal(ps.status, 0);
    assert(ps.stdout.includes(`-M -S ${control} `) && ps.stdout.includes(host), "unexpected PID owner");
    const [tty, status] = ps.stdout.trim().split(/\s+/);
    assert.match(tty, /^\?+$/);
    return status;
  }
  try {
    sshd = await startInstalledSsh(root, env, until);
    Object.assign(env, sshd.managedEnvironment());
    owner = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", ownerCode, root, control, mode],
      { env, stdio: ["ignore", "ignore", "inherit", "ipc"] });
    pid = await until("master not ready", () => existsSync(control) && Number(check().stderr.match(/pid=(\d+)/)?.[1]));
    assert(pid > 1 && state());
    assert.equal(sshd.authentications(), 1);
    const registered = once(owner, "message", { signal: AbortSignal.timeout(5000) });
    owner.send("register");
    assert.deepEqual(await registered.then(args => args[0]), "registered");
    const tcp = run("lsof", ["-nP", "-a", "-p", String(pid), "-iTCP", "-sTCP:ESTABLISHED", "-Fn"]);
    assert.equal(tcp.status, 0);
    assert.match(tcp.stdout, /n127\.0\.0\.1:\d+->127\.0\.0\.1:\d+/);
    assert.equal(tmux("has-session").status, 0);
    process.kill(pid, "SIGSTOP");
    await until("master not stopped", () => state()?.includes("T"));
    assert.equal(check().error?.code, "ETIMEDOUT");

    if (mode === "mismatch") {
      const helper = readFileSync(new URL("../src/master-guard.mjs", import.meta.url), "utf8");
      const invoke = (action, value) => execFileSync(process.execPath,
        ["--input-type=module", "-e", helper, "--", action, control, host, value], { env, encoding: "utf8", timeout: 5000 });
      const record = JSON.parse(invoke("capture", String(pid)));
      assert.equal(record.pid, pid);
      invoke("close", JSON.stringify({ ...record, start: "different start" }));
      assert(state().includes("T"), "wrong start token authorized SIGKILL");
      renameSync(control, `${control}.old`);
      let contacted = false;
      const replacement = createServer(socket => { contacted = true; socket.destroy(); });
      try {
        replacement.listen(control);
        await once(replacement, "listening");
        owner.kill("SIGKILL");
        await until("guard did not finish", () => tmux("has-session").status === 1);
        assert.equal(contacted, false);
        assert(state().includes("T"), "replacement socket authorized SIGKILL");
      } finally { replacement.close(); }
      return;
    }

    assert(owner.kill(mode === "death" ? "SIGKILL" : "SIGSTOP"));
    await until("private server still running", () => tmux("has-session").status === 1);
    await until("detached SSH master still running", () => !state());
    assert(!existsSync(control));
    if (mode === "expiry") assert.equal(owner.signalCode, null);
  } finally {
    if (owner && owner.exitCode === null && owner.signalCode === null) owner.kill("SIGKILL");
    try {
      if (pid > 1 && state()) process.kill(pid, "SIGKILL");
    } finally {
      tmux("kill-server");
      await sshd?.close();
      rmSync(root, { recursive: true, force: true });
    }
  }
});