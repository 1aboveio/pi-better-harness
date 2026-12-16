import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFile, spawnSync } from "node:child_process";
import type { ExecFileException } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { it } from "node:test";
import type { TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { createTmuxSessionController, resolveSshCommand } from "./index.js";
import type { CommandResult, RemoteRunner } from "./index.js";

const exec = promisify(execFile);
const hasTmux = process.platform !== "win32" && spawnSync("tmux", ["-V"]).status === 0;
const sessionName = "pi-bg-fixture";

function localTmux(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "pi-bg-"));
  const home = join(root, "home");
  const cwd = join(root, "channel's #{session_name};");
  const bin = join(root, "bin");
  // Keep the socket short even when macOS supplies a long TMPDIR.
  const socket = join("/tmp", `${basename(root)}.sock`);
  const config = join(root, "tmux.conf");
  const tmuxPath = join(bin, "tmux");
  mkdirSync(home);
  mkdirSync(cwd);
  mkdirSync(bin);
  writeFileSync(config, "set -s exit-empty off\n");
  const realTmux = spawnSync("sh", ["-c", "command -v tmux"], { encoding: "utf8" }).stdout.trim();
  writeFileSync(tmuxPath, '#!/bin/sh\nexec "$FIXTURE_TMUX" -S "$FIXTURE_SOCKET" -f "$FIXTURE_CONFIG" "$@"\n', { mode: 0o700 });
  const env = {
    HOME: home,
    PATH: `${bin}:${process.env.PATH}`,
    FIXTURE_TMUX: realTmux,
    FIXTURE_SOCKET: socket,
    FIXTURE_CONFIG: config,
  };

  t.after(() => {
    spawnSync(tmuxPath, ["kill-server"], { env, timeout: 3_000 });
    rmSync(socket, { force: true });
    rmSync(root, { recursive: true, force: true });
  });

  const tmux = async (...args: string[]) => (await exec(tmuxPath, args, { env, timeout: 3_000 })).stdout;
  const channel = (channelCwd: string): RemoteRunner => ({
    spawn() { throw new Error("The managed fixture only provides fresh exec channels"); },
    async runOnce(spec, maxBuffer, timeout = 3_000) {
      // This is the managed adapter boundary. Run the remote script as one shell argument.
      assert.ok(spec.command !== undefined);
      assert.equal(spec.argv?.at(-1), spec.command);
      const startedAt = Date.now();
      try {
        const { stdout, stderr } = await exec("sh", ["-c", spec.command], { cwd: channelCwd, env, maxBuffer, timeout });
        return { stdout, stderr, exitCode: 0, signal: null, startedAt, endedAt: Date.now() };
      } catch (error) {
        const failure = error as ExecFileException & { stdout: string; stderr: string };
        if (typeof failure.code === "string") throw error;
        return {
          stdout: failure.stdout, stderr: failure.stderr, exitCode: failure.code ?? null, signal: failure.signal ?? null,
          timedOut: failure.killed, startedAt, endedAt: Date.now(),
        };
      }
    },
  });

  return { home, cwd, channel, tmux };
}

function assertStarted(result: CommandResult): void {
  assert.equal(result.exitCode, 0, result.stderr);
}

const resolved = resolveSshCommand({ command: "true", ssh: { host: "fixture.invalid" } });
const fixtureOptions = { skip: !hasTmux && "requires local tmux", timeout: 10_000 };

it("preserves UTF-8 across managed byte ranges and a fresh controller", fixtureOptions, async t => {
  const fixture = localTmux(t);
  const hash = (value: string) => createHash("sha256").update(value).digest("hex");
  const executionId = "unicode";
  const dir = join(fixture.home, ".pi-bg-tmux", hash(executionId));
  mkdirSync(dir, { recursive: true });
  const token = "a".repeat(32);
  writeFileSync(join(dir, "claim"), `${hash(sessionName)} ${token}\n`);
  writeFileSync(join(dir, "exit"), `${token} 0\n`);
  const controller = () => createTmuxSessionController({ ...resolved, sessionName, executionId,
    command: "true", runner: fixture.channel(fixture.cwd), installTmux: false });
  const chunk = 256 * 1024;
  for (const [char, split] of [["é", 1], ["€", 1], ["中", 2], ["🌍", 1], ["🌍", 2], ["🌍", 3], ["🌍", 4]] as const) {
    const expected = "x".repeat(chunk - split) + char + " end\n";
    writeFileSync(join(dir, "log"), expected);
    const first = await controller().pollTmuxSession(0);
    assert.equal(first.logSize, chunk);
    assert.equal(first.moreOutput, true);
    const last = await controller().pollTmuxSession(first.logSize);
    assert.equal(last.status, 0);
    assert.equal(last.logSize, Buffer.byteLength(expected));
    assert.equal((first.output + last.output).slice(chunk - split), `${char} end\n`);
    assert.equal(Buffer.byteLength(first.output + last.output), last.logSize);
  }
});

