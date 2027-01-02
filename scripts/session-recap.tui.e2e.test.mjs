import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";

import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { ModelRegistry } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";

const root = fileURLToPath(new URL("../", import.meta.url));
const cli = process.env.PI_RECAP_TEST_CLI || join(root, "node_modules/.bin/pi");
const harness = process.env.PI_RECAP_TEST_PACKAGE || join(root, "packages/pi-better-harness");
const supported = process.env.PI_RECAP_TEST_CLI || typeof ModelRegistry.prototype.streamSimple === "function";
for (const tuiMode of ["regular", "fullscreen"]) test(
  `${tuiMode}: edit recap settings and isolate auxiliary requests in a real foreground Pi conversation`,
  {
    skip: !supported || spawnSync("tmux", ["-V"]).status !== 0,
  },
  async (t) => {
    const fullscreen = tuiMode === "fullscreen";
    const dir = mkdtempSync(join(tmpdir(), "pi-recap-tui-"));
    const agent = join(dir, "agent");
    const socket = "pi-recap-" + process.pid;
    const requests = [];
    const affinity = [];
    const prompt = "RECAP-STYLE-CANARY";
    const panel = "RECAP-OUTPUT-CANARY";
    const questions = ["能检查一下拆分配置需要修改哪些代码和测试吗？", "Inspect the deployment logs?", "Verify the rollout?"];
    const [suggestion, followUp, finalSuggestion] = questions;
    const edited = (fullscreen ? finalSuggestion : suggestion) + " Please.";
    const afterEdit = "Check the report?";
    let question = suggestion;
    const server = createServer(async (req, res) => {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw);
      requests.push(body);
      affinity.push([
        req.headers["session_id"],
        req.headers["x-session-affinity"],
        body.prompt_cache_key,
        body.previous_response_id,
      ]);
      const isRecap = body.messages.some((m) => String(m.content).includes(prompt));
      if (!isRecap) {
        const content = body.messages.at(-1).content;
        const text = typeof content === "string" ? content : content[0].text;
        question = text === edited ? afterEdit : text === suggestion ? followUp : text === followUp ? finalSuggestion : suggestion;
      }
      const text = isRecap ? JSON.stringify({ recap: panel, next: "Verify the staged install.", suggestion: question }) : "Confirmed foreground answer.";
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const [delta, finish_reason] of [
        [{ role: "assistant", content: text }, null],
        [{}, "stop"],
      ]) {
        res.write(
          "data: " +
            JSON.stringify({
              id: "chatcmpl-fixture",
              object: "chat.completion.chunk",
              created: 1,
              model: "answer",
              choices: [{ index: 0, delta, finish_reason }],
            }) +
            "\n\n",
        );
      }
      res.end("data: [DONE]\n\n");
    });
    t.after(async () => {
      spawnSync("tmux", ["-L", socket, "kill-server"], { stdio: "ignore" });
      server.closeAllConnections();
      await new Promise((done) => server.close(done));
      rmSync(dir, { recursive: true, force: true });
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    mkdirSync(agent);
    const settings = JSON.stringify({ tuiMode, fullscreenCopyOnSelect: false, quietStartup: true, packages: [] });
    writeFileSync(join(agent, "settings.json"), settings);
    writeFileSync(
      join(agent, "models.json"),
      JSON.stringify({
        providers: {
          "recap-test": {
            baseUrl: "http://127.0.0.1:" + server.address().port + "/v1",
            api: "openai-completions",
            apiKey: "loopback",
            models: [{ id: "answer", name: "Recap fixture", contextWindow: 32000, maxTokens: 2000 }],
          },
        },
      }),
    );
    const manifest = JSON.parse(readFileSync(join(harness, "package.json"), "utf8"));
    const extensions = ["recap", "settings"].map((name) => {
      const entry = manifest.pi.extensions.find((path) => path.endsWith("/" + name + "/index.ts"));
      assert.ok(entry, name + " must be in the shipped extension manifest");
      return resolve(harness, entry);
    });
    const tmux = (...args) => execFileSync("tmux", ["-L", socket, ...args], { encoding: "utf8" });
    const screen = () => tmux("capture-pane", "-p", "-t", "recap");
    const key = (k) => tmux("send-keys", "-t", "recap", k);
    const send = (value) => tmux("send-keys", "-t", "recap", "-l", value);
    const actionRow = (pane, question) => pane.split("\n").findIndex(line => line.trim() === question + "  [ Send ]");
    const clickSend = (pane, question) => {
      const rows = pane.split("\n");
      const row = actionRow(pane, question);
      assert.ok(rows[row - 1].includes("────") && rows[row + 1].includes("────"),
        "the suggestion and Send share the empty editor row");
      const x = visibleWidth(rows[row].slice(0, rows[row].indexOf("Send"))) + 1;
      send(`\x1b[<0;${x};${row + 1}M\x1b[<0;${x};${row + 1}m`.repeat(3));
    };
    const wait = async (predicate) => {
      for (let i = 0; i < 240; i++) {
        const pane = screen();
        if (predicate(pane)) return pane;
        await delay(75);
      }
      assert.fail("Timed out; provider requests=" + requests.length + "\n" + screen());
    };
    const selectedTab = () => {
      const lines = tmux("capture-pane", "-p", "-e", "-t", "recap").split("\n");
      const title = lines.findIndex((line) => line.includes("Harness settings"));
      return title < 0 ? undefined : lines[title + 1]?.match(/\x1b\[7m\s+([^\x1b]+?)\s+\x1b\[/)?.[1];
    };
    const openTab = async (name) => {
      const visited = new Set();
      await wait(() => selectedTab() !== undefined);
      let current = selectedTab();
      while (current !== name) {
        assert.ok(!visited.has(current), `Missing tab ${name}\n${screen()}`);
        visited.add(current);
        key("Right");
        await wait(() => {
          const next = selectedTab();
          return next !== undefined && next !== current;
        });
        current = selectedTab();
      }
    };
    const select = async (label) => {
      for (let i = 0; i < 20; i++) {
        const prev = screen()
          .split("\n")
          .find((line) => line.startsWith("> "));
        if (prev?.startsWith("> " + label + " ")) return;
        key("Down");
        await wait((p) => p.split("\n").find((line) => line.startsWith("> ")) !== prev);
      }
      assert.fail("Missing setting " + label);
    };
    const args = [
      "env",
      "HOME=" + dir,
      "PI_CODING_AGENT_DIR=" + agent,
      "PI_OFFLINE=1",
      "PI_SKIP_VERSION_CHECK=1",
      cli,
      "--session-id",
      "b71af15a-15ec-4439-929e-42642f4b1592",
      "--no-extensions",
      "--no-skills",
      "--no-tools",
      "--model",
      "recap-test/answer",
      ...extensions.flatMap((e) => ["-e", e]),
    ];
    tmux(
      "new-session",
      "-d",
      "-s",
      "recap",
      "-c",
      dir,
      "-x",
      "120",
      "-y",
      "60",
      ...args,
      "--session-dir",
      join(dir, "enabled-sessions"),
    );
    await wait((p) => p.includes("answer") || p.includes("Recap fixture"));
    send("/harness-settings");
    key("Enter");
    await wait((p) => p.includes("Harness settings"));
    await openTab("Prompts");
    await wait((pane) => pane.includes("Recap prompt"));
    await select("Session recap");
    key("Enter");
    await wait((p) => /Session recap\s+On/.test(p));
    await select("Recap prompt");
    key("Enter");
    await wait((p) => p.includes("clear to restore default"));
    key("C-a");
    key("C-k");
    send(prompt);
    key("Enter");
    await wait((p) => p.includes("Harness settings"));
    key("Escape");
    await wait((p) => !p.includes("Harness settings"));
    assert.equal(requests.length, 0);
    send("First exchange");
    key("Enter");
    const first = await wait(p => p.includes("↳ Recap: " + panel) && p.includes(suggestion));
    const lines = first.split("\n");
    const recapRow = lines.findIndex(line => line.includes("↳ Recap:"));
    assert.ok(lines[recapRow + 1].includes("Next: Verify the staged install."));
    assert.equal(first.split(suggestion).length, 2, "the suggestion appears only once");
    assert.doesNotMatch(first, /Suggestion:/);
    send("My draft");
    await wait(p => p.includes("My draft") && !p.includes(suggestion) && !p.includes("[ Send ]"));
    key("C-u");
    await wait(p => !p.includes("My draft") && p.includes(suggestion));
    assert.equal(requests.length, 2, "clearing a draft restores the preview without a new request");
    send("\x1b[27u"); // CSI u keeps Escape distinct from the following Tab.
    key("Tab");
    send(" Please.");
    await wait(p => p.includes(suggestion + " Please."));
    assert.equal(requests.length, 2, "Tab fills an editable draft without sending it");
    key("C-c");
    const restored = pane => pane.split("\n").some(line => line.trim() === suggestion + (fullscreen ? "  [ Send ]" : ""));
    await wait(restored);
    key("Tab");
    send(" Again.");
    await wait(p => p.includes(suggestion + " Again.") && !p.includes("[ Send ]"));
    key("C-u");
    await wait(restored);
    assert.equal(requests.length, 2, "clearing and refilling the suggestion makes no provider request");
    send("Second exchange");
    key("Enter");
    const transcript = await wait(p => requests.length >= 4 && p.split(panel).length === 3 && p.split(suggestion).length === 2);
    assert.ok(transcript.indexOf(panel) < transcript.indexOf("Second exchange"));
    assert.ok(transcript.lastIndexOf(panel) > transcript.indexOf("Second exchange"));
    assert.equal(requests.length, 4);
    for (const body of [requests[0], requests[2]]) {
      assert.doesNotMatch(JSON.stringify(body), /RECAP-(STYLE|OUTPUT)-CANARY/);
      assert.ok(!JSON.stringify(body).includes(suggestion));
    }
    for (const body of [requests[1], requests[3]]) {
      assert.ok(JSON.stringify(body.messages).includes(prompt));
      assert.equal(body.tools?.length ?? 0, 0);
    }
    assert.deepEqual(requests[2].messages.slice(0, requests[0].messages.length), requests[0].messages);
    assert.deepEqual(requests[0].tools, requests[2].tools);
    if (fullscreen) {
      for (const [question, next, count] of [[suggestion, followUp, 6], [followUp, finalSuggestion, 8]]) {
        const pane = await wait(p => actionRow(p, question) >= 0);
        clickSend(pane, question);
        await wait(p => requests.length >= count && actionRow(p, next) >= 0);
        assert.equal(requests.length, count, "one foreground request and one recap per burst of clicks");
        const foreground = requests[count - 2];
        const message = foreground.messages.at(-1);
        assert.equal(message.role, "user");
        assert.deepEqual(message.content, typeof message.content === "string" ? question : [{ type: "text", text: question }]);
        assert.ok(!JSON.stringify(foreground).includes("My draft"));
        assert.ok(JSON.stringify(requests[count - 1].messages).includes(prompt));
      }
    }
    const beforeEdit = requests.length;
    key("Tab");
    send(" Please.");
    await wait(p => p.includes(edited) && !p.includes("[ Send ]"));
    assert.equal(requests.length, beforeEdit);
    key("Enter");
    await wait(p => requests.length === beforeEdit + 2 && p.includes(afterEdit));
    const submitted = requests[beforeEdit].messages.at(-1).content;
    assert.deepEqual(submitted, typeof submitted === "string" ? edited : [{ type: "text", text: edited }]);
    const beforeReload = requests.length;
    send("/reload");
    key("Enter");
    await wait(p => p.includes("Reloaded") && p.split(panel).length === beforeReload / 2 + 1 &&
      !p.includes("[ Send ]") && !p.includes(afterEdit));
    assert.equal(requests.length, beforeReload);
    tmux("new-session", "-d", "-s", "keep-alive");
    tmux("kill-session", "-t", "recap");
    writeFileSync(join(agent, "settings.json"), settings);
    tmux(
      "new-session",
      "-d",
      "-s",
      "recap",
      "-c",
      dir,
      "-x",
      "120",
      "-y",
      "38",
      ...args,
      "--session-dir",
      join(dir, "baseline-sessions"),
    );
    await wait((p) => p.includes("answer") || p.includes("Recap fixture"));
    send("First exchange");
    key("Enter");
    await wait((p) => requests.length === beforeReload + 1 && p.includes("Confirmed foreground answer."));
    send("Second exchange");
    key("Enter");
    await wait((p) => requests.length === beforeReload + 2 && p.includes("Confirmed foreground answer."));
    assert.deepEqual(requests[0], requests[beforeReload]);
    assert.deepEqual(requests[2], requests[beforeReload + 1]);
    assert.deepEqual(affinity[0], affinity[beforeReload]);
    assert.deepEqual(affinity[2], affinity[beforeReload + 1]);
  },
);
