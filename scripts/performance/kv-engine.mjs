import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { createServer } from "node:net";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { sha256 } from "./kv-prefix.mjs";

const release = "b7550";
const assets = {
  "darwin-arm64": ["macos-arm64", "92d66bee864840ab7cb01fb6cf40dd22411cc51e973ea72b42174d59910bf81b", "676c67a1a814641ac21eacbb0d0d972aa9da7fca5a621ed975f11956ca95fbdc"],
  "linux-x64": ["ubuntu-x64", "04639404544d44f5d5da4e5632ab1208117f648550961b9b234b7be2dae8cc40", "7adcd29cc7756b77e2ed16fc1893a510a819816517d31a5963165d1e74cf0727"],
};
const modelRevision = "499bc8821c6b12b4e53c5bffcb21ec206f212d81";
export const modelSha256 = "270cba1bd5109f42d03350f60406024560464db173c0e387d91f0426d3bd256d";
const installedModel = fileURLToPath(new URL("./installed-kv-v1.gguf", import.meta.url));
export const seed = 42;
const completionDeadlineMs = 110_000;
const watchdogMs = 170_000;
const defaultContext = 24_576;
const threads = 4;

export function pinnedEngineIdentity(platform = process.platform, arch = process.arch, context = defaultContext) {
  const key = `${platform}-${arch}`;
  assert.ok(Object.hasOwn(assets, key), `Unsupported llama-server platform ${key}`);
  const [, engineSha256, executableSha256] = assets[key];
  return { engine: "llama-server-cpu", release, engineSha256, executableSha256, modelSha256, modelRevision,
    context, seed, slot: 0, threads, outputTokens: 1, completionDeadlineMs, watchdogMs };
}

function pins(cache) {
  const { engineSha256 } = pinnedEngineIdentity();
  const [target] = assets[`${process.platform}-${process.arch}`];
  const archive = `llama-${release}-bin-${target}.tar.gz`;
  return { archive: join(cache, archive), model: join(cache, "stories260K.gguf"), engineSha256,
    engineUrl: `https://github.com/ggml-org/llama.cpp/releases/download/${release}/${archive}`,
    modelUrl: `https://huggingface.co/ggml-org/models/resolve/${modelRevision}/tinyllamas/stories260K.gguf` };
}

function verify(path, expected) {
  assert.ok(existsSync(path), `Missing pinned asset ${path}. Run kv-engine.mjs --setup <cache>`);
  assert.equal(sha256(readFileSync(path)), expected, `SHA-256 mismatch for ${path}`);
}

function acquire(path, expected, url) {
  const started = performance.now();
  const restored = existsSync(path);
  if (restored) verify(path, expected);
  else {
    const staging = mkdtempSync(join(dirname(path), ".download-"));
    try {
      const file = join(staging, "asset");
      const result = spawnSync("curl", ["-fLsS", "--max-time", "45", "--output", file, url], { encoding: "utf8", timeout: 50_000 });
      assert.equal(result.status, 0, result.error?.message ?? result.stderr);
      verify(file, expected);
      renameSync(file, path);
    } finally { rmSync(staging, { recursive: true, force: true }); }
  }
  return { restored, ms: performance.now() - started, sha256: expected };
}

export function setupEngine(cache, { installed = false } = {}) {
  mkdirSync(cache, { recursive: true });
  const { archive, model, engineSha256, engineUrl, modelUrl } = pins(cache);
  if (installed) {
    const { modelRevision, modelSha256 } = pinnedInstalledEngineIdentity();
    verify(installedModel, modelSha256);
    return { version: 1, release, engine: acquire(archive, engineSha256, engineUrl),
      model: { revision: modelRevision, sha256: modelSha256 } };
  }
  return { version: 1, release, engine: acquire(archive, engineSha256, engineUrl), model: acquire(model, modelSha256, modelUrl) };
}

async function loopbackPort() {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  return port;
}

export function pinnedInstalledEngineIdentity(platform = process.platform, arch = process.arch, context = 176_128) {
  return { ...pinnedEngineIdentity(platform, arch, context), modelRevision: "installed-kv-v1",
    modelSha256: "57464119196754cd47d245060591f5fb22279fd3a1ef26f73c2c508f22b194d4",
    tokenizerSourceSha256: modelSha256, flashAttention: false, batch: 2048, microbatch: 512 };
}

export function installedPrefillArgs({ batch, microbatch }) {
  return ["--flash-attn", "off", "--batch-size", String(batch), "--ubatch-size", String(microbatch)];
}

// Only accept numeric progress from the current request's log suffix. This is
// diagnostic evidence, never a substitute for the completion counters.
export function prefillProgress(log, total) {
  const matches = log.matchAll(/^slot update_slots: id\s+0 \| task \d+ \| prompt processing progress, n_tokens = (\d+), batch.n_tokens = (\d+), progress = [\d.]+$/gm);
  let last;
  for (const [, count, batch] of matches) {
    const tokens = Number(count), batchTokens = Number(batch);
    if (tokens > 0 && tokens <= total && batchTokens > 0 && batchTokens <= 2048) last = { tokens, batchTokens };
  }
  return last;
}

