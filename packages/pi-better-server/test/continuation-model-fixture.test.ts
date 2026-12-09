import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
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
    for (const state of ["expired", "released"]) {
      const key = createHash("sha256").update(state).digest("hex");
      writeFileSync(join(root, `control-${key}.json`), JSON.stringify({ holdForForegroundExit: true }));
      const accepted = new Promise<string>(resolve => { entered = resolve; });
      const result = new Promise<number | undefined>((resolve, reject) => {
        const req = request(model.baseUrl, { method: "POST" }, res => {
          res.resume();
          res.on("end", () => resolve(res.statusCode));
          res.on("error", reject);
        });
        req.on("error", reject);
        req.end(JSON.stringify({ model: "model", messages: [{ role: "user", content: state }] }));
      });
      assert.equal(await accepted, state);
      const openedAt = model.gate(key)?.openedAt;
      assert.equal(model.gate(key)?.state, "waiting");
      t.mock.timers.tick(59_999);
      assert.equal(model.gate(key)?.state, "waiting");
      if (state === "expired") t.mock.timers.tick(1);
      else writeFileSync(join(root, `release-${key}`), "");
      assert.equal(await result, state === "expired" ? 400 : 200);
      assert.deepEqual(model.gate(key), { openedAt, state, settledAt: Date.now() });
    }
    assert.equal(requests, 2);
  } finally {
    await model.close();
    rmSync(root, { recursive: true, force: true });
  }
});
