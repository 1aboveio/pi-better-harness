import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { attachCommand } from "../src/remote/attach.ts";
import { DaemonClient } from "../src/client.ts";
import { encodeLine } from "../src/protocol.ts";
import { Client, gate, llmCalls, makeEnv, spawnDaemon, waitFor, type Env } from "./helpers.ts";

const here = dirname(fileURLToPath(import.meta.url));
const cliPath = join(here, "..", "src", "remote-cli.ts");
const haveTmux = spawnSync("tmux", ["-V"]).status === 0;

describe("attachCommand", () => {
  it("is plain tmux locally and ssh -t into the host's tmux remotely", () => {
    const tmux = ["tmux", "-L", "x", "attach", "-t", "=pi-abc"];
    assert.deepEqual(attachCommand(undefined, tmux), tmux);
    assert.deepEqual(attachCommand("r9", tmux), ["ssh", "-t", "--", "r9", ...tmux]);
    assert.deepEqual(attachCommand("r9", ["tmux", "attach", "-t", "a b"]).slice(-1), ["'a b'"]);
  });
});

describe("pi-remote attach (tmux companion on a real daemon)", { skip: haveTmux ? false : "tmux is not installed", concurrency: false }, () => {
  let env: Env;
  let daemon: ChildProcess;
  let socketPath: string;
  const tmuxSocket = `pbs-${randomBytes(4).toString("hex")}`;
  let sessionId = "";
  let repo = "";
  const ptys: Array<() => void> = [];

  const tmux = (...args: string[]): string => spawnSync("tmux", ["-L", tmuxSocket, ...args], { encoding: "utf8" }).stdout;
  const pane = (): string => tmux("capture-pane", "-p", "-S", "-500", "-t", `=pi-${sessionId.slice(0, 12)}:`);
  const type = (text: string): void => void tmux("send-keys", "-t", `=pi-${sessionId.slice(0, 12)}:`, "-l", text, ";", "send-keys", "-t", `=pi-${sessionId.slice(0, 12)}:`, "Enter");
  const userTexts = (): string[] => llmCalls(env).map((c) => c.messages.filter((m) => m.role === "user").at(-1)?.text ?? "");

  function runCli(args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
    return new Promise((resolve) => {
      const child = spawn(process.execPath, [cliPath, ...args, "--socket", socketPath], { env: { ...process.env, ...env.vars, PI_REMOTE_STATE_DIR: join(env.root, "state") }, stdio: ["ignore", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      child.stdout!.on("data", (c: Buffer) => (stdout += c));
      child.stderr!.on("data", (c: Buffer) => (stderr += c));
      child.on("close", (code) => resolve({ code, stdout, stderr }));
    });
  }

  const summary = async (): Promise<any> => {
    const out = await runCli(["ls", "--json"]);
    return JSON.parse(out.stdout).find((s: any) => s.sessionId === sessionId);
  };

  before(async () => {
    env = makeEnv();
    env.vars.PI_SERVER_TMUX_SOCKET = tmuxSocket;
    // An already running host tmux can predate the attaching shell's opt-in.
    execFileSync("tmux", ["-L", tmuxSocket, "new-session", "-d", "-s", "preexisting"], {
      env: { ...process.env, ...env.vars, PI_BETTER_SERVER_ENABLE_REMOTE: "0" },
    });
    mkdirSync(join(env.root, "state"));
    repo = env.cwd;
    ({ child: daemon, socketPath } = await spawnDaemon(env));
    const created = await runCli(["new", "--model", "fake/fake-1", "--cwd", repo, "--name", "att", "seed"]);
    assert.equal(created.code, 0, created.stderr);
    sessionId = created.stdout.trim();
    await waitFor("seed turn", async () => (await summary())?.displayStatus === "idle");
  });

  after(() => {
    for (const stop of ptys) stop();
    spawnSync("tmux", ["-L", tmuxSocket, "kill-server"]);
    daemon?.kill("SIGKILL");
  });

  it("starts a companion terminal in a named tmux session that holds the controller lease", async () => {
    const out = await runCli(["attach", "att", "--no-attach", "--json"]);
    assert.equal(out.code, 0, out.stderr);
    const info = JSON.parse(out.stdout);
    assert.equal(info.created, true);
    tmux("kill-session", "-t", "=preexisting");
    assert.equal(info.tmuxSession, `pi-${sessionId.slice(0, 12)}`);
    assert.deepEqual(info.command, ["tmux", "-L", tmuxSocket, "attach", "-t", `=${info.tmuxSession}`]);
    assert.match(tmux("list-sessions", "-F", "#{session_name}"), new RegExp(`^${info.tmuxSession}$`, "m"));
    assert.equal((await summary()).hasController, true);
    await waitFor("pane to show attached banner", () => pane().includes("-- attached to att"));
    assert.match(pane(), /echo:seed/, "the pane opens with the session's earlier output");
  });

  it("typed input is delivered as a prompt when idle and as steer mid-turn", async () => {
    type("typed hello");
    await waitFor("prompt to reach the model", () => userTexts().includes("typed hello"));
    await waitFor("reply in the pane", () => pane().includes("echo:typed hello"));

    type("tool g1");
    await waitFor("gate g1", () => gate(env, "g1").started());
    await waitFor("session running", async () => (await summary()).displayStatus === "running");
    type("mid-turn nudge");
    gate(env, "g1").release();
    await waitFor("steer to reach the model", () => userTexts().includes("mid-turn nudge"));
    await waitFor("turn to end", async () => (await summary()).displayStatus === "idle");
    assert.match(pane(), /\[tool gate\]/);
  });

  it("detaching a real attached client leaves the session running; re-attach shows what happened meanwhile", async () => {
    const attachArgs = ["tmux", "-L", tmuxSocket, "attach", "-t", `=pi-${sessionId.slice(0, 12)}`];
    const viaPty = (): { stop: () => void; out: () => string } => {
      // Python's pty module gives tmux the terminal it insists on, the same on macOS and Linux. It also
      // wants a real pipe on stdin, which `sleep |` provides (a Node "pipe" is a socket).
      const script = `python3 -c 'import pty,sys;pty.spawn(sys.argv[1:])' ${attachArgs.join(" ")}`;
      const child = spawn("sh", ["-c", `sleep 120 | ${script}`], { stdio: ["ignore", "pipe", "pipe"], detached: true, env: { ...process.env, TERM: "xterm" } });
      let seen = "";
      child.stdout!.on("data", (c: Buffer) => (seen += c));
      child.stderr!.on("data", (c: Buffer) => (seen += `ERR:${c}`));
      const stop = (): void => {
        try {
          process.kill(-child.pid!, "SIGKILL");
        } catch {
          // already gone
        }
      };
      ptys.push(stop);
      return { stop, out: () => seen };
    };
    const first = viaPty();
    await waitFor("first attach to render the pane", () => first.out().includes("[pi-"));
    tmux("detach-client", "-s", `=pi-${sessionId.slice(0, 12)}`);
    await waitFor("tmux to detach the client", () => tmux("list-clients").trim() === "");
    first.stop();

    const steered = await runCli(["steer", "att", "while-away"]);
    assert.equal(steered.code, 0, steered.stderr);
    await waitFor("work to continue while detached", () => userTexts().includes("while-away"));
    assert.equal((await summary()).hasController, true, "the companion keeps the session while nobody is attached");

    const second = viaPty();
    await waitFor("re-attach to show the missed reply", () => second.out().includes("echo:while-away"));
    second.stop();
  });

  it("an extension dialog is answerable from the attached terminal", async () => {
    type("ask favourite colour?");
    await waitFor("dialog in the pane", () => pane().includes("? favourite colour?"));
    assert.equal((await summary()).needsInput.length, 1);
    let observer = await DaemonClient.connect(socketPath);
    try {
      const {data: frame} = await observer.call({type:"console_frame",sessionId});
      assert.equal(frame.sessionId,sessionId);
      assert.equal(frame.kind,"companion");
      assert.match(frame.screen,/favourite colour/);
      assert.equal(frame.questions.length,1);
      const target = "=pi-"+sessionId.slice(0,12)+":";
      const geometry = () => tmux("display-message","-p","-t",target,"#{pane_width}x#{pane_height}");
      const size = geometry();
      tmux("send-keys","-t",target,"-l","blu");
      await waitFor("controller edits visible to observer", async () => {
        const next = (await observer.call({type:"console_frame",sessionId})).data;
        return next.screen.includes("blu") && next.cursor?.x !== frame.cursor?.x;
      });
      observer.close();
      tmux("send-keys","-t",target,"-l","e");
      observer = await DaemonClient.connect(socketPath);
      await waitFor("reconnected observer sees the edited answer", async () =>
        (await observer.call({type:"console_frame",sessionId})).data.screen.includes("blue"));
      assert.equal(geometry(),size);
      tmux("send-keys","-t",target,"Enter");
    } finally { observer.close(); }
    await waitFor("answer to reach the tool", () => userTexts().length > 0 && llmCalls(env).some((c) => c.messages.some((m) => m.role === "toolResult" && m.text === "answer:blue")));
    await waitFor("dialog to clear", async () => (await summary()).needsInput.length === 0);
  });

  it("never lets a second writer in: one companion, one lease", async () => {
    // Two racing attach requests start exactly one companion.
    const [a, b] = await Promise.all([runCli(["attach", "att", "--no-attach", "--json"]), runCli(["attach", "att", "--no-attach", "--json"])]);
    assert.equal(a.code, 0, a.stderr);
    assert.equal(b.code, 0, b.stderr);
    assert.equal(tmux("list-sessions", "-F", "#{session_name}").split("\n").filter(Boolean).length, 1);
    assert.equal(JSON.parse(a.stdout).created, false);

    // A second connection can neither take the lease nor answer for the companion.
    const other = await Client.connect(socketPath);
    const taken = await other.request({ type: "acquire_control", sessionId });
    assert.equal(taken.success, false);
    assert.match(taken.error, /Another connection holds the controller lease/);
    const answered = await other.request({ type: "extension_ui_response", sessionId, requestId: "x", value: "nope" });
    assert.equal(answered.success, false);
    assert.match(answered.error, /Only the controller can answer/);
    other.close();

    // A second console exits instead of becoming a second writer, and `answer` refuses too.
    const second = await runCli(["console", "att"]);
    assert.notEqual(second.code, 0);
    assert.match(second.stderr, /controller/);
    const answer = await runCli(["answer", sessionId, "--value", "x"]);
    assert.notEqual(answer.code, 0);
    assert.match(answer.stderr, /Another connection holds the controller lease/);
    assert.equal(llmCalls(env).filter((c) => c.messages.some((m) => m.text === "x")).length, 0);
  });

  it("a restarted companion catches up, and picks up a dialog raised while nobody was controlling", async () => {
    const stopped = await Client.connect(socketPath);
    assert.equal((await stopped.request({ type: "stop_companion", sessionId })).data.stopped, true);
    await waitFor("lease release", async () => !(await summary()).hasController);
    stopped.close();

    // Another client holds the lease: attach fails clearly instead of attaching to a companion that cannot take control.
    const holder = await Client.connect(socketPath);
    assert.equal((await holder.request({ type: "acquire_control", sessionId })).success, true);
    const refused = await runCli(["attach", "att", "--no-attach", "--json"]);
    assert.notEqual(refused.code, 0);
    assert.match(refused.stderr, /controller lease/);
    await waitFor("dead companion to be gone", () => tmux("list-sessions", "-F", "#{session_name}").trim() === "");
    holder.close();
    await waitFor("holder's lease release", async () => !(await summary()).hasController);

    // Raise a dialog with no controller at all.
    const steered = await runCli(["steer", "att", "ask while nobody is here?"]);
    assert.equal(steered.code, 0, steered.stderr);
    await waitFor("dialog pending", async () => (await summary()).needsInput.length === 1);

    // Deliver both cold-start requests together so they overlap in the daemon,
    // regardless of how long it takes a separate CLI process to start.
    const cold = await Client.connect(socketPath);
    try {
      const ids = ["cold-a", "cold-b"];
      const replies = ids.map(id => cold.responseFor(id));
      cold.sendRaw(ids.map(id => encodeLine({ id, type: "start_companion", sessionId })).join(""));
      const [a, b] = await Promise.all(replies);
      assert.equal(a.success, true, a.error);
      assert.equal(b.success, true, b.error);
      assert.deepEqual([a.data.created, b.data.created], [true, true], "both requests share the one start");
      assert.deepEqual(a.data, b.data);
      const late = await runCli(["attach", "att", "--no-attach", "--json"]);
      assert.equal(late.code, 0, late.stderr);
      const reused = JSON.parse(late.stdout);
      assert.equal(reused.created, false);
      assert.equal(reused.tmuxSession, a.data.tmuxSession);
    } finally {
      cold.close();
    }
    assert.equal(tmux("list-sessions", "-F", "#{session_name}").split("\n").filter(Boolean).length, 1);
    await waitFor("pane to replay old output", () => pane().includes("echo:typed hello"));
    await waitFor("pending dialog in the pane", () => pane().includes("? ask while nobody is here?") || pane().includes("while nobody is here?"));
    type("late answer");
    await waitFor("dialog answered from the new terminal", () => llmCalls(env).some((c) => c.messages.some((m) => m.role === "toolResult" && m.text === "answer:late answer")));
  });

  it("a move stops the running companion before the fence, so the lease is free", async () => {
    assert.equal((await summary()).hasController, true);
    const client = await Client.connect(socketPath);
    const fenced = await client.request({ type: "move_fence", sessionId, moveId: "move-fence-attach" });
    assert.equal(fenced.success, true, fenced.error);
    assert.equal(tmux("list-sessions", "-F", "#{session_name}").trim(), "", "the companion terminal is gone");
    await waitFor("lease release", async () => !(await summary()).hasController);
    assert.equal((await client.request({ type: "move_unfence", sessionId, moveId: "move-fence-attach" })).success, true);
    client.close();
  });

  it("a companion started while the fence waits for a turn is stopped when the fence is taken", async () => {
    const client = await Client.connect(socketPath);
    await client.request({ type: "stop_companion", sessionId });
    await waitFor("lease release", async () => !(await summary()).hasController);
    assert.equal((await client.request({ type: "prompt", sessionId, message: "tool g2" })).success, true);
    await waitFor("gate g2", () => gate(env, "g2").started());
    const fencing = client.request({ type: "move_fence", sessionId, moveId: "move-fence-wait" });
    const started = await client.request({ type: "start_companion", sessionId });
    assert.equal(started.success, true, started.error);
    assert.equal((await summary()).hasController, true, "the late companion holds the lease during the wait");
    gate(env, "g2").release();
    const fenced = await fencing;
    assert.equal(fenced.success, true, fenced.error);
    assert.equal(tmux("list-sessions", "-F", "#{session_name}").trim(), "", "the late companion is gone");
    assert.equal((await summary()).hasController, false);
    assert.equal((await client.request({ type: "move_unfence", sessionId, moveId: "move-fence-wait" })).success, true);
    client.close();
  });

  it("closing the session removes its companion", async () => {
    const client = await Client.connect(socketPath);
    assert.equal((await client.request({ type: "close_session", sessionId })).success, true);
    client.close();
    assert.equal(tmux("list-sessions", "-F", "#{session_name}").trim(), "");
  });
});
