import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs, { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { waitFor } from "../../packages/pi-better-server/test/helpers.ts";
import offline from "../../packages/pi-better-server/test/support/subagent-offline-model.ts";
import { openKvSession, providers } from "./kv-session.mjs";
import { startBackground } from "./kv-background.mjs";
import { assertPrefix, requestParts } from "./kv-prefix.mjs";

const workerModel = fileURLToPath(new URL("../../packages/pi-better-server/test/support/subagent-offline-model.ts", import.meta.url));
const bin = fileURLToPath(new URL("../../node_modules/.bin/", import.meta.url));

test("worker sees a release written immediately before its watcher is installed", async t => {
  const root = mkdtempSync(join(tmpdir(), "kv-release-"));
  const gate = join(root, "release");
  const env = { LAUNCH_WORKSPACE: root, LAUNCH_ENTERED: join(root, "entered"), LAUNCH_RELEASE: gate };
  const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  const watch = fs.watch;
  let watcher;
  const watchCall = t.mock.method(fs, "watch", (...args) => {
    writeFileSync(gate, "");
    watcher = watch(...args);
    return watcher;
  });
  syncBuiltinESMExports();
  try {
    let provider;
    offline({ registerProvider: (_name, config) => { provider = config; } });
    const context = { messages: [{ role: "user", content: "Wait for the release barrier.", timestamp: 0 }] };
    let result;
    void provider.streamSimple(provider.models[0], context).result().then(message => { result = message; });
    assert.equal(watchCall.mock.callCount(), 1, "release must race with watcher registration");
    const message = await waitFor("worker to observe the release at watcher registration", () => result, 500);
    assert.equal(message.content[0].name, "report_assignment_result");
  } finally {
    watcher?.close();
    watchCall.mock.restore();
    syncBuiltinESMExports();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  }
});

function workerConfig(env) {
  return ({ root, agentDir, cwd }) => {
    execFileSync("git", ["init", "--quiet", "--template="], { cwd });
    Object.assign(env, { LAUNCH_WORKSPACE: root, LAUNCH_ENTERED: join(root, "worker-entered"), LAUNCH_RELEASE: join(root, "worker-release"),
      PI_KV_WORKER_DEFAULT: join(root, "worker-default"), PATH: [bin, dirname(process.execPath), process.env.PATH].join(delimiter) });
    const defaultExtension = join(agentDir, "worker-default.mjs");
    writeFileSync(defaultExtension, "import { writeFileSync } from 'node:fs'; export default () => writeFileSync(process.env.PI_KV_WORKER_DEFAULT, String(process.pid));\n");
    writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ piBetterHarness: {
      runtime: { executionMode: "direct" }, subagents: { defaultTools: "read", defaultExtensions: [defaultExtension], providerExtensions: { openai: workerModel } },
    } }));
    writeFileSync(join(agentDir, "auth.json"), JSON.stringify({ openai: { type: "api_key", key: "offline-fixture" } }), { mode: 0o600 });
  };
}

async function startSubagent(fixture, name, callback, env) {
  const result = await fixture.call("subagent_spawn", { name, prompt: "Wait for the test barrier and report its verification.",
    callback, model: "openai/gpt-4.1", tools: "read", skills: [] });
  const id = result.details?.runId;
  assert.ok(result.details?.launched && id, `Subagent spawn failed: ${result.content[0]?.text}`);
  assert.equal(result.details.executionMode, "direct");
  fixture.beforeClose.push(() => writeFileSync(env.LAUNCH_RELEASE, ""));
  await waitFor("real worker bootstrapped with its default extension", () => {
    if (!existsSync(env.LAUNCH_ENTERED) || !existsSync(env.PI_KV_WORKER_DEFAULT)) return false;
    const proof = readFileSync(env.LAUNCH_ENTERED, "utf8");
    if (!proof) return false; // File creation can become visible before the worker writes its proof.
    const worker = JSON.parse(proof);
    return worker.model === "gpt-4.1" && String(worker.pid) === readFileSync(env.PI_KV_WORKER_DEFAULT, "utf8");
  }, 12_000);
  return { id, async complete() {
    writeFileSync(env.LAUNCH_RELEASE, "");
    await waitFor("real worker result", async () => {
      const answer = await fixture.call("subagent_result", { id });
      return answer.content.some(item => item.text?.includes("real-worker-bootstrap-complete"));
    }, 12_000);
  } };
}

for (const api of providers) for (const kind of ["Background", "Subagent"]) {
  for (const mode of ["normal", "quiet", "drop", "duplicate"]) test(`${api}: ${kind} completion ${mode}`, { timeout: 35_000 }, async t => {
    const env = {};
    const configureWorker = workerConfig(env);
    const previous = {};
    const fixture = await openKvSession(t, api, { configure: kind === "Subagent" ? options => {
      configureWorker(options);
      for (const key of Object.keys(env)) previous[key] = process.env[key];
      Object.assign(process.env, env);
    } : undefined });
    t.after(() => {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
    });
    const { session, capture, requests } = fixture;
    const [before] = await capture("owner baseline", () => session.prompt("Review this completion when received."));
    const name = "kv-controlled-completion";
    const callback = mode !== "quiet";
    const task = kind === "Background" ? await startBackground(fixture, name, callback) : await startSubagent(fixture, name, callback, env);
    const send = session.sendCustomMessage.bind(session);
    let handoffs = 0;
    let delivered = false;
    session.sendCustomMessage = async (message, options) => {
      if (message.customType !== "background-completion-batch" || !String(message.content).includes(task.id)) return send(message, options);
      handoffs++;
      if (mode !== "drop") await send(message, options);
      if (mode === "duplicate") await send(message, options);
      delivered = true;
    };
    const transcriptStart = session.messages.length;
    await task.complete();
    if (callback) await waitFor("controlled callback handoff to the owner", () => delivered, 7_000);
    await session.waitForIdle();
    const wakes = requests.slice(1);
    const transcript = session.messages.slice(transcriptStart);
    const assertWake = () => {
      assert.equal(wakes.length, 1, `expected one effective completion wake, observed ${wakes.length}`);
      assert.equal(handoffs, 1, "completion must be handed to the owner once");
      assert.equal(transcript.filter(message => message.role === "user").length, 0, "completion required no new user prompt");
      const items = requestParts(wakes[0]).history.slice(requestParts(before).history.length);
      const expectedStatus = kind === "Background" ? "status=succeeded" : "status=completed";
      assert.ok(items.some(item => JSON.stringify(item).includes(task.id) && JSON.stringify(item).includes(expectedStatus)),
        "owner request did not contain this task's successful completion");
      assertPrefix(before, wakes[0], "completion wake");
    };
    if (mode === "drop" || mode === "duplicate") {
      assert.throws(assertWake, new RegExp(`expected one effective completion wake, observed ${mode === "drop" ? 0 : 2}`));
    } else if (mode === "quiet") {
      assert.equal(handoffs, 0);
      assert.equal(wakes.length, 0);
      const [ordinary] = await capture("ordinary turn after quiet completion", () => session.prompt("Continue after the check."));
      assertPrefix(before, ordinary, "quiet completion follow-up");
    } else assertWake();
    await task.verifyResult?.();
  });
}
