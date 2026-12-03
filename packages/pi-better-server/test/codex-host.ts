/**
 * Shared setup for the Codex steer / return / plugin tests: a Codex host is a CODEX_HOME
 * pointed at a mock model, a daemon on a short socket path, and a real app-server.
 */
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DaemonClient } from "../src/client.ts";
import { startCodexDaemon, type CodexDaemon } from "../src/codex/daemon.ts";
import { startMockModel, writeMockConfig, type MockModel } from "./codex-mock-model.ts";

const here = dirname(fileURLToPath(import.meta.url));
export const pkgRoot = join(here, "..");
export const CODEX_BIN = process.env.PI_CODEX_BIN ?? "codex";
export const cleanups: Array<() => Promise<void> | void> = [];

export async function runCleanups(): Promise<void> {
  const errors: unknown[] = [];
  for (const cleanup of cleanups.splice(0).reverse()) {
    try { await cleanup(); } catch (error) { errors.push(error); }
  }
  if (errors.length) throw new AggregateError(errors, "Codex host fixture cleanup failed", { cause: errors[0] });
}

export function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd, encoding: "utf8", stdio: "pipe" }).trim();
}

/** A short path: unix socket paths are capped near 104 bytes. */
export function shortDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(existsSync("/tmp") ? "/tmp" : tmpdir(), prefix)));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

/** A repo with a committed base, a dirty tracked file, an untracked file and an executable. */
export function makeRepo(root: string): string {
  const repo = join(root, "repo");
  mkdirSync(join(repo, "src"), { recursive: true });
  git(repo, "init", "-q", "-b", "feature-x");
  writeFileSync(join(repo, "a.txt"), "one\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "base");
  writeFileSync(join(repo, "a.txt"), "one\ndirty\n");
  writeFileSync(join(repo, "src", "untracked.ts"), "export const x = 1;\n");
  writeFileSync(join(repo, "run.sh"), "#!/bin/sh\necho hi\n");
  chmodSync(join(repo, "run.sh"), 0o755);
  return repo;
}

export interface Host {
  root: string;
  home: string;
  serverDir: string;
  daemon: CodexDaemon;
  client: DaemonClient;
  model: MockModel;
  /** Environment that makes a child process talk to this host as its "local" machine. */
  env: Record<string, string>;
}

/**
 * `provider`: the id of the one provider this host configures (default `mock`).
 * `apiKeyLogin`: the provider requires a Codex sign-in, and the host is signed in with a made-up API key (Codex only stores it; no request is made).
 */
export async function startHost(label: string, provider?: string, options: { apiKeyLogin?: boolean } = {}): Promise<Host> {
  const root = shortDir(`cx-${label}-`);
  const home = join(root, "home");
  const model = await startMockModel();
  let daemon: CodexDaemon | undefined;
  let client: DaemonClient | undefined;
  try {
    writeMockConfig(home, model.port, provider, options.apiKeyLogin === true);
    if (options.apiKeyLogin) {
      const login = spawnSync(CODEX_BIN, ["login", "--with-api-key"], { env: { ...process.env, CODEX_HOME: home }, input: "sk-test-not-a-real-key\n", encoding: "utf8" });
      assert.equal(login.status, 0, login.stderr);
    }
    const serverDir = join(root, "srv");
    daemon = await startCodexDaemon({ serverDir, codex: { bin: CODEX_BIN, home } });
    client = await DaemonClient.connect(daemon.socketPath);
    const ownedDaemon = daemon, ownedClient = client;
    cleanups.push(async () => {
      ownedClient.close();
      await ownedDaemon.stop();
      spawnSync(CODEX_BIN, ["app-server", "daemon", "stop"], { env: { ...process.env, CODEX_HOME: home }, timeout: 30_000 });
      // `daemon stop` leaves the managed copy's pid-update-loop running; it would outlive the test for good.
      spawnSync("pkill", ["-f", `${home}/packages/app-server-daemon`]);
      await model.close();
    });
    return { root, home, serverDir, daemon, client, model, env: { CODEX_HOME: home, PI_SERVER_DIR: serverDir, PI_CODEX_BIN: CODEX_BIN } };
  } catch (error) {
    // Ownership has not reached the normal cleanup stack yet. Preserve the
    // startup error while retiring every resource this partial host acquired.
    try { client?.close(); await daemon?.stop(); }
    catch (cleanupError) { console.error("Partial Codex host cleanup failed:", cleanupError); }
    try { await model.close(); }
    catch (cleanupError) { console.error("Partial Codex model cleanup failed:", cleanupError); }
    throw error;
  }
}

/** Make a real thread on the host: the app-server runs one turn against the mock model. */
export async function createThread(host: Host, cwd: string, firstMessage = "hello from the laptop"): Promise<string> {
  const app = await host.daemon.runtime.client();
  const { thread } = await app.call<{ thread: { id: string } }>("thread/start", { cwd });
  const done = new Promise<void>((resolve) => {
    const off = app.onNotification((n) => {
      if (n.method === "turn/completed" && n.params?.threadId === thread.id) {
        off();
        resolve();
      }
    });
  });
  await app.call("turn/start", { threadId: thread.id, input: [{ type: "text", text: firstMessage, text_elements: [] }] });
  await done;
  await app.call("thread/unsubscribe", { threadId: thread.id });
  return thread.id;
}

export interface CliResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

/** Run a command asynchronously (the daemons under test live in this process and must keep answering). */
export function run(argv: string[], env: Record<string, string> = {}, cwd = pkgRoot): Promise<CliResult> {
  return new Promise((resolve) => {
    const child = spawn(argv[0]!, argv.slice(1), { cwd, env: { ...process.env, PI_BETTER_SERVER_ENABLE_REMOTE: "1", ...env }, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

export const MARKETPLACE = join(pkgRoot, "codex-plugin");

export async function installPlugin(host: Host): Promise<void> {
  const env = { CODEX_HOME: host.home };
  const added = await run([CODEX_BIN, "plugin", "marketplace", "add", MARKETPLACE], env);
  assert.equal(added.code, 0, added.stderr);
  const installed = await run([CODEX_BIN, "plugin", "add", "pi-remote@pi-remote", "--json"], env);
  assert.equal(installed.code, 0, installed.stderr);
  assert.equal(JSON.parse(installed.stdout).pluginId, "pi-remote@pi-remote");
  const listed = await run([CODEX_BIN, "plugin", "list"], env);
  assert.match(listed.stdout, /pi-remote@pi-remote\s+installed, enabled/);
}

export const REMOTE_CLI = ["node", "--import", "tsx", join(pkgRoot, "src", "remote-cli.ts"), "--agent", "codex"];

export function remote(args: string[], env: Record<string, string> = {}): Promise<CliResult> {
  return run([...REMOTE_CLI, ...args], env);
}

/** An executable `pi-remote` for the Codex plugin to call: runs the CLI from this checkout. */
export function writePiRemoteWrapper(dir: string): string {
  const file = join(dir, "pi-remote");
  writeFileSync(file, `#!/bin/sh\ncd "${pkgRoot}" && exec node --import tsx "${join(pkgRoot, "src", "remote-cli.ts")}" "$@"\n`);
  chmodSync(file, 0o755);
  return file;
}
