import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, renameSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { performance } from "node:perf_hooks";
import { sha256 } from "./kv-prefix.mjs";

const release = "b7550";
const assets = {
  "darwin-arm64": ["macos-arm64", "92d66bee864840ab7cb01fb6cf40dd22411cc51e973ea72b42174d59910bf81b"],
  "linux-x64": ["ubuntu-x64", "04639404544d44f5d5da4e5632ab1208117f648550961b9b234b7be2dae8cc40"],
};
const modelRevision = "499bc8821c6b12b4e53c5bffcb21ec206f212d81";
export const modelSha256 = "270cba1bd5109f42d03350f60406024560464db173c0e387d91f0426d3bd256d";
export const seed = 42;
const completionDeadlineMs = 110_000;
const watchdogMs = 170_000;

function pins(cache) {
  const platform = `${process.platform}-${process.arch}`;
  assert.ok(Object.hasOwn(assets, platform), `Unsupported llama-server platform ${platform}`);
  const [target, engineSha256] = assets[platform];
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

export function setupEngine(cache) {
  mkdirSync(cache, { recursive: true });
  const { archive, model, engineSha256, engineUrl, modelUrl } = pins(cache);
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

export async function startEngine({ cache, work, context = 24_576 }) {
  const started = performance.now();
  const { archive, model, engineSha256 } = pins(cache);
  verify(archive, engineSha256);
  verify(model, modelSha256);
  const unpack = mkdtempSync(join(work, "engine-"));
  const extracted = spawnSync("tar", ["-xzf", archive, "-C", unpack], { encoding: "utf8", timeout: 10_000 });
  assert.equal(extracted.status, 0, extracted.error?.message ?? extracted.stderr);
  const executable = join(unpack, `llama-${release}`, "llama-server");
  const executableSha256 = sha256(readFileSync(executable));
  const port = await loopbackPort();
  const log = join(work, "llama-server.log");
  const fd = openSync(log, "w", 0o600);
  const threads = 4;
  const args = ["--model", model, "--host", "127.0.0.1", "--port", String(port), "--ctx-size", String(context),
    "--parallel", "1", "--seed", String(seed), "--threads", String(threads), "--threads-batch", String(threads), "--poll", "0", "--poll-batch", "0",
    "--device", "none", "--n-gpu-layers", "0", "--no-op-offload", "--fit", "off", "--no-context-shift",
    "--override-kv", `llama.context_length=int:${context}`, "--flash-attn", "on", "--cache-ram", "0", "--ctx-checkpoints", "0",
    "--slot-save-path", unpack, "--no-webui"];
  const child = spawn(executable, args, { cwd: dirname(executable), stdio: ["ignore", fd, fd],
    env: { PATH: process.env.PATH, TMPDIR: work, GGML_METAL_DEVICE_INDEX: "-1" } });
  closeSync(fd);
  let spawnError;
  child.on("error", error => { spawnError = error; });
  const closed = new Promise(resolve => child.once("close", resolve));
  const watchdog = setTimeout(() => child.kill("SIGKILL"), watchdogMs);
  async function close() {
    clearTimeout(watchdog);
    child.kill("SIGTERM");
    const kill = setTimeout(() => child.kill("SIGKILL"), 2_000);
    try { await closed; } finally {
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
    return { close, identity: { release, engineSha256, executableSha256, modelSha256, modelRevision,
      context, seed, slot: 0, threads, outputTokens: 1, completionDeadlineMs, watchdogMs,
      engine: "llama-server-cpu", setupMs: performance.now() - started },
    async reset() {
      const erased = await request("/slots/0?action=erase", {});
      assert.equal(erased.id_slot, 0, "wrong slot erased");
    },
    async observe(prompt, expectedTokens) {
      const { tokens } = await request("/tokenize", { content: prompt, add_special: true, parse_special: false });
      assert.ok(tokens.length > 0 && tokens.length + 1 < context, "tokenized input exceeds context or is empty");
      if (expectedTokens) assert.ok(tokens.length >= expectedTokens.minCold && tokens.length <= expectedTokens.maxCold,
        `initial: expected approximately 20K input tokens, got ${tokens.length}`);
      const completion = await request("/completion", { prompt: tokens, seed, id_slot: 0,
        cache_prompt: true, n_predict: 1, temperature: 0, stream: false }, completionDeadlineMs);
      return { request: sha256(prompt), slot: completion.id_slot, truncated: completion.truncated,
        total: tokens.length, evaluated: completion.tokens_evaluated, generated: completion.tokens_predicted,
        seed: completion.generation_settings?.seed, cache_n: completion.timings?.cache_n,
        prompt_n: completion.timings?.prompt_n, prefillMs: completion.timings?.prompt_ms };
    } };
  } catch (error) {
    await close().catch(cleanupError => console.error(`Engine cleanup failed: ${cleanupError.message}`));
    throw error;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === new URL(import.meta.url).pathname) {
  const [mode, cache] = process.argv.slice(2);
  assert.ok(mode === "--setup" && cache, "Usage: node kv-engine.mjs --setup <private-cache>");
  console.log(JSON.stringify(setupEngine(resolve(cache)), null, 2));
}
