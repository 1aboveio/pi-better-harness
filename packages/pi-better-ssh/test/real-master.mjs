// Run from the repo root: node --import tsx --test packages/pi-better-ssh/test/real-master.mjs
// Requires local OpenSSH client/server, tmux and lsof. Uses loopback and disposable keys.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import test from "node:test";
import { setImmediate as nextTurn, setTimeout as delay } from "node:timers/promises";
import { startInstalledSsh } from "../../pi-better-server/test/support/installed-embedded-ssh.mjs";

async function until(message, check) {
  const deadline = performance.now() + 12000;
  do {
    const result = check();
    if (result) return result;
    await delay(50);
  } while (performance.now() < deadline);
  assert.fail(message);
}

function checked(result, command, statuses = [0]) {
  if (result.error) throw new Error(`${command}: ${result.error.message}`, { cause: result.error });
  assert(statuses.includes(result.status), `${command} failed (${result.signal ?? result.status}): ${result.stderr.trim()}`);
  return result;
}

const lifetime = 8;
const ownerCode = `
  import { startLoginServer } from './packages/pi-better-ssh/src/login-server.ts';
  const [root, control, mode] = process.argv.slice(1);
  const host = 'embedded-fixture';
  const guard = await startLoginServer(['-S', root + '/socket', '-f', '/dev/null'],
    ['-s', 'login', '/bin/sh', '-c',
      'ssh -f -N -M -S "$1" -o ControlPersist=no -o BatchMode=yes -o ConnectTimeout=5 -- "$2" 2>"$3" || exit 1; exec /bin/sh',
      'fixture', control, host, root + '/login.log'], root, () => {}, {control, host}, mode === 'expiry' ? ${lifetime} : undefined);
  process.on('message', async message => {
    if (message === 'release') guard.release();
    if (message === 'register') {
      await guard.checkMaster();
      process.send('registered');
    }
  });
  process.send('ready');
`;