export async function startEngine({ cache, work, context = defaultContext, deadlines, threadsBatch = threads, installed = false }) {
  const started = performance.now();
  const identity = (installed ? pinnedInstalledEngineIdentity : pinnedEngineIdentity)(process.platform, process.arch, context);
  assert.ok(Number.isSafeInteger(threadsBatch) && threadsBatch >= 1 && threadsBatch <= 8, "invalid CPU batch thread count");
  const { archive, model: standardModel, engineSha256 } = pins(cache);
  const model = installed ? installedModel : standardModel;
  verify(archive, engineSha256);
  verify(model, identity.modelSha256);
  const unpack = mkdtempSync(join(work, "engine-"));
  const extracted = spawnSync("tar", ["-xzf", archive, "-C", unpack], { encoding: "utf8", timeout: 10_000 });
  assert.equal(extracted.status, 0, extracted.error?.message ?? extracted.stderr);
  const executable = join(unpack, `llama-${release}`, "llama-server");
  verify(executable, identity.executableSha256);
  const port = await loopbackPort();
  const log = join(work, "llama-server.log");
  const fd = openSync(log, "w", 0o600);
  // b7550's non-flash CPU kernel is faster for long cold prefills of this
  // small model. Keep the installed profile's separately measured batch size.
  const batch = installed ? identity.batch : 2048;
  const microbatch = installed ? identity.microbatch : 1024;
  const args = ["--model", model, "--host", "127.0.0.1", "--port", String(port), "--ctx-size", String(context),
    "--parallel", "1", "--seed", String(seed), "--threads", String(threads), "--threads-batch", String(threadsBatch), "--poll", "0", "--poll-batch", "0",
    "--device", "none", "--n-gpu-layers", "0", "--no-op-offload", "--fit", "off", "--no-context-shift",
    ...(installed ? installedPrefillArgs(identity)
      : ["--override-kv", `llama.context_length=int:${context}`, "--flash-attn", "off", "--batch-size", String(batch),
        "--ubatch-size", String(microbatch)]), "--cache-ram", "0", "--ctx-checkpoints", "0",
    "--slot-save-path", unpack, "--no-webui"];
  const child = spawn(executable, args, { cwd: dirname(executable), stdio: ["ignore", fd, fd],
    env: { PATH: process.env.PATH, TMPDIR: work, GGML_METAL_DEVICE_INDEX: "-1" } });
  closeSync(fd);
  let spawnError;
  child.on("error", error => { spawnError = error; });
  const closed = new Promise(resolve => child.once("close", resolve));
  const limits = deadlines ?? { headerMs: completionDeadlineMs, bodyMs: completionDeadlineMs, processMs: watchdogMs };
  let watchdogFired = false;
  const watchdog = setTimeout(() => { watchdogFired = true; child.kill("SIGKILL"); }, limits.processMs);
  async function close() {
    clearTimeout(watchdog);
    child.kill("SIGTERM");
    const kill = setTimeout(() => child.kill("SIGKILL"), 2_000);
    try {
      await closed;
      assert.ok(!watchdogFired, "llama-server process watchdog fired");
    } finally {
      clearTimeout(kill);
      rmSync(unpack, { recursive: true, force: true });
    }
  }
  async function request(path, body, ms = 5_000) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}${path}`, { redirect: "error", signal: AbortSignal.timeout(ms),
        ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } }) });
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error(`HTTP ${response.status}`);
      }
      return await response.json();
    } catch (error) {
      throw new Error(`llama-server ${path}: ${error.message}`, { cause: error });
    }
  }
  try {
    const deadline = performance.now() + 15_000;
    for (;;) {
      if (spawnError) throw spawnError;
      if (child.exitCode !== null || child.signalCode !== null) throw new Error(`llama-server exited before readiness (see ${log})`);
      try { await request("/health", undefined, 500); break; }
      catch (error) {
        if (performance.now() >= deadline) throw new Error(`llama-server startup deadline (see ${log})`, { cause: error });
        await delay(50);
      }
    }
    const slots = await request("/slots");
    assert.equal(slots.length, 1, "expected one engine slot");
    assert.equal(slots[0].id, 0, "unexpected engine slot identifier");
    assert.equal(slots[0].n_ctx, context, "context override failed");
    const startup = readFileSync(log, "utf8");
    assert.match(startup, /offloaded 0\/\d+ layers to GPU/);
    assert.match(startup, /CPU KV buffer size/);
    assert.match(startup, /flash_attn\s+= disabled/);
    assert.match(startup, new RegExp(`n_batch\\s+= ${batch}\\b`));
    assert.match(startup, new RegExp(`n_ubatch\\s+= ${microbatch}\\b`));
    if (installed) {
      assert.match(startup, /n_layer\s+= 1\b/);
      assert.match(startup, /n_head\s+= 1\b/);
      assert.match(startup, new RegExp(`${context} cells,\\s+1 layers`));
    }
    const tokenize = async prompt => {
      const { tokens } = await request("/tokenize", { content: prompt, add_special: true, parse_special: false });
      assert.ok(Array.isArray(tokens) && tokens.length > 0, "empty tokenizer response");
      return tokens;
    };
    return { close, tokenize, identity: { ...identity, flashAttention: false, batch, microbatch, setupMs: performance.now() - started,
      ...(deadlines && { pid: child.pid, deadlines, threadsBatch }) },
    async reset() {
      const erased = await request("/slots/0?action=erase", {});
      assert.equal(erased.id_slot, 0, "wrong slot erased");
    },
    async observe(prompt, expectedTokens, onTokenized, onProgress) {
      const tokens = await tokenize(prompt);
      onTokenized?.(tokens.length);
      assert.ok(tokens.length > 0 && tokens.length + 1 < context, "tokenized input exceeds context or is empty");
      if (expectedTokens) assert.ok(tokens.length >= expectedTokens.minCold && tokens.length <= expectedTokens.maxCold,
        `initial: expected ${expectedTokens.minCold}–${expectedTokens.maxCold} input tokens, got ${tokens.length}`);
      const input = { prompt: tokens, seed, id_slot: 0, cache_prompt: true, n_predict: 1, temperature: 0 };
      const start = performance.now();
      const offset = onProgress ? statSync(log).size : 0;
      let last = 0;
      const sample = () => {
        const progress = prefillProgress(readFileSync(log, "utf8").slice(offset), tokens.length);
        if (progress && progress.tokens > last) {
          last = progress.tokens;
          onProgress({ ...progress, elapsedMs: performance.now() - start });
        }
      };
      const timer = onProgress && setInterval(sample, 1_000);
      let completion, timing;
      try {
        ({ completion, timing } = deadlines ? await measuredCompletion(port, input, deadlines)
          : { completion: await request("/completion", { ...input, stream: false }, completionDeadlineMs) });
      } finally {
        clearInterval(timer);
        if (onProgress) sample();
      }
      return { request: sha256(prompt), slot: completion.id_slot, truncated: completion.truncated,
        total: tokens.length, evaluated: completion.tokens_evaluated, generated: completion.tokens_predicted,
        seed: completion.generation_settings?.seed, cache_n: completion.timings?.cache_n,
        prompt_n: completion.timings?.prompt_n, prefillMs: completion.timings?.prompt_ms, ...timing };
    } };
  } catch (error) {
    await close().catch(cleanupError => console.error(`Engine cleanup failed: ${cleanupError.message}`));
    throw error;
  }
}

// Node's fetch dispatcher has its own header deadline. Use a dedicated loopback
// client with independent absolute deadlines, including while reading SSE.
function measuredCompletion(port, input, { headerMs, bodyMs }) {
  const started = performance.now();
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify({ ...input, stream: true, return_tokens: true });
    const req = httpRequest({ host: "127.0.0.1", port, path: "/completion", method: "POST", agent: false,
      headers: { "content-type": "application/json", "content-length": Buffer.byteLength(payload) } });
    let bodyTimer;
    const headersTimer = setTimeout(() => req.destroy(new Error(`llama-server completion header deadline (${headerMs} ms)`)), headerMs);
    const fail = error => { clearTimeout(headersTimer); clearTimeout(bodyTimer); reject(error); };
    req.on("error", fail);
    req.on("response", res => {
      clearTimeout(headersTimer);
      const streamOpenMs = performance.now() - started;
      bodyTimer = setTimeout(() => res.destroy(new Error(`llama-server completion body deadline (${bodyMs} ms)`)), bodyMs);
      res.on("error", fail);
      if (res.statusCode !== 200) {
        res.destroy(new Error(`llama-server completion HTTP ${res.statusCode}`));
        return;
      }
      let buffer = "", completion, firstTokenMs;
      res.setEncoding("utf8");
      res.on("data", data => {
        buffer += data;
        try {
          let end;
          while ((end = buffer.indexOf("\n")) !== -1) {
            const line = buffer.slice(0, end).trimEnd();
            buffer = buffer.slice(end + 1);
            if (!line.startsWith("data: ") || line === "data: [DONE]") continue;
            const chunk = JSON.parse(line.slice(6));
            if ((chunk.tokens?.length || chunk.content?.length) && firstTokenMs === undefined) firstTokenMs = performance.now() - started;
            if (chunk.stop === true) completion = chunk;
          }
          assert.ok(buffer.length <= 1_048_576, "oversized llama-server SSE frame");
        } catch (error) { res.destroy(error); }
      });
      res.on("end", () => {
        clearTimeout(bodyTimer);
        if (!completion || firstTokenMs === undefined) return reject(new Error("llama-server stream lacked a token or final timings"));
        resolve({ completion, timing: { streamOpenMs, firstTokenMs, completionMs: performance.now() - started } });
      });
    });
    req.end(payload);
  });
}

if (process.argv[1] && resolve(process.argv[1]) === new URL(import.meta.url).pathname) {
  const [mode, cache] = process.argv.slice(2);
  assert.ok(["--setup", "--setup-installed"].includes(mode) && cache,
    "Usage: node kv-engine.mjs --setup|--setup-installed <private-cache>");
  console.log(JSON.stringify(setupEngine(resolve(cache), { installed: mode === "--setup-installed" }), null, 2));
}