it("recovers a detached managed launch and resumes its log after losing the start acknowledgement", fixtureOptions, async (t) => {
  const fixture = localTmux(t);
  const runner = fixture.channel(fixture.cwd);
  const options = {
    ...resolved, sessionName, executionId: "original build", installTmux: false,
    command: "printf 'started in %s\\n' \"$(pwd -P)\"; tmux wait-for -S ready; tmux wait-for finish; printf 'done\\n'; exit 23",
  };
  const controller = createTmuxSessionController({
    ...options,
    runner: {
      ...runner,
      async runOnce(spec, ...args) {
        const result = await runner.runOnce(spec, ...args);
        if (result.exitCode === 0 && !result.stdout) throw new Error("fixture lost start acknowledgement");
        return result;
      },
    },
  });
  const tmux = await controller.bootstrapTmux();
  assert.equal(tmux.status, "present");
  await assert.rejects(controller.startTmuxSession(tmux.tmuxPath), /fixture lost start acknowledgement/);
  await fixture.tmux("wait-for", "ready");

  const rebound = createTmuxSessionController({ ...options, runner: fixture.channel(fixture.home) });
  assert.equal(await rebound.verifyTmuxSession(), true);
  const first = await rebound.pollTmuxSession(0);
  const expectedFirst = `started in ${realpathSync(fixture.cwd)}\n`;
  assert.equal(first.status, "running");
  assert.equal(first.output, expectedFirst);
  assert.equal(first.logSize, Buffer.byteLength(expectedFirst));
  assert.match((await rebound.startTmuxSession(tmux.tmuxPath)).stderr, /already claimed/);

  await fixture.tmux("wait-for", "-S", "finish");
  for (let attempt = 0; (await fixture.tmux("list-sessions", "-F", "#{session_name}")).includes(sessionName); attempt += 1) {
    assert.ok(attempt < 100, "original session did not close");
    await delay(10);
  }
  assert.equal(await rebound.verifyTmuxSession(), true);

  const interrupted = createTmuxSessionController({
    ...options,
    runner: {
      ...runner,
      async runOnce(spec, ...args) {
        const result = await runner.runOnce(spec, ...args);
        return { ...result, exitCode: null, timedOut: true };
      },
    },
  });
  await assert.rejects(interrupted.verifyTmuxSession(), /inspection timed out/);
  const partial = await interrupted.pollTmuxSession(first.logSize);
  assert.equal(partial.status, "timed_out");
  assert.equal(partial.logSize, first.logSize);
  assert.equal(partial.output, "");

  const final = await rebound.pollTmuxSession(first.logSize);
  assert.equal(final.status, 23);
  assert.equal(final.output, "done\n");
  assert.equal(final.logSize, first.logSize + 5);
  assert.match((await rebound.startTmuxSession(tmux.tmuxPath)).stderr, /already claimed/);

  const wrongName = createTmuxSessionController({ ...options, sessionName: `${sessionName}-other`, runner });
  assert.equal(await wrongName.verifyTmuxSession(), false);
  assert.match((await wrongName.startTmuxSession(tmux.tmuxPath)).stderr, /already claimed/);
});

it("stops a verified live job and withholds its log and stop from a same-name replacement", fixtureOptions, async (t) => {
  const fixture = localTmux(t);
  const runner = fixture.channel(fixture.cwd);
  const workdir = "relative workdir";
  mkdirSync(join(fixture.cwd, workdir));
  const first = createTmuxSessionController({
    ...resolved, sessionName, executionId: "job A", runner, installTmux: false, workdir,
    command: "pwd -P; tmux wait-for -S first-ready; tmux wait-for forever",
  });
  const second = createTmuxSessionController({
    ...resolved, sessionName, executionId: "job B", runner, installTmux: false,
    command: "printf 'replacement output\\n'; tmux wait-for -S second-ready; tmux wait-for forever",
  });
  const tmux = await first.bootstrapTmux();
  assert.equal(tmux.status, "present");
  assertStarted(await first.startTmuxSession(tmux.tmuxPath));
  await fixture.tmux("wait-for", "first-ready");
  const started = await first.pollTmuxSession(0);
  assert.equal(started.output, `${realpathSync(join(fixture.cwd, workdir))}\n`);
  assertStarted(await first.killTmuxSession());
  assertStarted(await second.startTmuxSession(tmux.tmuxPath));
  await fixture.tmux("wait-for", "second-ready");

  assert.equal(await first.verifyTmuxSession(), false);
  const missing = await first.pollTmuxSession(1);
  assert.equal(missing.status, "missing");
  assert.equal(missing.output, "");
  assert.equal(missing.logSize, 1);
  const refused = await first.killTmuxSession();
  assert.equal(refused.exitCode, 1);
  assert.match(refused.stderr, /No verified live tmux session/);

  const replacement = await second.pollTmuxSession(0);
  assert.equal(replacement.status, "running");
  assert.equal(replacement.output, "replacement output\n");
});

it("leaves a same-name replacement alive when the original disappears during stop", fixtureOptions, async (t) => {
  const fixture = localTmux(t);
  const controller = createTmuxSessionController({
    ...resolved, sessionName, executionId: "job with racing stop", runner: fixture.channel(fixture.cwd),
    installTmux: false, command: "tmux wait-for forever",
  });
  const tmux = await controller.bootstrapTmux();
  assert.equal(tmux.status, "present");
  assertStarted(await controller.startTmuxSession(tmux.tmuxPath));
  await fixture.tmux("set-hook", "-g", "after-display-message", [
    "set-hook -gu after-display-message",
    `kill-session -t =${sessionName}`,
    `new-session -d -s ${sessionName} tmux wait-for forever`,
  ].join(" ; "));

  assert.notEqual((await controller.killTmuxSession()).exitCode, 0);
  assert.equal(await fixture.tmux("list-sessions", "-F", "#{session_name}"), `${sessionName}\n`);
  assert.equal(await controller.verifyTmuxSession(), false);
});
