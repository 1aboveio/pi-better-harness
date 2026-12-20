import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, rmdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { userInfo } from "node:os";
import { join } from "node:path";

export async function startInstalledSsh(root, env, until) {
  const listener = createServer();
  await new Promise((resolve, reject) => listener.once("error", reject).listen(0, "127.0.0.1", resolve));
  const { port } = listener.address();
  await new Promise(resolve => listener.close(resolve));
  const log = join(root, "live-sshd.log"), client = join(root, "ssh-client"), host = join(root, "ssh-host");
  const known = join(root, "ssh-known-hosts");
  const socketRoot = join("/tmp", `pi-ssh-${process.getuid()}`);
  const socketRootExisted = existsSync(socketRoot);
  for (const file of [client, host]) execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", file], { env });
  writeFileSync(known, `[127.0.0.1]:${port} ${readFileSync(`${host}.pub`, "utf8")}`, { mode: 0o600 });
  const user = userInfo().username;
  const daemon = spawn("/usr/sbin/sshd", ["-D", "-e", "-f", "/dev/null", "-h", host, "-p", String(port),
    "-o", "ListenAddress=127.0.0.1", "-o", `PidFile=${join(root, "ssh.pid")}`, "-o", `AuthorizedKeysFile=${client}.pub`,
    "-o", `AllowUsers=${user}`, "-o", "StrictModes=no", "-o", "UsePAM=no", "-o", "PasswordAuthentication=no"],
    { env, stdio: ["ignore", "ignore", "pipe"] });
  const exited = new Promise(resolve => {
    daemon.once("error", error => { appendFileSync(log, String(error)); resolve(); });
    daemon.once("exit", resolve);
  });
  daemon.stderr.on("data", bytes => appendFileSync(log, bytes));
  const close = async () => {
    daemon.kill();
    await exited;
    // The installed SSH frontend uses its short per-user socket path for this
    // long fixture agent directory. Remove a root created for this run once empty.
    if (!socketRootExisted && existsSync(socketRoot)) rmdirSync(socketRoot);
  };
  try {
    await until(`Loopback sshd did not listen, see ${log}`, () => existsSync(log) && readFileSync(log, "utf8").includes("Server listening"));
  } catch (error) {
    await close();
    throw error;
  }
  const target = { host: "127.0.0.1", port, user, identity_file: client,
    options: { IdentitiesOnly: "yes", UserKnownHostsFile: known, StrictHostKeyChecking: "yes" } };
  return { close, async connection(host, reused) {
    const response = await host.tool("remote_bash", { ...target, command: 'printf "%s\\n" "$SSH_CONNECTION"', timeout: 5 });
    assert.equal(response.isError, false, JSON.stringify(response));
    const { exitCode, output, mux } = response.result.details;
    assert.equal(exitCode, 0, JSON.stringify(response));
    assert.equal(mux.reused, reused);
    const connection = output.trim();
    assert.match(connection, /^127\.0\.0\.1 \d+ 127\.0\.0\.1 \d+$/);
    return connection;
  }, async stop(host) {
    const stopped = await host.tool("ssh_mux", { action: "stop", ...target });
    assert.equal(stopped.isError, false, JSON.stringify(stopped));
  }, authentications() { return (readFileSync(log, "utf8").match(/Accepted publickey/g) ?? []).length; } };
}
