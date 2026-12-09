import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { continuationModels, startContinuationModel } from "./support/subagent-offline-model.ts";
const framingModule = "./support/native-message-framing.mjs";
const { splitNativeFraming } = await import(framingModule);

test("continuation offline transport produces the original four native messages through the actual SDK", async () => {
  const base = resolve("../../.work/761"); mkdirSync(base, { recursive: true });
  const root = mkdtempSync(join(base, "model-transport-")), agentDir = join(root, "agent"); mkdirSync(agentDir);
  const model = await startContinuationModel(root);
  let session: Awaited<ReturnType<typeof createAgentSession>>["session"] | undefined;
  try {
    writeFileSync(join(agentDir, "models.json"), JSON.stringify(continuationModels(model.baseUrl)));
    const settingsManager = SettingsManager.inMemory({ defaultProvider: "test", defaultModel: "model" });
    const resourceLoader = new DefaultResourceLoader({ cwd: root, agentDir, settingsManager, noExtensions: true,
      noSkills: true, noContextFiles: true, noPromptTemplates: true, noThemes: true });
    await resourceLoader.reload();
    const manager = SessionManager.create(root, join(root, "sessions"));
    ({ session } = await createAgentSession({ cwd: root, agentDir, settingsManager, resourceLoader, sessionManager: manager, noTools: "all" }));
    await session.prompt("INITIAL TASK");
    assert.equal(session.getLastAssistantText(), "INITIAL ANSWER");
    const saved = manager.getSessionFile()!;
    await session.prompt("FIX IT");
    assert.equal(manager.getSessionFile(), saved);
    const native = readFileSync(saved, "utf8").trim().split("\n").map(line => JSON.parse(line)).filter(entry => entry.type === "message")
      .map(entry => ({ role: entry.message.role, text: typeof entry.message.content === "string" ? entry.message.content : entry.message.content.map((part: any) => part.text ?? "").join("") }));
const { framing, conversation: messages } = splitNativeFraming(native);
    assert.deepEqual(framing, framing.length ? [{ role: "system", text: "" }] : []);
    assert.deepEqual(messages, [
      { role: "user", text: "INITIAL TASK" }, { role: "assistant", text: "INITIAL ANSWER" },
      { role: "user", text: "FIX IT" }, { role: "assistant", text: "FOLLOWUP:FIX IT" },
    ]);
  } finally { session?.dispose(); await model.close(); }
});

test("held offline response distinguishes release from guard expiry without reopening the request", { timeout: 5000 }, async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const root = mkdtempSync(join(tmpdir(), "continuation-hold-"));
  let entered: (prompt: string) => void;
  let requests = 0;
  const model = await startContinuationModel(root, prompt => { requests++; entered(prompt); });
  try {
    for (const prompt of ["expired", "released", "driver-release", "driver-disconnect"]) {
      const driverOwned = prompt.startsWith("driver-");
      const disconnect = prompt === "driver-disconnect";
      const key = createHash("sha256").update(prompt).digest("hex");
      writeFileSync(join(root, `control-${key}.json`), JSON.stringify({
        holdForForegroundExit: true, holdLifetime: driverOwned ? "driver" : "timed",
      }));
      const accepted = new Promise<string>(resolve => { entered = resolve; });
      let req: ReturnType<typeof request>;
      const result = new Promise<number | undefined>((resolve, reject) => {
        req = request(model.baseUrl, { method: "POST" }, res => {
          res.resume();
          res.on("end", () => resolve(res.statusCode));
          res.on("error", reject);
        });
        req.on("error", error => disconnect ? resolve(undefined) : reject(error));
        req.end(JSON.stringify({ model: "model", messages: [{ role: "user", content: prompt }] }));
      });
      assert.equal(await accepted, prompt);
      const openedAt = model.gate(key)?.openedAt;
      assert.equal(model.gate(key)?.state, "waiting");
      t.mock.timers.tick(59_999);
      assert.equal(model.gate(key)?.state, "waiting");
      if (driverOwned) {
        t.mock.timers.tick(8_294); // Same-runtime Windows still needed its worker at 68,293 ms.
        assert.equal(model.gate(key)?.state, "waiting");
      }
      if (prompt === "expired") t.mock.timers.tick(1);
      else if (disconnect) req!.destroy();
      else writeFileSync(join(root, `release-${key}`), "");
      assert.equal(await result, disconnect ? undefined : prompt === "expired" ? 400 : 200);
      if (!disconnect) {
        assert.deepEqual(model.gate(key), { openedAt, state: prompt === "expired" ? "expired" : "released", settledAt: Date.now() });
      } else {
        // Client and server close callbacks can be delivered in either order.
        while (model.gate(key)?.state === "waiting") await nextTurn(undefined, { signal: t.signal });
        assert.deepEqual(model.gate(key), { openedAt, state: "closed", settledAt: Date.now() });
        writeFileSync(join(root, `release-${key}`), "");
        assert.equal(model.gate(key)?.state, "closed");
      }
    }
    assert.equal(requests, 4);
  } finally {
    await model.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("abandoning the driver closes the held socket without publishing a model answer", { timeout: 5000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), "continuation-abandon-"));
  const prompt = "abandoned driver";
  const key = createHash("sha256").update(prompt).digest("hex");
  writeFileSync(join(root, `control-${key}.json`), JSON.stringify({ holdForForegroundExit: true, holdLifetime: "driver" }));
  const provider = new URL("./support/subagent-offline-model.ts", import.meta.url).href;
  const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", `
    import { startContinuationModel } from ${JSON.stringify(provider)};
    const model = await startContinuationModel(${JSON.stringify(root)}, prompt => {
      setImmediate(() => process.send({ prompt, state: model.gate(${JSON.stringify(key)})?.state }));
    });
    process.send({ baseUrl: model.baseUrl });
  `], { stdio: ["ignore", "ignore", "inherit", "ipc"] });
  const exit = once(child, "exit");
  try {
    const [{ baseUrl }] = await once(child, "message", { signal: t.signal });
    const entered = once(child, "message", { signal: t.signal });
    const result = new Promise<string>((resolve, reject) => {
      const req = request(baseUrl, { method: "POST", signal: t.signal }, response => {
        response.resume();
        reject(new Error(`Abandoned driver supplied HTTP ${response.statusCode}`));
      });
      req.on("error", (error: NodeJS.ErrnoException) => resolve(error.code ?? error.message));
      req.end(JSON.stringify({ model: "model", messages: [{ role: "user", content: prompt }] }));
    });
    assert.deepEqual((await entered)[0], { prompt, state: "waiting" });
    assert.equal(child.kill("SIGKILL"), true);
    assert.equal((await exit)[0], null);
    assert.equal(await result, "ECONNRESET");
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exit;
    rmSync(root, { recursive: true, force: true });
  }
});
