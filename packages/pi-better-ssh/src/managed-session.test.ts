import { execFileSync, spawnSync } from "node:child_process";
import { once } from "node:events";
import { createServer, type Socket } from "node:net";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { expect, it, vi } from "vitest";
import { startManagedTerminal } from "./managed-terminal.js";
import { startLoginServer } from "./login-server.js";

const repo = fileURLToPath(new URL("../../../", import.meta.url));
const hasTmux = process.platform !== "win32" && spawnSync("tmux", ["-V"]).status === 0;
const systemTmux = hasTmux ? execFileSync("which", ["tmux"], { encoding: "utf8" }).trim() : "";
const fixtureKey = "synthetic-menu-password";
const fixtureMfa = "synthetic-menu-mfa";

function isRunning(pid: number) {
  try { process.kill(pid, 0); return true; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}

it.skipIf(!hasTmux).each(["ssh", "login"])("reports a closed %s session even while its tmux server stays alive", async name => {
  const root = mkdtempSync("/tmp/pi-ssh-lost-");
  const config = join(root, "tmux.conf");
  const base = ["-S", join(root, "socket"), "-f", config];
  // A fast login failure can leave the server alive with no session. Do not
  // query tmux after the failure: another client can wake a stuck waiter.
  writeFileSync(config, "set-option -s exit-empty off\n");
  let lost = false;
  try {
    const guard = await startLoginServer(base, name, ["/bin/sh", "-c", "tmux wait-for finish; exit 1"], root, () => { lost = true; });
    try {
      await expect.poll(() => execFileSync(systemTmux,
        [...base, "list-clients", "-t", `=${name}`, "-F", "#{client_control_mode}"],
        { encoding: "utf8", timeout: 2000 }).trim(), { timeout: 3000 }).toBe("1");
      expect(lost).toBe(false);
      execFileSync(systemTmux, [...base, "wait-for", "-S", "finish"], { timeout: 2000 });
      await expect.poll(() => lost, { timeout: 3000 }).toBe(true);
    } finally {
      guard.release();
      await guard.exited;
    }
  } finally {
    spawnSync(systemTmux, [...base, "kill-server"], { stdio: "ignore", timeout: 3000 });
    rmSync(root, { recursive: true, force: true });
  }
}, 8000);

it.skipIf(!hasTmux)("expires even when the master accepts the exit request but never replies", async () => {
  const root = mkdtempSync("/tmp/pi-ssh-stall-");
  const control = join(root, "control");
  const base = ["-S", join(root, "socket"), "-f", "/dev/null"];
  let client: Socket | undefined;
  const server = createServer(socket => {
    client = socket;
    socket.on("error", () => {});
    socket.resume();
  });
  try {
    server.listen(control);
    await once(server, "listening");
    const guard = await startLoginServer(base, "login", ["/bin/sh"], root, () => {},
      { control, host: "fixture.invalid" }, 1);
    expect(spawnSync("tmux", [...base, "has-session"]).status).toBe(0);
    await guard.exited;
    expect(client).toBeDefined();
    await expect.poll(() => client?.destroyed).toBe(true);
    expect(spawnSync("tmux", [...base, "has-session"]).status).toBe(1);
  } finally {
    client?.destroy();
    server.close();
    spawnSync("tmux", [...base, "kill-server"], { stdio: "ignore" });
    rmSync(root, { recursive: true, force: true });
  }
}, 8000);

it.skipIf(!hasTmux).each(["cancel", "timeout"])("ends a silent login before any prompt or control socket (%s)", async reason => {
  const root = mkdtempSync("/tmp/pi-ssh-cancel-");
  try {
    vi.stubEnv("TMUX_TMPDIR", root);
    vi.stubEnv("PATH", `${root}:${process.env.PATH}`);
    writeFileSync(join(root, "ssh"), "#!/bin/sh\nexec tmux wait-for pending-login\n", { mode: 0o700 });
    const terminal = await startManagedTerminal("pending.invalid", root, () => {});
    try {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
      const controller = new AbortController();
      const pending = terminal.needsLoginInput(controller.signal);
      if (reason === "cancel") {
        controller.abort();
        await expect(pending).rejects.toThrow(/login cancelled/);
      } else {
        const outcome = pending.catch(error => error.message);
        await vi.advanceTimersByTimeAsync(29_999);
        expect(await Promise.race([outcome, "pending"])).toBe("pending");
        await vi.advanceTimersByTimeAsync(1);
        expect(await Promise.race([outcome, "pending"])).toMatch(/SSH login timed out/);
      }
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
      await terminal.close();
    }
    expect(readdirSync(root).filter(name => name.startsWith("pi-ssh-"))).toEqual([]);
  } finally {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  }
});

// Process startup takes real time even though the SSH deadline uses a fake clock.
it.skipIf(!hasTmux).for(["answer", "eof", "notice"])("only a password read pauses the login timeout (%s)", {
  timeout: 15_000,
}, async (mode, { signal, onTestFinished }) => {
  const run = exercisePrompt(mode, signal);
  // Vitest can time out before the test body's finally blocks complete. Wait
  // for them so the next case never inherits this one's PATH or fake clock.
  onTestFinished(async () => { await Promise.allSettled([run]); });
  await run;
});

async function exercisePrompt(mode: string, signal: AbortSignal) {
  const root = mkdtempSync("/tmp/pi-ssh-prompt-");
  try {
    vi.stubEnv("TMUX_TMPDIR", root);
    vi.stubEnv("PATH", `${root}:${process.env.PATH}`);
    // Vitest has no foreground tty. Keep the client attached to the same
    // server with wait-for and send the fixture answer to its real pane.
    writeFileSync(join(root, "tmux"), `#!/bin/sh
if [ "$5" = attach-session ]; then exec "${systemTmux}" -S "$2" wait-for detach; fi
exec "${systemTmux}" "$@"
`, { mode: 0o700 });
    writeFileSync(join(root, "ssh"), `#!/bin/sh
# If the attached client exits before the observer, Pi checks the master.
if [ "$5" = -O ] && [ "$6" = check ]; then echo 'Fixture master closed' >&2; exit 1; fi
case '${mode}' in
  notice)
    tmux wait-for show-notice || exit 1
    SSH_ASKPASS_PROMPT=none "$SSH_ASKPASS" 'Fixture notice' || exit 1 ;;
  eof)
    trap 'touch "${root}/cancelled"; exit 1' TERM
    "$SSH_ASKPASS" 'Fixture password: '
    touch '${root}/submitted-after-eof' ;;
  answer)
    answer=$("$SSH_ASKPASS" 'Fixture password: ') || exit 1
    [ "$answer" = '${fixtureKey}' ] || exit 1 ;;
esac
touch '${root}/finished'
exec tmux wait-for stalled-login
`, { mode: 0o700 });
    const terminal = await startManagedTerminal("password.invalid", root, () => {});
    try {
      const socket = join(root, readdirSync(root).find(name => name.startsWith("pi-ssh-"))!, "socket");
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
      const opening = terminal.needsLoginInput(signal);
      if (mode === "notice") {
        await vi.advanceTimersByTimeAsync(20_000);
        execFileSync(systemTmux, ["-S", socket, "wait-for", "-S", "show-notice"]);
      }
      expect(await opening).toBe(true);
      const outcome = terminal.login(signal).catch(error => error.message);
      if (mode === "notice") {
        await vi.advanceTimersByTimeAsync(9_999);
        expect(await Promise.race([outcome, "pending"])).toBe("pending");
        await vi.advanceTimersByTimeAsync(1);
      } else {
        await vi.advanceTimersByTimeAsync(60_000);
        expect(await Promise.race([outcome, "pending"])).toBe("pending");
        const keys = mode === "eof" ? ["C-d"] : [fixtureKey, "Enter"];
        execFileSync(systemTmux, ["-S", socket, "send-keys", "-t", "ssh", ...keys]);
        if (mode === "eof") {
          await expect(outcome).resolves.toMatch(/terminal|disconnected|closed/);
          expect(existsSync(join(root, "cancelled"))).toBe(true);
          expect(existsSync(join(root, "submitted-after-eof"))).toBe(false);
          expect(vi.getTimerCount()).toBe(0);
          return;
        }
        await vi.waitFor(() => {
          expect(existsSync(join(root, "finished"))).toBe(true);
          expect(vi.getTimerCount()).toBe(1);
        }, { timeout: 2000 });
        await vi.advanceTimersByTimeAsync(30_000);
      }
      expect(vi.getTimerCount()).toBe(0);
      expect(await outcome).toMatch(/SSH login timed out/);
    } finally {
      vi.useRealTimers();
      await terminal.close();
    }
  } finally {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  }
}

it.skipIf(!hasTmux)("shares the authenticated master with scoped foreground and background commands", async () => {
  const root = mkdtempSync("/tmp/pi-managed-ssh-");
  const env = {
    HOME: root, LANG: "en_US.UTF-8", TMUX: "", TMUX_TMPDIR: root, TERM: "xterm-256color",
    PATH: `${root}:${process.env.PATH}`, PI_CODING_AGENT_DIR: join(root, "agent"),
    PI_OFFLINE: "1", PI_FIXTURE_ROOT: root,
  };
  const resultPath = join(root, "result.json");
  const backgroundGate = join(root, "release-background");
  const forbidden = join(root, "unexpected-background-command");
  const mfaHost = "2001:db8::1";
  const mfaCommands = join(root, "mfa-commands");
  const mfaLogins = join(root, "mfa-logins");
  const tmuxConfig = join(root, "fixture-tmux.conf");
  const terminal = (...args: string[]) => execFileSync("tmux", ["-L", "fixture", "-f", tmuxConfig, ...args], {
    env, encoding: "utf8", timeout: args[0] === "new-session" ? 10_000 : 3000,
  });
  const screen = () => terminal("capture-pane", "-p", "-e", "-t", "pi");
  const key = (...keys: string[]) => terminal("send-keys", "-t", "pi", ...keys);
  const line = (text: string) => { key("-l", text); key("Enter"); };
  async function see(pattern: RegExp) {
    let latest = "";
    for (let i = 0; i < 180; i++) {
      latest = screen();
      if (pattern.test(stripVTControlCharacters(latest))) return latest;
      if (terminal("display-message", "-p", "-t", "pi", "#{pane_dead}").trim() === "1") break;
      await setTimeout(50);
    }

    throw new Error(`Expected ${pattern} in the fixture terminal:\n${latest.replaceAll(fixtureKey, "[fixture input]").replaceAll(fixtureMfa, "[fixture input]")}`);
  }
  async function expectResult(pattern: RegExp) {
    await expect.poll(() => existsSync(resultPath) ? readFileSync(resultPath, "utf8") : "", { timeout: 10_000 }).toMatch(pattern);
    const result = readFileSync(resultPath, "utf8");
    expect(result).not.toContain(fixtureKey);
    expect(result).not.toContain(fixtureMfa);
    expect(result).not.toContain("Fixture password");
    rmSync(resultPath);
    return result;
  }
  function sshSockets() {
    return readdirSync(root).filter(name => name.startsWith("pi-ssh-")).map(name => join(root, name, "socket"));
  }

  function detach(shortcut: "F12" | "prefix") {
    if (shortcut === "F12") key("F12");
    else { key("C-b"); key("d"); }
  }
  async function start(host: string) {
    line(`/fixture-ssh ${JSON.stringify({ action: "open", host })}`);
    if (host === "buildbot$@jump-target.example") {
      await see(/Fixture password/);
      const progress = /Connecting(\.{1,3}) +buildbot\$@jump-target\.example/;
      const first = stripVTControlCharacters(await see(progress)).match(progress)![1];
      await expect.poll(() => stripVTControlCharacters(screen()).match(progress)?.[1] ?? first,
        { timeout: 4000, interval: 150 }).not.toBe(first);
      line(fixtureKey);
      return;
    }
    const attached = await see(/target-fixture>/);
    expect(attached).toMatch(/\x1b\[[\d;]*42m/);
    await see(/Connecting\.{1,3} +(?:buildbot\$@)?build\.example/);
    expect(attached).toContain("release, then");
    expect(attached).toContain("F12");
    expect(sshSockets()).toHaveLength(1);
  }

  async function diagnostic(action: "identity" | "disk", id: string, result: RegExp) {
    line(`/fixture-ssh ${JSON.stringify({ action, session_id: id })}`);
    await see(/Run read-only SSH diagnostic/);
    key("Enter");
    const output = await expectResult(result);
    await see(/connected.*@selected\.example/);
    return output;
  }

  async function confirmIdentity(id: string) {
    line(`/fixture-ssh ${JSON.stringify({ action: "identity", session_id: id })}`);
    await see(/Read the hostname and login account/);
    key("Enter");
    await see(/reports buildbot\$@selected\.example/);
    key("Enter");
    await expectResult(/selected\.example\\nbuildbot\$/);
    await see(/connected.*@selected\.example/);
  }

  try {
    mkdirSync(env.PI_CODING_AGENT_DIR);
    mkdirSync(join(root, ".ssh"));
    writeFileSync(join(root, ".ssh/config"), "Host prod+blue\n  HostName fixture.invalid\n");
    writeFileSync(tmuxConfig, "set-option -g remain-on-exit on\n");
    const serial = join(root, "shell-pid");

    const diskPid = join(root, "disk-pid");
    const diskCalls = join(root, "disk-calls");
    const realSsh = execFileSync("which", ["ssh"], { encoding: "utf8" }).trim();
    // A proxy may read the controlling tty itself, bypassing OpenSSH askpass.
    writeFileSync(join(root, "gateway"), `#!/bin/sh
printf 'Gateway OTP: ' >/dev/tty
IFS= read -r otp </dev/tty || exit 1
[ "$otp" = 123456 ] && touch "$PI_FIXTURE_ROOT/gateway-accepted"
exit 1
`, { mode: 0o700 });
    // Record even a foreground attach too brief to see in a screen snapshot.
    writeFileSync(join(root, "tmux"), `#!/bin/sh
if [ "$5" = attach-session ]; then
  echo attached >> "$PI_FIXTURE_ROOT/attachments"
fi
exec "${systemTmux}" "$@"
`, { mode: 0o700 });
    writeFileSync(join(root, "ssh"), `#!/bin/sh
if [ "$1" = -F ]; then
  if [ "$5" = -O ] && [ "$6" = exit ]; then
    [ -f "$4" ] || exit 1
    rm "$4" || exit 1
    echo "$8" >> "$PI_FIXTURE_ROOT/closed-masters"
    exit 0
  fi
  if [ "$5" = -O ] && [ "$6" = check ]; then
    [ -f "$4" ] || exit 1
    if [ "$8" = '${mfaHost}' ] || [ "$8" = prod+blue ]; then exit 0; fi
    [ -f "$PI_FIXTURE_ROOT/manual" ] && exit 0
    # The control path can appear before the master accepts a local check.
    echo check >> "$PI_FIXTURE_ROOT/control-checks"
    [ "$(wc -l < "$PI_FIXTURE_ROOT/control-checks")" -gt 1 ] || exit 1
    exit 0
  fi
  if [ -f "$PI_FIXTURE_ROOT/jump-control" ]; then
    [ "$6" = "$(cat "$PI_FIXTURE_ROOT/jump-control")" ] || exit 1
  fi
  export FIXTURE_ACCOUNT='buildbot$'
  for command do :; done
  case "$command" in *private-path-fixture*) printf 'SSH diagnostic: %s\n' "$6" >&2 ;; esac
  exec /bin/sh -c "$command"
fi
for target do :; done
case " $* " in
  *' -- notice.invalid '*)
    case " $* " in
      *' -O check '*) test -f "$PI_FIXTURE_ROOT/notice-master"; exit $? ;;
      *' -N -f '*)
        SSH_ASKPASS_PROMPT=none "$SSH_ASKPASS" 'Key notification' || exit 1
        touch "$PI_FIXTURE_ROOT/notice-master"; exit 0 ;;
    esac
    [ -f "$PI_FIXTURE_ROOT/notice-master" ] || exit 1
    exec /bin/sh -c "$target" ;;
esac
if [ "$target" = gateway.example ]; then
  exec "${realSsh}" -F /dev/null -o ProxyCommand=gateway "$@"
fi
if [ "$target" = menu.example ]; then
  export FIXTURE_ACCOUNT='menu-user'
  exec /bin/bash --noprofile --rcfile "$PI_FIXTURE_ROOT/bashrc" -i
fi
if [ "$target" = '${mfaHost}' ] || [ "$target" = prod+blue ]; then
  case " $* " in
    *' -O check '*) exit 1 ;;
    *' -N -f '*)
      "$SSH_ASKPASS" 'Fixture password: '
      touch "$PI_FIXTURE_ROOT/empty-answer"
      exit 255 ;;
  esac
  [ "$1" = -tt ] && [ "$2" = -M ] && [ "$3" = -S ] || exit 1
  echo login >> "$PI_FIXTURE_ROOT/mfa-logins"
  password=$("$SSH_ASKPASS" 'Fixture password: ') || exit 1
  [ "$password" = '${fixtureKey}' ] || exit 1
  mfa=$("$SSH_ASKPASS" 'Fixture MFA code: ') || exit 1
  [ "$mfa" = '${fixtureMfa}' ] || exit 1
  touch "$4"
  exec /bin/bash --noprofile --rcfile "$PI_FIXTURE_ROOT/bashrc" -i
fi
if [ "$target" = 'ops@prod:blue' ]; then
  echo login >> "$PI_FIXTURE_ROOT/key-logins"
  touch "$4"
  exec /bin/bash --noprofile --rcfile "$PI_FIXTURE_ROOT/bashrc" -i
fi
if [ "$target" = 'buildbot$@jump-target.example' ]; then
  [ "$2" = -M ] && [ "$3" = -S ] || exit 1
  echo "$4" > "$PI_FIXTURE_ROOT/jump-control"
  [ "$SSH_ASKPASS_REQUIRE" = force ] || exit 1
  password=$("$SSH_ASKPASS" 'Fixture password: ') || exit 1
  [ "$password" = '${fixtureKey}' ] || exit 1
  echo login >> "$PI_FIXTURE_ROOT/jump-logins"
  touch "$4"
  export FIXTURE_ACCOUNT='buildbot$'
  exec /bin/bash --noprofile --rcfile "$PI_FIXTURE_ROOT/bashrc" -i
fi
[ "$target" = build.example ] || [ "$target" = 'buildbot$@build.example' ] || exit 1
echo "$4" > "$PI_FIXTURE_ROOT/manual"
SSH_ASKPASS_PROMPT=none "$SSH_ASKPASS" 'Confirm using your security key' || exit 1
export FIXTURE_ACCOUNT='buildbot$'
exec /bin/bash --noprofile --rcfile "$PI_FIXTURE_ROOT/bashrc" -i
`, { mode: 0o700 });
    writeFileSync(join(root, "bashrc"), String.raw`printf '%s\n' "$$" > "$PI_FIXTURE_ROOT/shell-pid"
printf '\033[2J\033[H'
printf '\033]2;fixture title must be dropped\007'
PS1='target-fixture> '
`);
    writeFileSync(join(root, "hostname"), "#!/bin/sh\nprintf 'selected.example\\n'\n", { mode: 0o700 });
    writeFileSync(join(root, "id"), String.raw`#!/bin/sh
echo identity >> "$PI_FIXTURE_ROOT/identity-calls"
if [ -f "$PI_FIXTURE_ROOT/change-account" ]; then
  printf 'other-account\n'
  exit 0
fi
printf '%s\n' "$FIXTURE_ACCOUNT"
`, { mode: 0o700 });
    writeFileSync(join(root, "df"), String.raw`#!/bin/sh
printf '%s\n' "$FIXTURE_ACCOUNT" >> "$PI_FIXTURE_ROOT/disk-calls"
if [ -f "$PI_FIXTURE_ROOT/hold-disk" ]; then
  printf '%s\n' "$$" >> "$PI_FIXTURE_ROOT/disk-pid"
  exec sleep 30
fi
printf 'Filesystem 1024-blocks Used Available Capacity Mounted on\nfixture 100 20 80 20%% /\n'
`, { mode: 0o700 });
    const fixtureExtension = join(root, "fixture.ts");
    writeFileSync(fixtureExtension, `import { readFileSync, writeFileSync } from 'node:fs';
import sshExtension from ${JSON.stringify(join(repo, "packages/pi-better-ssh/src/index.ts"))};
import { startManagedTerminal } from ${JSON.stringify(join(repo, "packages/pi-better-ssh/src/managed-terminal.ts"))};
import { createDirectBackgroundFrontend } from ${JSON.stringify(join(repo, "packages/pi-better-background-tasks/src/direct-frontend.ts"))};
export default function(pi) {
  writeFileSync(${JSON.stringify(join(root, "pi-pid"))}, String(process.pid));
  const tools = {};
  let policy;
  let savedChannel;
  let savedIdentity;
  pi.events.on('pi-better-sandbox:policy-request', () => {
    if (policy) pi.events.emit('pi-better-sandbox:policy', policy);
  });

  // Slash commands run before input handlers. Never send stray test keys to a model.
  pi.on("input", () => ({ action: "handled" }));
  sshExtension(new Proxy(pi, { get(target, key) {
    if (key === 'registerTool') return definition => { tools[definition.name] = definition; pi.registerTool(definition); };
    const value = target[key];
    return typeof value === 'function' ? value.bind(target) : value;
  } }));
  pi.registerCommand('fixture-ssh', { description: 'Run a managed SSH fixture', handler: async (args, ctx) => {
    try {
      const params = JSON.parse(args);
      if (params.action === 'short-login') {
        const terminal = await startManagedTerminal('ops@prod:blue', ctx.cwd, () => {}, undefined, 3);
        if (await terminal.needsLoginInput()) throw new Error('Expected silent login');
        writeFileSync(${JSON.stringify(resultPath)}, 'short login ready');
        return;
      }
      const rows = () => globalThis[Symbol.for('pi-better-harness.navigator.state')].mainListRows;
      if (params.action === 'show-main') {
        pi.events.emit("pi-better-background-tasks:register-session-provider", { ctx, provider: {
          id: "subagents", label: "Subagents", priority: 10, visibleCount: () => 1, listRows: () => [],
          parentRow: () => ({ providerId: "subagents", id: "main", name: "main", status: "idle",
            statusTone: "muted", kind: "main agent", primary: "idle", elapsed: "", sortStartedAt: 0 }),
          detail: () => null,
        }});
        return;
      }
      const { toolName = "ssh_session", foreign, attemptReattach, ...input } = params;
      const scope = foreign === 'workspace' ? { ...ctx, cwd: ctx.cwd + '/foreign' } : foreign === 'session' ? {
        ...ctx, sessionManager: { getSessionId: () => 'foreign-session' },
      } : ctx;
      const resolve = (cwd = ctx.cwd, ownerSessionId = ctx.sessionManager.getSessionId(), sessionId = input.session_id) => {
        let channel;
        pi.events.emit('pi-better-ssh:resolve-background-channel', { cwd, ownerSessionId, sessionId,
          reply: value => { channel = value; } });
        return channel;
      };
      const rejectWith = promise => promise.then(() => null, error => error.message);
      if (input.action === 'watch-interval') {
        const frontend = createDirectBackgroundFrontend(pi);
        const { runtime } = frontend;
        const run = fn => frontend.run(ctx, fn, undefined, true);
        const start = async () => {
          const { id } = run(() => runtime.startWatchTask(pi, {
            command: 'printf waiting', ssh: { session_id: input.session_id }, callback: false,
            interval_seconds: 60, success_when: { type: 'stdout_contains', value: 'done' },
          }, ctx.cwd, { cwd: ctx.cwd, sessionId: ctx.sessionManager.getSessionId() }));
          const first = await runtime.awaitFirstWatchCheck(id);
          if (first?.stdout !== 'waiting') throw new Error('Unexpected first check: ' + JSON.stringify(first));
          return id;
        };
        const disconnect = () => tools.ssh_session.execute('close', { action: 'disconnect', session_id: input.session_id }, undefined, undefined, ctx);
        try {
          const first = await start();
          const second = await start();
          const both = await rejectWith(disconnect());
          await run(() => runtime.stopTask(pi, first));
          const one = await rejectWith(disconnect());
          await run(() => runtime.stopTask(pi, second));
          const closed = await disconnect();
          writeFileSync(${JSON.stringify(resultPath)}, JSON.stringify({ both, one, closed }));
        } finally { await frontend.close(ctx); }
        return;
      }
      if (input.action === 'background') {
        const scopeResults = [resolve(ctx.cwd + '/other'), resolve(ctx.cwd, 'other-session'),
          resolve(ctx.cwd, ctx.sessionManager.getSessionId(), 'stale-id')].map(Boolean);
        const identityCalls = () => readFileSync(${JSON.stringify(join(root, "identity-calls"))}, 'utf8');
        const previousCalls = identityCalls();
        const channel = resolve();
        const identities = await Promise.all(Array.from({ length: 16 }, () => resolve().identity()));
        const additionalIdentityCalls = identityCalls().slice(previousCalls.length);
        const [identity] = identities;
        savedChannel = channel;
        savedIdentity = identity;
        const blockedCommand = ${JSON.stringify(`touch '${forbidden}'`)};
        const wrongIdentity = await rejectWith(channel.run({ ...identity, account: 'wrong-account' }, blockedCommand));
        policy = { state: 'enabled', background: { state: 'disabled' } };
        const main = await rejectWith(channel.identity());
        const deniedResolution = Boolean(resolve());
        policy = { state: 'disabled', background: { state: 'enabled' } };
        const background = await rejectWith(channel.run(identity, blockedCommand));
        policy = undefined;

        const held = Promise.all(Array.from({ length: 4 }, () => channel.run(identity,
          ${JSON.stringify(`while [ ! -f '${backgroundGate}' ]; do sleep 0.05; done; printf ready`)}, undefined, 5000)));
        const overflow = await rejectWith(channel.run(identity, blockedCommand));
        const handoff = await rejectWith(tools.ssh_session.execute('handoff', { action: 'terminal', session_id: input.session_id }, undefined, undefined, ctx));
        const disconnect = await rejectWith(tools.ssh_session.execute('disconnect', { action: 'disconnect', session_id: input.session_id }, undefined, undefined, ctx));
        let foreground;
        try {
          foreground = await tools.remote_bash.execute('foreground', { session_id: input.session_id, command: 'printf foreground' }, undefined, undefined, ctx);
        } finally {
          writeFileSync(${JSON.stringify(backgroundGate)}, '');
        }
        const finished = await held;
        const after = await channel.run(identity, 'printf abcdef; printf failure >&2; exit 7', 4);
        const timeout = await channel.run(identity, 'exec sleep 10', undefined, 100);
        const diagnostic = await channel.run(identity, 'printf private-path-fixture');
        const privateControlPath = readFileSync(${JSON.stringify(join(root, "jump-control"))}, 'utf8').trim();
        writeFileSync(${JSON.stringify(resultPath)}, JSON.stringify({ scopeResults, target: channel.target, keys: Object.keys(channel),
          identities, additionalIdentityCalls, wrongIdentity, main, deniedResolution, background, overflow, handoff, disconnect,
          foreground: foreground.details.output, finished: finished.map(r => r.stdout), after, timeout,
          diagnostic: diagnostic.stderr.includes('SSH diagnostic:'), exposedControlPath: JSON.stringify(diagnostic).includes(privateControlPath) }));
        return;
      }
      if (input.action === 'background-reuse') {
        const result = await rejectWith(savedChannel.run(savedIdentity, input.command));
        writeFileSync(${JSON.stringify(resultPath)}, JSON.stringify({ result, resolved: Boolean(resolve()) }));
        return;
      }
      const pending = input.action === 'rows' ? rows() : tools[toolName].execute('fixture', input, undefined, undefined, scope);
      if (attemptReattach) {
        const reattach = await tools.ssh_session.execute('reattach', {action: 'terminal', session_id: input.session_id}, undefined, undefined, scope)
          .then(() => 'unexpected reattach', error => error.message);
        writeFileSync(${JSON.stringify(join(root, "reattach-result"))}, reattach);
      }
      const result = await pending;
      writeFileSync(${JSON.stringify(resultPath)}, JSON.stringify(result));
    } catch (error) { writeFileSync(${JSON.stringify(resultPath)}, JSON.stringify({error: error.message})); }
  }});
}`);
    terminal("new-session", "-d", "-x", "110", "-y", "42", "-s", "pi", "-c", root,
      process.execPath, join(repo, "node_modules/.bin/pi"), "-e", join(repo, "packages/pi-better-background-tasks/src/index.ts"),
      "-e", fixtureExtension, "--approve", "--no-skills", "--no-context-files", "--no-session");
    await see(/Press ctrl\+o to show full startup help/);

    await start("build.example");
    detach("F12");
    await expectResult(/SSH terminal closed before handoff/);
    await expect.poll(() => sshSockets().length).toBe(0);

    key("Left", "x");
    await see(/x again to dismiss/);
    key("x");
    await expect.poll(() => stripVTControlCharacters(screen())).not.toMatch(/SSH build\.example/);

    await start("build.example");
    line("ssh_fixture_value=kept");
    const manual = join(root, "manual");
    const finishLogin = () => writeFileSync(readFileSync(manual, "utf8").trim(), "");
    finishLogin();
    detach("F12");
    const opened = JSON.parse(await expectResult(/SSH connected to build\.example/));
    expect(opened.content[0].text).toContain(`remote_bash with {"session_id":"${opened.details.session_id}"`);
    const id = opened.details.session_id;
    expect(existsSync(join(root, "identity-calls"))).toBe(false);
    const originalShell = readFileSync(serial, "utf8");
    await see(/SSH build\.example.*connected/);
    for (let i = 0; i < 2; i++) {
      key("Left", "Enter");
      expect(await see(/Read-only.*SSH build\.example/)).not.toContain("Connecting");
      await see(/target-fixture>/);
      line('touch "$PI_FIXTURE_ROOT/should-not-exist"');
      key("Escape");
      await see(/SSH build\.example.*connected/);
      expect(readFileSync(serial, "utf8")).toBe(originalShell);
      expect(existsSync(join(root, "should-not-exist"))).toBe(false);
      expect(sshSockets()).toHaveLength(1);
    }
    expect(existsSync(join(root, "identity-calls"))).toBe(false);
    for (const foreign of ["workspace", "session"]) {
      line(`/fixture-ssh ${JSON.stringify({ action: "disk", session_id: id, foreign })}`);
      await expectResult(/belongs to this Pi session/);
    }
    line(`/fixture-ssh ${JSON.stringify({ action: "disk", session_id: id, host: "other.example" })}`);
    await expectResult(/Use only the session ID/);
    line(`/fixture-ssh ${JSON.stringify({ action: "command", session_id: id })}`);
    await expectResult(/Unsupported managed SSH action/);
    line(`/fixture-ssh ${JSON.stringify({ action: "disk", session_id: id, attemptReattach: true })}`);
    await see(/Run read-only SSH diagnostic/);
    const reattachResult = join(root, "reattach-result");
    await expect.poll(() => existsSync(reattachResult) && readFileSync(reattachResult, "utf8")).toMatch(/interaction is in progress|busy/);
    key("Down", "Enter");
    await expectResult(/SSH diagnostic declined/);
    expect(existsSync(diskCalls)).toBe(false);
    await confirmIdentity(id);
    expect(readFileSync(join(root, "identity-calls"), "utf8")).toBe("identity\n");
    await diagnostic("disk", id, /fixture 100 20 80/);
    expect(readFileSync(diskCalls, "utf8")).toBe("buildbot$\n");
    line(`/fixture-ssh ${JSON.stringify({ action: "terminal", session_id: id })}`);
    await see(/Open SSH terminal/);
    key("Enter");
    await see(/target-fixture>/);
    line("clear; printf '%s\\n' \"$ssh_fixture_value\"");
    const redrawn = await see(/^kept\s*$/m);
    expect(redrawn).toContain("SSH stays connected");
    expect(redrawn).toContain("F12");
    expect(redrawn).not.toContain("Read-only");
    expect(redrawn).not.toContain("Connecting");
    detach("prefix");
    await expectResult(/SSH terminal handed back/);
    await see(/connected.*buildbot\$@selected\.example/);
    await expect.poll(() => stripVTControlCharacters(screen()).match(/connected.*buildbot\$@selected\.example/g)?.length, { timeout: 2500 }).toBe(1);
    line('/fixture-ssh {"action":"rows"}');
    const rows = JSON.parse(await expectResult(/"status":"connected"/));
    expect(rows).toMatchObject([{ id, status: "connected" }]);
    expect(rows).toHaveLength(1);
    line('/fixture-ssh {"action":"show-main"}');
    await see(/main.*idle/);
    key("Left");
    await see(/Enter detail/);
    if (!stripVTControlCharacters(screen()).includes("View Tree")) key("v");
    await see(/View Tree/);
    key("Down");
    const sheet = stripVTControlCharacters(await see(/Enter View read-only/));
    expect(sheet).not.toMatch(/folded|Enter expand|10\/25|Login stays/);
    key("Enter");
    await see(/Read-only.*SSH build\.example/);
    await see(/^kept\s*$/m);
    key("Escape");
    await see(/SSH build\.example.*connected/);
    key("Left", "Down");
    await see(/Enter view read-only.*x disconnect/);
    key("x");
    await see(/x again to disconnect/);
    key("x");
    await see(/closed.*buildbot\$@selected\.example/);
    await expect.poll(() => sshSockets().length).toBe(0);

    key("Escape", "Escape");

    await start("build.example");
    finishLogin();
    detach("F12");
    const changedId = JSON.parse(await expectResult(/SSH connected to build\.example/)).details.session_id;
    expect(changedId).not.toBe(id);
    await confirmIdentity(changedId);
    const changedAccount = join(root, "change-account");
    writeFileSync(changedAccount, "");
    const diskBeforeChange = readFileSync(diskCalls, "utf8");
    line(`/fixture-ssh ${JSON.stringify({ action: "disk", session_id: changedId })}`);
    await see(/Run read-only SSH diagnostic/);
    key("Enter");
    await expectResult(/SSH outcome unknown. No diagnostic was retried/);
    await expect.poll(() => sshSockets().length).toBe(0);
    expect(readFileSync(diskCalls, "utf8")).toBe(diskBeforeChange);
    rmSync(changedAccount);

    await start("build.example");
    finishLogin();
    detach("F12");
    const interruptedId = JSON.parse(await expectResult(/SSH connected to build\.example/)).details.session_id;
    writeFileSync(join(root, "hold-disk"), "");
    line(`/fixture-ssh ${JSON.stringify({ action: "disk", session_id: interruptedId })}`);
    await see(/Read the hostname and login account/);
    key("Enter");
    await see(/reports buildbot\$@selected\.example/);
    key("Enter");
    await see(/Read root filesystem usage on buildbot\$@selected\.example/);
    key("Enter");
    await expect.poll(() => existsSync(diskPid)).toBe(true);
    const disk = Number(readFileSync(diskPid, "utf8"));
    process.kill(Number(readFileSync(serial, "utf8")), "SIGKILL");
    try { process.kill(disk, "SIGKILL"); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
    await expectResult(/SSH outcome unknown. No diagnostic was retried/);
    line(`/fixture-ssh ${JSON.stringify({ action: "disk", session_id: interruptedId })}`);
    await expectResult(/managed SSH connection is not connected/);
    expect(readFileSync(diskPid, "utf8").trim().split("\n")).toHaveLength(1);
    await expect.poll(() => sshSockets().length).toBe(0);

    await start("buildbot$@build.example");
    finishLogin();
    detach("F12");
    const { details: { session_id: lostId } } = JSON.parse(await expectResult(/SSH connected to buildbot\$@build\.example/));
    process.kill(Number(readFileSync(serial, "utf8")), "SIGKILL");
    await expect.poll(() => sshSockets().length).toBe(0);
    line(`/fixture-ssh ${JSON.stringify({ action: "identity", session_id: lostId })}`);
    await expectResult(/managed SSH connection is not connected/);

    for (const route of [{ jump_host: "jump.example" }, { bastion: "gateway.example" }]) {
      line(`/fixture-ssh ${JSON.stringify({ action: "open", host: "jump-target.example", ...route })}`);
      await expectResult(/Shared menus are unsupported/);
    }
    rmSync(join(root, "hold-disk"));
    rmSync(manual);
    await start("buildbot$@jump-target.example");
    const jumpId = JSON.parse(await expectResult(/SSH connected to buildbot/)).details.session_id;
    line(`/fixture-ssh ${JSON.stringify({ action: "disconnect", session_id: jumpId })}`);
    await expectResult(/connection remains open/);
    const [socket] = sshSockets();
    expect(execFileSync(systemTmux, ["-S", socket!, "show-options", "-gv", "status-interval"],
      { env, encoding: "utf8" }).trim()).toBe("0");
    line(`/fixture-ssh ${JSON.stringify({ action: "background", session_id: jumpId })}`);
    const background = JSON.parse(await expectResult(/"after":/));
    expect(background).toMatchObject({
      target: "buildbot$@jump-target.example", scopeResults: [false, false, false], deniedResolution: false,
      additionalIdentityCalls: "identity\n",
      wrongIdentity: expect.stringMatching(/expected SSH target/i), main: expect.stringMatching(/Main confinement/),
      background: expect.stringMatching(/Background tasks confinement/), overflow: expect.stringMatching(/no free background channels/),
      handoff: expect.stringMatching(/busy with background operations/), foreground: "foreground",
      disconnect: expect.stringMatching(/busy with background operations/),
      finished: ["ready", "ready", "ready", "ready"], after: { exitCode: 7, stdout: "cdef", stderr: "lure" },
      timeout: { timedOut: true }, diagnostic: true, exposedControlPath: false,
    });
    expect(background.keys.sort()).toEqual(["identity", "retain", "run", "target"]);
    expect(background.identities).toEqual(Array.from({ length: 16 }, () => ({ hostname: "selected.example", account: "buildbot$" })));
    expect(existsSync(forbidden)).toBe(false);
    const run = (command: string, extra = {}) => line(`/fixture-ssh ${JSON.stringify({
      toolName: "remote_bash", session_id: jumpId, command, ...extra,
    })}`);
    run("  ");
    await expectResult(/remote bash command is required/);
    run("true", { host: "elsewhere" });
    await expectResult(/cannot combine session_id with host/);
    run("true", { foreign: "session" });
    await expectResult(/belongs to this Pi session/);
    run("printf 'one'; printf 'two' >&2; exit 7");
    const result = JSON.parse(await expectResult(/"exitCode":7/));
    expect(result.details).toMatchObject({ session_id: jumpId, target: "buildbot$@jump-target.example",
      exitCode: 7, mux: { state: "up", reused: true } });
    expect(result.content[0].text).toContain("one");
    expect(result.content[0].text).toContain("two");
    run('printf "%s" "$PWD/$CHECK"', { workdir: "/", env: { CHECK: "still connected" } });
    expect(JSON.parse(await expectResult(/still connected/)).details).toMatchObject({
      exitCode: 0, workdir: "/", output: "//still connected",
    });
    const beforeDisk = readFileSync(diskCalls, "utf8");
    line(`/fixture-ssh ${JSON.stringify({ action: "disk", session_id: jumpId })}`);
    await see(/Read the hostname and login account/);
    key("Enter");
    await see(/reports buildbot\$@selected\.example/);
    key("Escape");
    await expectResult(/SSH target declined/);
    const beforeIdentity = readFileSync(join(root, "identity-calls"), "utf8");
    await confirmIdentity(jumpId);
    expect(readFileSync(join(root, "identity-calls"), "utf8")).toBe(beforeIdentity + "identity\n");
    expect(readFileSync(diskCalls, "utf8")).toBe(beforeDisk);
    await diagnostic("disk", jumpId, /fixture 100 20 80/);
    expect(readFileSync(diskCalls, "utf8")).toBe(beforeDisk + "buildbot$\n");
    expect(readFileSync(join(root, "jump-logins"), "utf8")).toBe("login\n");
    expect(readFileSync(join(root, "control-checks"), "utf8")).toBe("check\ncheck\n");
    writeFileSync(changedAccount, "");
    const reuse = () => line(`/fixture-ssh ${JSON.stringify({ action: "background-reuse", session_id: jumpId, command: "touch wrong-account" })}`);
    reuse();
    expect(JSON.parse(await expectResult(/SSH outcome unknown. The command was not retried/)).resolved).toBe(false);
    expect(existsSync(join(root, "wrong-account"))).toBe(false);
    await expect.poll(() => sshSockets().length).toBe(0);
    rmSync(changedAccount);

    run("true");
    await expectResult(/managed SSH connection is not connected/);
    reuse();
    expect(JSON.parse(await expectResult(/managed SSH connection is not connected/)).resolved).toBe(false);
    expect(readFileSync(join(root, "jump-logins"), "utf8")).toBe("login\n");

    line('/fixture-ssh {"action":"open","host":"gateway.example"}');
    await see(/Gateway OTP/);
    line("123456");
    // The local proxy closes after receiving input. No network connection is made.
    await expectResult(/"error":/);
    expect(existsSync(join(root, "gateway-accepted"))).toBe(true);
    await expect.poll(() => sshSockets().length).toBe(0);

    const attachments = join(root, "attachments");
    rmSync(attachments);
    line('/fixture-ssh {"action":"open","host":"unreachable.example"}');
    await expectResult(/"error":/);
    await expect.poll(() => sshSockets().length).toBe(0);
    expect(existsSync(attachments)).toBe(false);
    line('/fixture-ssh {"toolName":"remote_bash","host":"notice.invalid","command":"printf direct"}');
    const notice = JSON.parse(await expectResult(/"exitCode":0|"error":/));
    expect(notice.details.output).toBe("direct");
    expect(notice.details.session_id).toBeUndefined();
    expect(existsSync(attachments)).toBe(false);
    line('/fixture-ssh {"action":"open","host":"ops@prod:blue"}');
    const fastId = JSON.parse(await expectResult(/SSH connected to ops@prod:blue/)).details.session_id;
    const repeated = [];
    for (let i = 0; i < 2; i++) {
      line('/fixture-ssh {"action":"open","host":"ops@prod:blue"}');
      repeated.push(JSON.parse(await expectResult(/"session_id"|"error":/)).details?.session_id);
    }
    line('/fixture-ssh {"action":"rows"}');
    const listed: { id: string; name: string; status: string }[] = JSON.parse(await expectResult(/ops@prod:blue/));
    const activeRows = listed.filter(row => row.name === "SSH ops@prod:blue" && row.status === "connected");
    expect(activeRows.map(row => row.id)).toEqual([fastId]);
    expect(repeated).toEqual([fastId, fastId]);
    expect(existsSync(attachments)).toBe(false);
    expect(readFileSync(join(root, "key-logins"), "utf8")).toBe("login\n");
    line('/fixture-ssh {"action":"open","host":"ops@prod:blue","new_connection":true}');
    const independentId = JSON.parse(await expectResult(/SSH connected to ops@prod:blue/)).details.session_id;
    expect(independentId).not.toBe(fastId);
    line('/fixture-ssh {"action":"open","host":"ops@prod:blue"}');
    await expectResult(/Multiple SSH connections match/);
    expect(sshSockets()).toHaveLength(2);
    line(`/fixture-ssh ${JSON.stringify({ action: "disconnect", session_id: independentId })}`);
    await expectResult(/SSH connection closed/);
    line(`/fixture-ssh ${JSON.stringify({ action: "disconnect", session_id: fastId, foreign: "session" })}`);
    await expectResult(/belongs to this Pi session/);
    expect(sshSockets()).toHaveLength(1);
    rmSync(join(root, "jump-control"));
    line(`/fixture-ssh ${JSON.stringify({ action: "watch-interval", session_id: fastId })}`);
    const watches = JSON.parse(await expectResult(/SSH connection closed|"error":/));
    expect(watches).toMatchObject({ both: expect.stringMatching(/jobs or watches/), one: expect.stringMatching(/jobs or watches/),
      closed: { details: { session_id: fastId } } });
    await expect.poll(() => sshSockets().length).toBe(0);

    const runByHost = (marker: string) => line(`/fixture-ssh ${JSON.stringify({
      toolName: "remote_bash", host: mfaHost,
      command: `echo '${marker}' >> "$PI_FIXTURE_ROOT/mfa-commands"; printf '%s' '${marker}'`,
    })}`);
    line('/fixture-ssh {"toolName":"ssh_profile","action":"use","host":"prod+blue"}');
    await expectResult(/Active SSH profile/);
    line('/fixture-ssh {"toolName":"remote_bash","command":"touch mfa-commands"}');
    await see(/Fixture password:/);
    line(fixtureKey);
    await see(/Fixture MFA code:/);
    detach("F12");
    await expectResult(/SSH terminal closed before handoff/);
    await expect.poll(() => sshSockets().length).toBe(0);
    expect(existsSync(mfaCommands)).toBe(false);

    line('/fixture-ssh {"toolName":"ssh_profile","action":"clear"}');
    await expectResult(/profile cleared/);
    runByHost("first");
    await see(/Fixture password:/);
    line(fixtureKey);
    await see(/Fixture MFA code:/);
    expect(existsSync(mfaCommands)).toBe(false);
    line(fixtureMfa);
    const first = JSON.parse(await expectResult(/"exitCode":0|"error":/));
    expect(first).toMatchObject({ details: {
      session_id: expect.stringMatching(/\S/), target: mfaHost, output: "first", exitCode: 0,
    } });
    expect(readFileSync(mfaCommands, "utf8")).toBe("first\n");

    line(`/fixture-ssh ${JSON.stringify({ action: "open", host: mfaHost })}`);
    const reused = JSON.parse(await expectResult(/"session_id"|"error":/));
    expect(reused.details.session_id).toBe(first.details.session_id);
    line(`/fixture-ssh ${JSON.stringify({ action: "disconnect", session_id: first.details.session_id, user_requested: false })}`);
    await expectResult(/connection remains open/);
    runByHost("second");
    const second = JSON.parse(await expectResult(/"exitCode":0|"error":/));
    expect(second).toMatchObject({ details: {
      session_id: first.details.session_id, target: mfaHost, output: "second", exitCode: 0,
    } });
    expect(readFileSync(mfaCommands, "utf8")).toBe("first\nsecond\n");
    expect(readFileSync(mfaLogins, "utf8")).toBe("login\nlogin\n");
    expect(existsSync(join(root, "empty-answer"))).toBe(false);

    line(`/fixture-ssh ${JSON.stringify({ action: "disconnect", session_id: first.details.session_id, user_requested: true })}`);
    await expectResult(/SSH connection closed/);
    expect(readFileSync(join(root, "closed-masters"), "utf8").split("\n").filter(host => host === mfaHost)).toHaveLength(1);
    await expect.poll(() => sshSockets().length).toBe(0);

    line('/fixture-ssh {"toolName":"ssh_menu_session","action":"open","host":"menu.example"}');
    await see(/Open SSH login/);
    key("Enter");
    await see(/Pi SSH .*F12/);
    await see(/target-fixture>/);
    detach("F12");
    await see(/Verify selected server/);
    key("Enter");
    await see(/Confirm diagnostic target/);
    key("Enter");
    const menu = JSON.parse(await expectResult(/menu-user/));
    const menuId = menu.content[0].text.match(/Session (\S+)/)[1];
    const menuAction = (action: string, extra = {}) => line(`/fixture-ssh ${JSON.stringify({
      toolName: "ssh_menu_session", action, session_id: menuId, ...extra,
    })}`);
    menuAction("close");
    await expectResult(/connection remains open/);
    for (const action of ["disk", "identity"]) {
      menuAction(action);
      await see(/Run diagnostic/);
      key("Escape");
      await expectResult(/Diagnostic cancelled/);
    }
    menuAction("disk");
    await see(/Run diagnostic/);
    key("Enter");
    await expectResult(/fixture 100 20 80/);
    menuAction("close", { user_requested: true });
    await expectResult(/Connection closed/);
    menuAction("identity");
    await expectResult(/Session missing/);

    // Accelerate only the login deadline. Pi cannot run timers or
    // process a disconnect while stopped. The private server must end SSH itself.
    const piPid = Number(readFileSync(join(root, "pi-pid"), "utf8"));
    expect(piPid).toBeGreaterThan(1);
    expect(piPid).toBe(Number(terminal("display-message", "-p", "-t", "pi", "#{pane_pid}")));
    const openKeyLogin = async (short = false) => {
      rmSync(serial, { force: true });
      line(short ? '/fixture-ssh {"action":"short-login"}' : '/fixture-ssh {"action":"open","host":"ops@prod:blue"}');
      await expectResult(short ? /short login ready/ : /SSH connected to ops@prod:blue/);
      await expect.poll(() => existsSync(serial) && Number(readFileSync(serial, "utf8")) > 1).toBe(true);
      const pid = Number(readFileSync(serial, "utf8"));
      expect(isRunning(pid)).toBe(true);
      // The fixture master stays available after its terminal exits until
      // ssh -O exit targets that login's control path.
      const control = join(sshSockets()[0]!, "..", "control");
      expect(existsSync(control)).toBe(true);
      return { pid, control };
    };
    const expiring = await openKeyLogin(true);
    process.kill(piPid, "SIGSTOP");
    try {
      await expect.poll(() => isRunning(expiring.pid) || existsSync(expiring.control), { timeout: 6000 }).toBe(false);
      expect(isRunning(piPid)).toBe(true);
    } finally { process.kill(piPid, "SIGCONT"); }
    await expect.poll(() => sshSockets().length).toBe(0);


    // Kill the actual fixture Pi with a managed login and a bastion terminal
    // still attached. No session_shutdown handler can run.
    const managed = await openKeyLogin();
    rmSync(serial);
    line('/fixture-ssh {"toolName":"ssh_menu_session","action":"open","host":"menu.example"}');
    await see(/Open SSH login/);
    key("Enter");
    await see(/Pi SSH .*F12/);
    await see(/target-fixture>/);
    const menuPid = Number(readFileSync(serial, "utf8"));
    expect(isRunning(menuPid)).toBe(true);
    expect(isRunning(managed.pid)).toBe(true);
    process.kill(piPid, "SIGKILL");
    await expect.poll(() => [managed.pid, menuPid].filter(isRunning), { timeout: 5000 }).toEqual([]);
    await expect.poll(() => existsSync(managed.control)).toBe(false);
  } finally {
    for (const socket of sshSockets()) spawnSync("tmux", ["-S", socket, "kill-server"], { env, stdio: "ignore", timeout: 3000 });
    spawnSync("tmux", ["-L", "fixture", "kill-server"], { env, stdio: "ignore", timeout: 3000 });
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
}, 65_000);