for (const mode of ["responsive", "death", "expiry", "mismatch"]) test(`detached SSH master: ${mode}`, async t => {
  const root = mkdtempSync("/tmp/pi-master-");
  const env = { HOME: root, PATH: process.env.PATH, TMUX: "", TMUX_TMPDIR: root, TERM: "xterm-256color", LC_ALL: "C" };
  const control = join(root, "control");
  const host = "embedded-fixture";
  const run = (file, args, timeout = 1500) => spawnSync(file, args, { env, encoding: "utf8", timeout, killSignal: "SIGKILL" });
  const tmux = command => checked(run("tmux", ["-S", join(root, "socket"), command]), `tmux ${command}`, [0, 1]).status;
  const hasSession = () => tmux("has-session") === 0;
  const mux = command => run("ssh", ["-F", "/dev/null", "-S", control, "-O", command, "--", host]);
  let pid, owner, ownerClosed, ownerError, sshd, replacement;
  let failed = false;

  function ps(pid, columns) {
    const result = run("/bin/ps", ["-ww", "-p", String(pid), "-o", columns]);
    if (!result.error && result.status === 1 && !result.stdout && !result.stderr) return "";
    return checked(result, `ps ${pid}`).stdout.trim();
  }
  function masterState() {
    const row = ps(pid, "tty=,stat=,args=");
    if (!row) return;
    const [tty, status] = row.split(/\s+/);
    if (status.startsWith("Z")) return;
    assert(row.includes(`-M -S ${control} `) && row.endsWith(` -- ${host}`), `unexpected process at master PID ${pid}: ${row}`);
    assert.match(tty, /^\?+$/, "SSH master must be detached from the tmux pane");
    return status;
  }
  function connections() {
    const result = run("lsof", ["-nP", "-a", "-p", String(pid), "-iTCP", "-sTCP:ESTABLISHED", "-Fn"], 3000);
    // Both lsof implementations return 1 with no output when the filter matches nothing.
    if (!result.error && result.status === 1 && !result.stdout && !result.stderr) return [];
    return checked(result, `lsof for SSH master ${pid}`).stdout.split("\n")
      .filter(line => line.startsWith("n")).map(line => line.slice(1));
  }
  function requireOwner() {
    if (ownerError) throw new Error(`Login owner failed: ${ownerError.message}`, { cause: ownerError });
    assert(owner.exitCode === null && owner.signalCode === null,
      `Login owner exited during setup (${owner.signalCode ?? owner.exitCode})`);
  }
  const send = message => new Promise((resolve, reject) => owner.send(message, error => error ? reject(error) : resolve()));

  try {
    checked(run("tmux", ["-V"]), "tmux -V");
    sshd = await startInstalledSsh(root, env, until);
    Object.assign(env, sshd.managedEnvironment());
    const started = performance.now();
    owner = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", ownerCode, root, control, mode],
      { env, stdio: ["ignore", "ignore", "inherit", "ipc"] });
    ownerClosed = new Promise(resolve => owner.once("close", resolve));
    owner.on("error", error => { ownerError = error; });
    const messages = new Set();
    owner.on("message", message => messages.add(message));
    await until("Login owner did not start the private tmux server", () => { requireOwner(); return messages.has("ready"); });
    pid = await until("SSH master did not open its private control socket", () => {
      requireOwner();
      if (!existsSync(control)) return;
      const result = checked(mux("check"), "ssh -O check", [0, 255]);
      if (result.status === 0) return Number(result.stderr.match(/pid=(\d+)/)?.[1]);
    });
    assert(pid > 1 && masterState(), "Expected a live, detached SSH master");
    const [connection, ...others] = connections();
    assert.match(connection ?? "", /^127\.0\.0\.1:\d+->127\.0\.0\.1:\d+$/, "Expected one established loopback SSH connection");
    assert.deepEqual(others, []);
    await until("Loopback sshd did not log authentication", () => sshd.authentications() > 0);
    assert.equal(sshd.authentications(), 1);
    assert(hasSession(), "Private tmux session did not start");

    const assertConnected = message => assert.deepEqual(connections(), [connection], message);
    const ownerSuspended = () => ps(owner.pid, "stat=").startsWith("T");
    // The guard subtracts elapsed whole Bash SECONDS after registration.
    const earliestExpiry = started + (lifetime - 1) * 1000;
    if (mode === "responsive") {
      const login = checked(run("ssh", ["-F", "/dev/null", "-T", "-S", control, "-o", "ControlMaster=no",
        "-o", "ProxyCommand=false", "--", host, 'printf "%s\\n" "$SSH_CONNECTION"'], 5000), "SSH login over the master");
      assert.equal(login.stdout.trim(), connection.replace(/:|->/g, " "));
      // Release without registering a PID so only the graceful exit path can succeed.
      await send("release");
    } else {
      await send("register");
      await until("Login owner did not register the SSH master", () => { requireOwner(); return messages.has("registered"); });
      process.kill(pid, "SIGSTOP");
      await until("SSH master did not stop", () => masterState()?.startsWith("T"));
      if (mode === "expiry") {
        assert(owner.kill("SIGSTOP"), "Could not suspend the login owner");
        await until("Login owner did not stop", ownerSuspended);
      }
      const stalled = mux("check");
      assert.equal(stalled.error?.code, "ETIMEDOUT", `Stopped master answered ssh -O check: ${stalled.stderr}`);
    }

    if (mode === "mismatch") {
      const helper = readFileSync(new URL("../src/master-guard.mjs", import.meta.url), "utf8");
      const invoke = (action, value) => execFileSync(process.execPath,
        ["--input-type=module", "-e", helper, "--", action, control, host, value],
        { env, encoding: "utf8", timeout: 5000, killSignal: "SIGKILL" });
      const identity = invoke("capture", String(pid));
      assert(identity, "Guard could not capture the original master identity");
      const record = JSON.parse(identity);
      assert.equal(record.pid, pid);
      invoke("close", JSON.stringify({ ...record, start: "different start" }));
      assertConnected("Wrong start token closed the original SSH connection");
      assert(masterState()?.startsWith("T"), "Wrong start token authorized SIGKILL");

      renameSync(control, `${control}.old`);
      let contacted = false;
      replacement = createServer(socket => { contacted = true; socket.destroy(); });
      await once(replacement.listen(control), "listening");
      assert(owner.kill("SIGKILL"), "Could not kill the login owner");
      await until("Guard did not close tmux after finding a replacement socket", () => !hasSession());
      await nextTurn();
      assert.equal(contacted, false, "Guard contacted the replacement control socket");
      assertConnected("Replacement socket closed the original SSH connection");
      assert(masterState()?.startsWith("T"), "Replacement socket authorized SIGKILL");
      return;
    }

    if (mode === "death") assert(owner.kill("SIGKILL"), "Could not kill the login owner");
    if (mode === "expiry") {
      await delay(Math.max(0, earliestExpiry - 1000 - performance.now()));
      assert(performance.now() < earliestExpiry, "Fixture did not reach the pre-expiry check in time");
      assert(ownerSuspended(), "Login owner left suspension before expiry");
      assert(hasSession(), "Private tmux session closed before expiry");
      assertConnected("Original SSH connection closed before expiry");
    }
    await until("Private tmux session stayed open after guard shutdown", () => {
      if (hasSession()) return false;
      if (mode === "expiry") assert(performance.now() >= earliestExpiry, "Guard shut down before expiry");
      return true;
    });
    await until(`Original SSH connection ${connection} stayed established`, () => !connections().includes(connection));
    await until("Detached SSH master stayed alive after guard shutdown", () => !masterState());
    assert(!existsSync(control), "Original SSH control socket was left behind");
    if (mode === "expiry") assert(ownerSuspended(), "Login owner was no longer suspended after expiry");
  } catch (error) {
    failed = true;
    for (const name of ["login.log", "live-sshd.log"]) {
      try {
        const log = readFileSync(join(root, name), "utf8").trim();
        if (log) t.diagnostic(`${name}:\n${log}`);
      } catch (readError) {
        if (readError.code !== "ENOENT") t.diagnostic(`Could not read ${name}: ${readError.message}`);
      }
    }
    throw error;
  } finally {
    const cleanupErrors = [];
    for (const cleanup of [
      async () => {
        if (owner?.exitCode === null && owner.signalCode === null) owner.kill("SIGKILL");
        await ownerClosed;
      },
      () => { if (owner) tmux("kill-server"); },
      () => {
        if (pid > 1 && masterState()) {
          try { process.kill(pid, "SIGKILL"); }
          catch (error) { if (error.code !== "ESRCH") throw error; }
        } else if (!pid && existsSync(control)) {
          checked(mux("exit"), "Cleanup ssh -O exit");
        }
      },
      () => replacement?.listening && new Promise(resolve => replacement.close(resolve)),
      () => sshd?.close(),
      () => rmSync(root, { recursive: true, force: true }),
    ]) {
      try { await cleanup(); }
      catch (error) { cleanupErrors.push(error); t.diagnostic(`Cleanup error: ${error.message}`); }
    }
    if (!failed && cleanupErrors.length) throw new AggregateError(cleanupErrors, "SSH fixture cleanup failed");
  }
});