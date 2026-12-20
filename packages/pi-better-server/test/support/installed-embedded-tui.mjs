import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, readdirSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";

export const shellQuote = value => `'${value.replaceAll("'", "'\\''")}'`;

export function installedTui(root, cwd, env, args, until) {
  for (const names of [["fd", "fdfind"], ["rg"], ["tmux"]]) {
    if (!names.some(name => spawnSync(name, [name === "tmux" ? "-V" : "--version"], { cwd, env, timeout: 3000 }).status === 0)) {
      throw new Error(`Installed TUI fixture requires ${names.join(" or ")} on PATH. Add the directory of the local executable to the runner's PATH.`);
    }
  }
  const temporary = join(root, "tmp");
  // Both tmux and OpenSSH require short Unix socket paths. All contents are
  // in the campaign directory and the alias is removed on shutdown.
  const alias = `/tmp/pbh-${randomUUID().slice(0, 8)}`;
  const trace = join(root, "live-tui.jsonl");
  const screenLog = join(root, "live-tui-screen.log");
  const options = { cwd, env: { ...env, PI_OFFLINE: "1", TERM: "xterm-256color", TMUX_TMPDIR: alias,
    PI_TEST_EMBEDDED_TUI_TRACE: trace }, encoding: "utf8", timeout: 3000 };
  const tmux = (...args) => execFileSync("tmux", ["-S", join(alias, "ui"), "-f", "/dev/null", ...args], options);
  const close = () => {
    // Do not leave a nested SSH terminal if the owner failed before disconnect.
    for (const name of readdirSync(temporary).filter(name => name.startsWith("pi-ssh-"))) {
      try { execFileSync("tmux", ["-S", join(alias, name, "socket"), "kill-server"], { ...options, stdio: "ignore" }); }
      catch { /* Already gone. */ }
    }
    try { tmux("kill-server"); } catch { /* Already gone. */ }
    unlinkSync(alias);
  };
  symlinkSync(temporary, alias);
  try { tmux("new-session", "-d", "-s", "proof", "-x", "140", "-y", "46", "-c", cwd, ...args); }
  catch (error) { close(); throw error; }
  const key = (...keys) => tmux("send-keys", "-t", "proof", ...keys);
  const prompt = text => { key("-l", text); key("Enter"); };
  const events = () => !existsSync(trace) ? [] : readFileSync(trace, "utf8").trimEnd().split("\n").filter(Boolean).map(JSON.parse);
  const find = (label, predicate, after = 0) => until(`${label}; see ${trace}`, () => events().slice(after).find(predicate));
  const capture = () => {
    const text = stripVTControlCharacters(tmux("capture-pane", "-p", "-t", "proof"));
    writeFileSync(screenLog, text);
    return text;
  };
  const screen = (pattern, label = String(pattern)) => until(`${label}; see ${screenLog}`, () => {
    const text = capture();
    return pattern.test(text) && text;
  });
  let sequence = 0;
  return { close, key, prompt, screen, events, find, async ready() {
    let acceptedTrust = false;
    await until(`Installed Pi did not reach interactive session startup; see ${screenLog} and ${trace}`, () => {
      // The model footer renders before Pi enables its command handler.
      if (events().some(event => event.type === "fixture-tui-ready")) return true;
      if (capture().includes("Trust project folder?") && !acceptedTrust) {
        key("Enter");
        acceptedTrust = true;
      }
      return false;
    });
  }, async serving() {
    const after = events().length;
    prompt("/fixture-serving");
    return find("TUI serving observation unavailable", event => event.type === "fixture-serving", after);
  }, async tool(name, params) {
    const toolCallId = `tui-tool-${++sequence}`;
    prompt(`background fixture ${JSON.stringify({ name, params, key: toolCallId })}`);
    const result = await find(`TUI tool ${name} did not return`, event => event.type === "tool_result" && event.toolCallId === toolCallId);
    const after = events().findIndex(event => event.type === "tool_result" && event.toolCallId === toolCallId) + 1;
    await find(`TUI turn for ${name} did not settle`, event => event.type === "fixture-settled", after);
    return result;
  } };
}
