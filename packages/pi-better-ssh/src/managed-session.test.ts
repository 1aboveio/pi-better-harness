import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { expect, it } from "vitest";

const repo = fileURLToPath(new URL("../../../", import.meta.url));
const hasTmux = process.platform !== "win32" && spawnSync("tmux", ["-V"]).status === 0;
const fixtureKey = "synthetic-menu-password";

it.skipIf(!hasTmux)("runs separately approved live reads on one menu login with OSC and resize blocked and stops after loss", async () => {
  const root = mkdtempSync("/tmp/pi-managed-ssh-");
  const env = {
    ...process.env, TMUX: "", TMUX_TMPDIR: root, TERM: "xterm-256color",
    PATH: `${root}:${process.env.PATH}`, PI_CODING_AGENT_DIR: join(root, "agent"),
    PI_OFFLINE: "1", PI_FIXTURE_ROOT: root,
    PI_FIXTURE_PTY: join(repo, "packages/pi-better-ssh/test/fixtures/audited-pty.py"),
  };
  for (const name of ["PI_SERVER_ACTIVATION_ID", "PI_SERVER_ROLLBACK_OPERATION_ID", "PI_SERVER_ROLLBACK_PERMIT"]) {
    delete (env as NodeJS.ProcessEnv)[name];
  }
  const resultPath = join(root, "result.json");
  const terminal = (...args: string[]) => execFileSync("tmux", ["-L", "fixture", "-f", "/dev/null", ...args], { env, encoding: "utf8", timeout: 3000 });
  const screen = () => terminal("capture-pane", "-p", "-e", "-t", "pi");
  const key = (...keys: string[]) => terminal("send-keys", "-t", "pi", ...keys);
  const line = (text: string) => { key("-l", text); key("Enter"); };
  async function see(pattern: RegExp) {
    let latest = "";
    for (let i = 0; i < 180; i++) {
      latest = screen();
      if (pattern.test(stripVTControlCharacters(latest))) return latest;
      await setTimeout(50);
    }
    throw new Error(`Expected ${pattern} in the fixture terminal:\n${latest.replaceAll(fixtureKey, "[fixture input]")}`);
  }
  async function expectResult(pattern: RegExp) {
    await expect.poll(() => existsSync(resultPath) ? readFileSync(resultPath, "utf8") : "", { timeout: 10_000 }).toMatch(pattern);
    const result = readFileSync(resultPath, "utf8");
    expect(result).not.toContain(fixtureKey);
    expect(result).not.toContain("Fixture password");
    rmSync(resultPath);
    return result;
  }
  function sshSockets() {
    return readdirSync(root).filter(name => name.startsWith("pi-ssh-")).map(name => join(root, name, "socket"));
  }
  async function approveCollector() {
    const shown = stripVTControlCharacters(await see(/PI_SSH_BEGIN_/));
    const lines = shown.split("\n").map(text => text.trim());
    const start = lines.findIndex(text => text === "(" || text === "{");
    const closing = lines[start] === "{" ? "}" : ")";
    const end = lines.findIndex((text, index) => index > start && text === closing);
    const command = start >= 0 && end > start ? lines.slice(start, end + 1) : undefined;
    if (!command) throw new Error("No approved diagnostic was visible");
    key("Enter");
    await see(/target-fixture>/);
    return command;
  }
  function submitCollector(command: string[]) {
    terminal("set-buffer", "--", `${command.join("\n")}\n`);
    terminal("paste-buffer", "-r", "-d", "-t", "pi");
  }
  function detach(shortcut: "F12" | "prefix") {
    if (shortcut === "F12") key("F12");
    else { key("C-b"); key("d"); }
  }
  async function start(host: string, bastion?: string) {
    line(`/fixture-ssh ${JSON.stringify({ action: "open", host, ...(bastion ? { bastion } : {}) })}`);
    await see(/Open managed SSH connection/);
    key("Enter");
    if (bastion) {
      await see(/Fixture password/);
      line(fixtureKey);
      await see(/Choose target/);
      line("1");
      await see(/Choose account/);
      line("2");
    }
    const attached = await see(/target-fixture>/);
    expect(attached).toMatch(/\x1b\[[\d;]*42m/);
    expect(attached).toContain("SSH stays connected");
    expect(attached).toContain("release, then");
    expect(attached).toContain("F12");
    expect(sshSockets()).toHaveLength(1);
  }
  function requestMenu(action: "identity" | "disk", session_id: string) {
    line(`/fixture-ssh ${JSON.stringify({ action, session_id })}`);
  }
  function requestToken(command: string[]) {
    return /_pi_token=([a-f0-9]{32})/.exec(command.join("\n"))![1];
  }
  async function runBlock(command: string[]) {
    const token = requestToken(command);
    submitCollector(command);
    await see(new RegExp(`^PI_SSH_END_${token}$`, "m"));
    detach("F12");
  }
  async function verifyMenu() {
    await runBlock(await approveCollector());
    await see(/Use buildbot\$@selected\.example/);
    key("Enter");
    const result = await expectResult(/Automatic execution unsupported/);
    expect(result).not.toContain("Filesystem");
    await see(/connected.*buildbot\$@selected\.example/);
    return JSON.parse(result).details.session_id as string;
  }
  async function diagnostic(action: "identity" | "disk", id: string, result: RegExp) {
    line(`/fixture-ssh ${JSON.stringify({ action, session_id: id })}`);
    await see(/Run read-only SSH diagnostic/);
    key("Enter");
    const output = await expectResult(result);
    await see(/connected.*@selected\.example/);
    return output;
  }

  try {
    mkdirSync(env.PI_CODING_AGENT_DIR);
    const serial = join(root, "shell-pid");
    const foreignWrites = join(root, "menu-input-after-loss");
    const diskPid = join(root, "disk-pid");
    const diskCalls = join(root, "disk-calls");
    writeFileSync(join(root, "ssh"), `#!/bin/sh
if [ "$1" = -F ]; then
  export FIXTURE_ACCOUNT='buildbot$'
  for command do :; done
  exec /bin/sh -c "$command"
fi
for target do :; done
if [ "$target" = gateway.example ] || [ "$target" = 'buildbot$@gateway.example' ]; then
  printf 'Fixture password: '
  stty -echo
  IFS= read -r password
  stty echo
  [ "$password" = '${fixtureKey}' ] || exit 1
  printf '\nChoose target: '
  read -r target
  [ "$target" = 1 ] || exit 1
  printf 'Choose account: '
  read -r account
  [ "$account" = 2 ] || exit 1
  echo login >> "$PI_FIXTURE_ROOT/logins"
  export FIXTURE_ACCOUNT='buildbot$'
  python3 "$PI_FIXTURE_PTY" /bin/bash --noprofile --rcfile "$PI_FIXTURE_ROOT/bashrc" -i
  printf '\nReturned to fixture menu: '
  while IFS= read -r input; do printf '%s\n' "$input" >> "$PI_FIXTURE_ROOT/menu-input-after-loss"; done
else
  [ "$target" = build.example ] || [ "$target" = 'buildbot$@build.example' ] || exit 1
  export FIXTURE_ACCOUNT='buildbot$'
  exec /bin/bash --noprofile --rcfile "$PI_FIXTURE_ROOT/bashrc" -i
fi
`, { mode: 0o700 });
    writeFileSync(join(root, "bashrc"), String.raw`printf '%s\n' "$$" > "$PI_FIXTURE_ROOT/shell-pid"
printf '\033[2J\033[H'
printf '\033]2;fixture title must be dropped\007'
PS1='target-fixture> '
`);
    writeFileSync(join(root, "hostname"), "#!/bin/sh\nprintf 'selected.example\\n'\n", { mode: 0o700 });
    writeFileSync(join(root, "id"), String.raw`#!/bin/sh
echo identity >> "$PI_FIXTURE_ROOT/identity-calls"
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
    writeFileSync(fixtureExtension, `import { writeFileSync } from 'node:fs';
import { registerManagedSsh } from ${JSON.stringify(join(repo, "packages/pi-better-ssh/src/managed-session.ts"))};
export default function(pi) {
  let tool;
  registerManagedSsh(new Proxy(pi, { get(target, key) {
    if (key === 'registerTool') return definition => { tool = definition; pi.registerTool(definition); };
    const value = target[key];
    return typeof value === 'function' ? value.bind(target) : value;
  } }));
  pi.registerCommand('fixture-ssh', { description: 'Run a managed SSH fixture', handler: async (args, ctx) => {
    try {
      const params = JSON.parse(args);
      const rows = () => globalThis[Symbol.for('pi-better-harness.navigator.state')].mainListRows;
      const { foreign, ...input } = params;
      const scope = foreign === 'workspace' ? { ...ctx, cwd: ctx.cwd + '/foreign' } : foreign === 'session' ? {
        ...ctx, sessionManager: { getSessionId: () => 'foreign-session' },
      } : ctx;
      const result = input.action === 'rows' ? rows() : await tool.execute('fixture', input, undefined, undefined, scope);
      writeFileSync(${JSON.stringify(resultPath)}, JSON.stringify(result));
    } catch (error) { writeFileSync(${JSON.stringify(resultPath)}, JSON.stringify({error: error.message})); }
  }});
}`);
    terminal("new-session", "-d", "-x", "110", "-y", "42", "-s", "pi", "-c", root,
      process.execPath, join(repo, "node_modules/.bin/pi"), "-e", join(repo, "packages/pi-better-background-tasks/src/index.ts"),
      "-e", fixtureExtension, "--approve", "--no-skills", "--no-context-files", "--no-session");
    await see(/Press ctrl\+o to show full startup help/);

    await start("build.example");
    line("ssh_fixture_value=kept");
    detach("F12");
    await see(/Verify selected SSH host/);
    key("Enter");
    await see(/Use buildbot\$@selected\.example/);
    key("Enter");
    const opened = JSON.parse(await expectResult(/buildbot\$@selected\.example/));
    const id = opened.details.session_id;
    for (const foreign of ["workspace", "session"]) {
      line(`/fixture-ssh ${JSON.stringify({ action: "disk", session_id: id, foreign })}`);
      await expectResult(/belongs to this Pi session/);
    }
    line(`/fixture-ssh ${JSON.stringify({ action: "disk", session_id: id, host: "other.example" })}`);
    await expectResult(/Use only the session ID/);
    line(`/fixture-ssh ${JSON.stringify({ action: "command", session_id: id })}`);
    await expectResult(/Unsupported managed SSH action/);
    line(`/fixture-ssh ${JSON.stringify({ action: "disk", session_id: id })}`);
    await see(/Run read-only SSH diagnostic/);
    key("Down", "Enter");
    await expectResult(/SSH diagnostic declined/);
    await diagnostic("identity", id, /selected\.example\\nbuildbot\$/);
    await diagnostic("disk", id, /fixture 100 20 80/);
    expect(readFileSync(diskCalls, "utf8")).toBe("buildbot$\n");
    key("Left", "Enter");
    await see(/Open terminal.*Disconnect/);
    key("o");
    await see(/Open SSH terminal/);
    key("Enter");
    await see(/target-fixture>/);
    line("clear; printf '%s\\n' \"$ssh_fixture_value\"");
    const redrawn = await see(/^kept\s*$/m);
    expect(redrawn).toContain("SSH stays connected");
    detach("prefix");
    await see(/connected.*buildbot\$@selected\.example/);
    await expect.poll(() => stripVTControlCharacters(screen()).match(/connected.*buildbot\$@selected\.example/g)?.length, { timeout: 2500 }).toBe(1);
    line('/fixture-ssh {"action":"rows"}');
    const rows = JSON.parse(await expectResult(/"status":"connected"/));
    expect(rows).toMatchObject([{ id, status: "connected" }]);
    expect(rows).toHaveLength(1);
    key("Left", "Enter");
    await see(/Open terminal.*Disconnect/);
    key("x");
    await see(/x again to disconnect/);
    key("x");
    await see(/closed.*buildbot\$@selected\.example/);
    await expect.poll(() => sshSockets().length).toBe(0);

    key("Escape", "Escape");
    await start("buildbot$@build.example", "buildbot$@gateway.example");
    expect(existsSync(join(root, "osc-dropped"))).toBe(true);
    terminal("resize-window", "-t", "pi", "-x", "100", "-y", "38");
    line("stty size");
    await see(/^30 170$/m);
    line("ssh_fixture_value=menu-kept");
    detach("prefix");
    const shell = readFileSync(serial, "utf8");
    const menuId = await verifyMenu();
    const identityCalls = () => readFileSync(join(root, "identity-calls"), "utf8");
    const before = identityCalls();
    requestMenu("identity", menuId);
    await see(/Read identity:/);
    const menu = await approveCollector();
    expect(identityCalls()).toBe(before);
    await runBlock(menu);
    await expectResult(/selected\.example\\nbuildbot\$/);
    expect(identityCalls()).toBe(before + "identity\n");
    requestMenu("disk", menuId);
    await see(/Read root filesystem usage:/);
    key("Down", "Enter");
    await expectResult(/SSH diagnostic declined/);
    requestMenu("disk", menuId);
    const diskBlock = await approveCollector();
    expect(readFileSync(diskCalls, "utf8")).toBe("buildbot$\n");
    await runBlock(diskBlock);
    await expectResult(/fixture 100 20 80/);
    expect(readFileSync(join(root, "logins"), "utf8")).toBe("login\n");
    expect(readFileSync(serial, "utf8")).toBe(shell);
    expect(readFileSync(diskCalls, "utf8")).toBe("buildbot$\nbuildbot$\n");
    await see(/connected.*buildbot\$@selected\.example/);
    key("Left", "Enter");
    await see(/bastion.*buildbot\$@gateway\.example/);
    await see(/Open terminal.*Disconnect/);
    key("o");
    await see(/Open SSH terminal/);
    key("Enter");
    await see(/target-fixture>/);
    line("clear; printf '%s\\n' \"$ssh_fixture_value\"");
    await see(/^menu-kept$/m);
    process.kill(Number(readFileSync(serial, "utf8")), "SIGKILL");
    await see(/Returned to fixture menu/);
    detach("prefix");
    await see(/Confirm selected SSH shell/);
    key("Down", "Enter");
    await see(/closed.*buildbot\$@selected\.example/);
    await expect.poll(() => sshSockets().length).toBe(0);

    // Lose the selected shell during a fresh collector. The outer menu
    // remains up and records input that a retry would have sent.
    await start("build.example", "gateway.example");
    detach("F12");
    writeFileSync(join(root, "hold-disk"), "");
    const interruptedId = await verifyMenu();
    requestMenu("disk", interruptedId);
    const interrupted = await approveCollector();
    submitCollector(interrupted);
    await expect.poll(() => existsSync(diskPid)).toBe(true);
    const disk = Number(readFileSync(diskPid, "utf8"));
    process.kill(Number(readFileSync(serial, "utf8")), "SIGKILL");
    try { process.kill(disk, "SIGKILL"); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
    await see(/Returned to fixture menu/);
    detach("F12");
    await expectResult(/No diagnostic was retried/);
    await see(/closed.*buildbot\$@selected\.example/);
    requestMenu("disk", interruptedId);
    await expectResult(/managed SSH connection is not connected/);
    expect(readFileSync(diskPid, "utf8").trim().split("\n")).toHaveLength(1);
    expect(existsSync(foreignWrites)).toBe(false);
    await expect.poll(() => sshSockets().length).toBe(0);

    await start("build.example", "gateway.example");
    detach("F12");
    const changedId = await verifyMenu();
    requestMenu("disk", changedId);
    const changedBlock = await approveCollector();
    rmSync(join(root, "hold-disk"));
    const priorCalls = readFileSync(diskCalls, "utf8");
    line("export FIXTURE_ACCOUNT=other");
    submitCollector(changedBlock);
    line("echo finished-invalid-read");
    await see(/^finished-invalid-read$/m);
    detach("F12");
    await expectResult(/SSH outcome unknown/);
    expect(readFileSync(diskCalls, "utf8")).toBe(priorCalls);
    await expect.poll(() => sshSockets().length).toBe(0);

    await start("build.example", "gateway.example");
    detach("F12");
    const staleId = await verifyMenu();
    requestMenu("identity", staleId);
    await approveCollector();
    const oldToken = requestToken(menu);
    line(`printf '\\nPI_SSH_BEGIN_%s\\nselected.example\\nbuildbot$\\nPI_SSH_END_%s\\n' ${oldToken} ${oldToken}`);
    await see(new RegExp(`^PI_SSH_END_${oldToken}$`, "m"));
    detach("F12");
    await expectResult(/SSH outcome unknown/);
    await expect.poll(() => sshSockets().length).toBe(0);

    await start("buildbot$@build.example");
    detach("F12");
    await see(/Verify selected SSH host/);
    key("Enter");
    await see(/Use buildbot\$@selected\.example/);
    key("Enter");
    const { details: { session_id: lostId } } = JSON.parse(await expectResult(/SSH connected to buildbot\$@selected\.example/));
    process.kill(Number(readFileSync(serial, "utf8")), "SIGKILL");
    await expect.poll(() => sshSockets().length).toBe(0);
    line(`/fixture-ssh ${JSON.stringify({ action: "identity", session_id: lostId })}`);
    await expectResult(/managed SSH connection is not connected/);
  } finally {
    for (const socket of sshSockets()) spawnSync("tmux", ["-S", socket, "kill-server"], { env, stdio: "ignore", timeout: 3000 });
    spawnSync("tmux", ["-L", "fixture", "kill-server"], { env, stdio: "ignore", timeout: 3000 });
    rmSync(root, { recursive: true, force: true });
  }
}, 65_000);
