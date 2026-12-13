import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { closeSync, copyFileSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, renameSync, watch, writeFileSync, writeSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

const fixture = fileURLToPath(import.meta.url);
const json = path => JSON.parse(readFileSync(path, "utf8"));
const load = path => import(pathToFileURL(path).href);
const harnessAt = agent => join(agent, "npm", "node_modules", "pi-better-harness");
const stateAt = agent => join(agent, "runtime-generations-windows-v1");
const version = async root => (await import(pathToFileURL(join(root, "package.json")).href, { with: { type: "json" } })).default.version;
const harnessName = "pi-better-harness";
const runtimePacks = ["pi-better-server", "pi-better-background-tasks", "pi-better-subagents"];
const packsFor = (files, name) => files.filter(pack => basename(pack).startsWith(`${name}-`) && pack.endsWith(".tgz"));
const externalPins = manifest => Object.keys(manifest.dependencies ?? {}).filter(name =>
  name.startsWith("pi-better-") && !manifest.bundledDependencies?.includes(name));

export function waitForCandidatePacks(directory) {
  return new Promise((resolve, reject) => {
    const watcher = watch(dirname(directory), check);
    watcher.on("error", error => {
      watcher.close();
      reject(error);
    });
    // Subscribe first so publishing just before or during this check is safe.
    check();
    function check() {
      if (existsSync(`${directory}.failed`)) {
        watcher.close();
        reject(new Error("Windows Embedded candidate pack build failed"));
      } else if (existsSync(directory)) {
        watcher.close();
        resolve();
      }
    }
  });
}

export async function generationOwnerMessage(owner, ownerExit, agent, action) {
  const deadline = AbortSignal.timeout(60000);
  try {
    const response = once(owner, "message", { signal: deadline });
    if (action) owner.send(action);
    const [data] = await Promise.race([response, ownerExit.then(([code, signal]) => {
      throw new Error(`Foreground Pi exited before ${action ?? "generation selection"} (${code ?? signal})`);
    })]);
    assert.ok(!data.error, data.error);
    return data;
  } catch (error) {
    let lastCheckpoint = null;
    try { lastCheckpoint = json(join(agent, "owner-checkpoint.json")); } catch { /* Owner may have stalled before entering the probe. */ }
    writeSync(2, JSON.stringify({ check: "windows-generation-ipc", pending: action ?? "selection", pid: owner.pid,
      deadlineExpired: deadline.aborted, exitCode: owner.exitCode, signal: owner.signalCode, lastCheckpoint }) + "\n");
    throw error;
  }
}

function retainedEntryLoader(transform) {
  // A native import from this .mjs probe would leave Pi's extension loader.
  // Give this probe's loader the peers from the same SDK that owns the CLI.
  const sdk = import.meta.resolve("@earendil-works/pi-coding-agent");
  const require = createRequire(sdk);
  const { createJiti } = require("jiti");
  const host = createJiti(sdk);
  const alias = { "@earendil-works/pi-coding-agent": fileURLToPath(sdk) };
  for (const peer of ["pi-ai", "pi-agent-core", "pi-tui"]) {
    const specifier = `@earendil-works/${peer}`;
    alias[specifier] = fileURLToPath(host.esmResolve(peer === "pi-ai" ? `${specifier}/compat` : specifier));
  }
  for (const peer of ["typebox", "typebox/compile", "typebox/value"]) alias[peer] = require.resolve(peer);
  if (!transform) return createJiti(sdk, { moduleCache: false, alias });
  const babel = require(resolve(dirname(require.resolve("jiti")), "../dist/babel.cjs"));
  return createJiti(sdk, { moduleCache: false, alias, fsCache: false, transform(options) {
    return babel({ ...options, source: transform(options) });
  } });
}

// The configured offline provider runs inside the real Direct Pi worker, after
// both launch wrappers. Read fd 4 here so dropping the flag and fd also fails.
async function workerProvider(pi) {
  const { createAssistantMessageEventStream } = await import("@earendil-works/pi-ai");
  const { getPackageDir, VERSION } = await import("@earendil-works/pi-coding-agent");
  pi.registerProvider("openai", {
    baseUrl: "https://example.invalid", apiKey: "offline-fixture", api: "openai-completions",
    models: [{ id: "gpt-4.1", name: "Generation fixture", input: ["text"], reasoning: false,
      contextWindow: 16000, maxTokens: 1000, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
    streamSimple(model) {
      const extension = realpathSync(process.argv.find(arg => basename(arg) === "child-ownership.ts"));
      const componentModules = dirname(dirname(extension));
      const enclosingPackage = dirname(componentModules);
      const root = basename(enclosingPackage) === "pi-better-harness" ? enclosingPackage : join(componentModules, "pi-better-harness");
      const lease = fstatSync(4, { bigint: true });
      if (process.platform === "win32") {
        const expected = lstatSync(join(root, "../..", "lease-v1"), { bigint: true });
        assert.ok(lease.isFile() && lease.ino === expected.ino && lease.dev === expected.dev, "The public Direct worker lacks its generation handle");
      } else {
        assert.ok(lease.isFIFO(), "The public Direct worker lacks its generation FIFO");
      }
      const evidence = join(process.cwd(), "direct-worker.json");
      writeFileSync(evidence + ".tmp", JSON.stringify({ pid: process.pid, node: process.execPath, root, extension,
        sdkEntry: realpathSync(process.argv[1]), sdkRoot: realpathSync(getPackageDir()), sdkVersion: VERSION }));
      renameSync(evidence + ".tmp", evidence);
      const stream = createAssistantMessageEventStream();
      const answer = { role: "assistant", content: [{ type: "text", text: "generation-worker-complete" }], api: model.api,
        provider: model.provider, model: model.id, stopReason: "stop", timestamp: Date.now(),
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
      queueMicrotask(() => {
        stream.push({ type: "start", partial: answer });
        stream.push({ type: "done", reason: "stop", message: answer });
        stream.end();
      });
      return stream;
    },
  });
}

// Loaded by the real host Node/Pi CLI. Capture the public definitions as the
// installed entry registers them with Pi, as in the POSIX coexistence fixture.
export default async function probe(pi) {
  if (process.env.PI_SUBAGENT_PREFLIGHT) return workerProvider(pi);
  const agent = process.env.PI_CODING_AGENT_DIR;
  const checkpoint = phase => writeFileSync(join(agent, "owner-checkpoint.json"), JSON.stringify({ phase, pid: process.pid, at: Date.now() }));
  checkpoint("probe-entered");
  const tools = new Map();
  const api = new Proxy(pi, { get(target, name) {
    if (name === "registerTool") return tool => { tools.set(tool.name, tool); target.registerTool(tool); };
    return Reflect.get(target, name);
  } });
  const entry = realpathSync(join(harnessAt(agent), "extensions/runtime-generation/index.ts"));
  const diagnostic = process.env.PI_FIXTURE_WINDOWS_STARTUP_TIMING === "1" ? await import("./windows-startup-timing.mjs") : undefined;
  const timing = diagnostic?.startStartupTiming();
  checkpoint("retained-entry-import");
  timing?.begin("retained-entry-import");
  const activate = await retainedEntryLoader(diagnostic?.startupTimingTransform).import(entry, { default: true });
  timing?.end("retained-entry-import");
  checkpoint("retained-entry-activate");
  timing?.begin("retained-entry-activate");
  await activate(api);
  timing?.end("retained-entry-activate");
  checkpoint("retained-entry-activated");
  pi.on("session_start", async (_event, ctx) => {
    checkpoint("session-start");
    let paths;
    pi.events.emit("pi-better-harness:runtime-generation-path-v1", { reply(value) { paths = value; } });
    assert.ok(paths, "The retained Direct entry did not activate");
    const call = (name, params) => tools.get(name).execute(randomUUID(), params, undefined, undefined, ctx);
    let directRunId;
    process.on("message", async action => {
      try {
        if (action === "inspect") {
          process.send({ version: await version(paths.root) });
        } else if (action === "stale") {
          checkpoint("stale-control-entered");
          const stale = join(stateAt(agent), `live-${process.pid}-staleA`);
          mkdirSync(stale);
          const { createWindowsGenerationLease } = await load(join(paths.root, "extensions/runtime-generation/windows-lease.ts"));
          closeSync(createWindowsGenerationLease(stale));
          const unrelated = spawn(process.execPath, ["-e", waitForFile, join(ctx.cwd, "release-unrelated")], {
            detached: true, stdio: "ignore", windowsHide: true,
          });
          await once(unrelated, "spawn");
          unrelated.unref();
          checkpoint("stale-child-spawned");
          process.send({ stale: basename(stale), unrelated: unrelated.pid });
        } else if (action === "direct-start") {
          const result = await call("subagent_spawn", { model: "openai/gpt-4.1", thinking: "off", tools: "read", skills: [],
            isolation: false, callback: false, prompt: "Return the generation fixture answer." });
          assert.equal(result.details?.executionMode, "direct", JSON.stringify(result));
          directRunId = result.details.runId;
          assert.ok(directRunId, JSON.stringify(result));
          process.send({ directRunId });
        } else if (action === "direct-result") {
          const result = await call("subagent_result", { id: directRunId });
          process.send({ status: result.details?.status, text: result.content[0]?.text });
        } else if (action === "background-supervisor-control") {
          // Separate lifetime control for a runner allowed to outlive Pi.
          const { resolveRetainedDependency, retainWindowsInstalledGeneration } = await load(join(paths.root, "extensions/runtime-generation/generation.ts"));
          const generation = await retainWindowsInstalledGeneration(agent, harnessAt(agent));
          assert.equal(generation.root, paths.root);
          const { createLocalSupervisor } = await load(resolveRetainedDependency(paths.root, "pi-better-background-tasks/src/supervisor/supervisor.ts"));
          const supervisor = createLocalSupervisor({ directory: join(ctx.cwd, "supervisor"), generationLease: generation.leaseFd });
          const result = await supervisor.start({ token: "generation-retention", cwd: ctx.cwd, timeoutSeconds: 150,
            argv: [process.execPath, "-e", waitForFile, join(ctx.cwd, "release-runner"), join(paths.root, "package.json")] });
          assert.equal(result.claimed, true, readFileSync(join(result.taskDir, "events.log"), "utf8"));
          process.send({ taskDir: result.taskDir, runner: result.inspection.claim.pid });
        }
      } catch (error) {
        process.send({ error: error.stack ?? String(error) });
      }
    });
    checkpoint("selection-reply");
    process.send({ root: paths.root, reclaimed: paths.reclaimed, pid: process.pid, node: process.execPath });
  });
}

// Both processes are bounded even when a fixture assertion fails. The runner's
// real command reads the old generation for the first time after Pi exits.
const waitForFile = `const fs = require('node:fs');
const deadline = Date.now() + 145000;
const timer = setInterval(() => {
  if (Date.now() > deadline) process.exit(2);
  if (!fs.existsSync(process.argv[1])) return;
  clearInterval(timer);
  if (process.argv[2]) console.log(JSON.parse(fs.readFileSync(process.argv[2], 'utf8')).version);
}, 50);`;

async function select(agent) {
  const installed = harnessAt(agent);
  const { retainWindowsInstalledGeneration } = await load(join(installed, "extensions/runtime-generation/generation.ts"));
  const selection = await retainWindowsInstalledGeneration(agent, installed);
  console.log(JSON.stringify({ root: selection.root, reclaimed: selection.reclaimed, version: await version(selection.root) }));
}

async function eventually(probe, message, timeout = 20000) {
  const deadline = Date.now() + timeout;
  while (!await probe()) {
    assert.ok(Date.now() < deadline, message);
    await delay(50);
  }
}

const npmOptions = ["--legacy-peer-deps", "--prefer-offline", "--fetch-retries=0", "--fetch-timeout=15000",
  "--no-audit", "--no-fund", "--ignore-scripts", "--update-notifier=false"];

function reportNpmTiming(logs, started, details) {
  let timers;
  // An interrupted npm may have written only its debug log. Keep paths and registry output out of CI.
  try {
    const runs = readdirSync(logs);
    const timing = runs.find(name => name.endsWith("-timing.json"));
    if (timing) {
      timers = Object.fromEntries(Object.entries(json(join(logs, timing)).timers)
        .filter(([key]) => /^(?:idealTree|reify)(?::[a-zA-Z]+)?$/.test(key)));
    } else {
      const debug = runs.find(name => name.endsWith("-debug-0.log"));
      if (debug) timers = Object.fromEntries([...readFileSync(join(logs, debug), "utf8")
        .matchAll(/\btiming (idealTree|reify)(:[a-zA-Z]+)? Completed in (\d+)ms/g)]
        .map(([, phase, subphase, ms]) => [phase + (subphase ?? ""), Number(ms)]));
    }
  } catch { /* The npm failure remains the primary error. */ }
  console.log(JSON.stringify({ check: "Windows generation npm", ...details,
    elapsedMs: Math.round(performance.now() - started), timers }));
}

function reify(npm, agent, env, stage, args) {
  const cwd = join(agent, "npm"), logs = join(agent, "npm-timings", stage);
  const started = performance.now();
  let status = "exited", code;
  try {
    execFileSync(process.execPath, [npm, ...args, "--prefix", cwd, ...npmOptions, "--timing", "--loglevel=error", `--logs-dir=${logs}`], {
      cwd, env, stdio: "inherit", windowsHide: true, timeout: 120000,
    });
  } catch (error) {
    status = "failed";
    code = error.code ?? error.status;
    throw error;
  } finally {
    reportNpmTiming(logs, started, { stage, status, code });
  }
}

function installGenerationA(agent, npm, packs, env) {
  mkdirSync(agent, { recursive: true });
  agent = realpathSync(agent);
  const npmRoot = join(agent, "npm"), localPacks = join(agent, "packs");
  // Pi uses the host SDK. Install the matching local tarballs for the owned runtime dependencies.
  const local = Object.values(validateCandidatePacks(packs)).map(({ file: source }) => ({ source, path: join(localPacks, basename(source)) }));
  mkdirSync(npmRoot, { recursive: true });
  mkdirSync(localPacks);
  for (const pack of local) copyFileSync(pack.source, pack.path);
  writeFileSync(join(npmRoot, "package.json"), '{"private":true}', { flag: "wx" });
  reify(npm, agent, env, "initial-reification", ["install", "--save-exact", ...local.map(pack => pack.path)]);
  return local[0].path;
}

export function publishWindowsEmbeddedSummary({ stageName, hostedCheck, passed, candidateManifest, hosted, activeRpcMs, windowsPreparation, windowsTiming }) {
  console.log(JSON.stringify({ check: "installed-embedded", scenario: stageName, hostedCheck, passed, candidate: candidateManifest }));
  if (!hosted || stageName !== "full") return;
  if (windowsPreparation) {
    const installMs = hostedCheck === "policy" ? windowsPreparation.installBMs : windowsPreparation.installAMs;
    const times = [windowsPreparation.sdkInstallMs, windowsPreparation.registryReadyMs, installMs, windowsPreparation.driverMs];
    if (times.every(ms => Number.isSafeInteger(ms) && ms >= 0 && ms <= 3_600_000)) {
      console.log(`PI_EMBEDDED_PHASE_MS\t${times.join("\t")}`);
    }
  }
  if (!passed) return;
  if (windowsTiming) {
    // Fixed columns shared with the protected collector and Windows launcher.
    const foregrounds = ["embedded-A", "embedded-B", "embedded-subagent-sibling", "embedded-reclaim", "explicit-direct",
      "embedded-restricted", "embedded-untrusted-state", "embedded-degraded", "embedded-degraded-explicit-direct"];
    const times = [windowsTiming.processes?.count, windowsTiming.processes?.ms, windowsTiming.endpoints?.count, windowsTiming.endpoints?.ms,
      ...(hostedCheck === "policy" ? [0, 0] : [windowsTiming.sessionManagerMs, windowsTiming.updateMs]),
      ...foregrounds.flatMap((label, index) => {
        // The protected collector has a fixed format. Pad only the other job's fields.
        if ((hostedCheck === "policy" && index < 4) || (hostedCheck === "lifecycle" && index >= 4)) return [0, 0];
        const timing = windowsTiming.foregrounds?.[label];
        return [timing?.firstReplyMs, timing?.lifetimeMs];
      })];
    if (times.every(ms => Number.isSafeInteger(ms) && ms >= 0 && ms <= 3_600_000)) {
      console.log(`PI_EMBEDDED_DRIVER_MS\t${times.join("\t")}`);
    }
  }
  if (activeRpcMs?.samples !== 12) return;
  const { median, max } = activeRpcMs;
  if (Number.isFinite(median) && Number.isFinite(max) && median >= 0 && max >= median && max < 1e12) {
    console.log(`PI_EMBEDDED_RPC\t12\t${median.toFixed(3)}\t${max.toFixed(3)}\tms`);
  }
}

function readArchiveMember(tar, archive, path) {
  return execFileSync(tar, ["-xOf", archive, `package/${path}`], { windowsHide: true, timeout: 30000 });
}

export function validateCandidatePacks(packs, { standalone = false, historical = false } = {}) {
  const tar = process.platform === "win32" ? join(process.env.SystemRoot, "System32", "tar.exe") : "tar";
  const readPack = (name, expectedVersion) => {
    const files = packsFor(packs, name);
    assert.equal(files.length, 1, `Expected one candidate tarball for ${name}`);
    const [file] = files;
    if (historical || standalone) return { file };
    const manifest = JSON.parse(readArchiveMember(tar, file, "package.json"));
    assert.equal(manifest.name, name, file);
    if (name !== harnessName) assert.equal(manifest.version, expectedVersion, `Harness pin for ${name}`);
    return { file, manifest };
  };
  const harness = standalone ? undefined : readPack(harnessName);
  const pins = harness?.manifest?.dependencies;
  const names = new Set([...runtimePacks, ...(harness?.manifest ? externalPins(harness.manifest) : [])]);
  const entries = [...(harness ? [[harnessName, harness]] : []), ...[...names].map(name => [name, readPack(name, pins?.[name])])];
  assert.equal(new Set(entries.map(([, { file }]) => file)).size, packs.length, "Unexpected candidate tarballs");
  return Object.fromEntries(entries);
}

function overlayArchive(tar, source, destination, stage, updates) {
  for (const [path, bytes] of updates) {
    const target = join(stage, "overlay", path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, bytes);
  }
  // bsdtar applies exclusions before path substitution. Import A directly
  // and insert each replacement at its original npm package path.
  const paths = [...updates.keys()];
  execFileSync(tar, ["-czf", destination, "--options", "gzip:compression-level=1",
    ...paths.flatMap(path => ["--exclude", `package/${path}`]),
    "-s", ",^overlay/,package/,", `@${source}`, "-C", stage, ...paths.map(path => `overlay/${path}`)], {
    windowsHide: true, timeout: 60000, stdio: "inherit",
  });
}

async function runEmbedded(root, npm, packs, options) {
  const preparationStarted = performance.now();
  const { createServer } = await import("node:http");
  const { createHash } = await import("node:crypto");
  const agent = join(root, "agent");
  const project = join(root, "project");
  mkdirSync(project, { recursive: true });
  const sdk = join(process.cwd(), "node_modules", "@earendil-works", "pi-coding-agent");
  const piManifest = json(join(sdk, "package.json"));
  const pi = realpathSync(join(sdk, typeof piManifest.bin === "string" ? piManifest.bin : piManifest.bin.pi));
  const env = { ...process.env, PI_CODING_AGENT_DIR: agent, NODE_DISABLE_COMPILE_CACHE: "1" };
  delete env.PI_SUBAGENT_PREFLIGHT;
  delete env.PI_OFFLINE;
  const name = "pi-better-harness", server = "pi-better-server";
  const windows = process.platform === "win32";
  const helper = join(process.cwd(), "test/support/installed-embedded-stages.mjs");
  const { embeddedInvocation, requireTargetedPasses, verifyCaptureSource, embeddedFailureKind, writeEmbeddedDiagnostic } = await import(pathToFileURL(helper).href);
  const { stage: stageName, hosted, driverMs } = embeddedInvocation(options);
  const { nextPacks, evidence, approval, approvalSha256, hostedCheck } = options;
  const policyOnly = hostedCheck === "policy";
  const { protectedPipe, stageSource, stageSourceSha256, attempt } = options;
  const diagnose = windows && protectedPipe;
  delete env.PI_EMBEDDED_PROTECTED_PIPE;
  delete env.PI_EMBEDDED_CAPTURE_ATTEMPT;
  delete env.PI_EMBEDDED_CAPTURE_SOURCE_SHA256;
  if (protectedPipe) env.PI_EMBEDDED_PROTECTED_PIPE = "1";
  const updateNeeded = stageName !== "worker-readiness";
  const digestFile = path => createHash("sha256").update(readFileSync(path)).digest("hex");
  const witness = paths => Object.fromEntries([...paths].sort().map(path => [basename(path), digestFile(path)]));
  const candidateManifest = { a: witness(packs), b: nextPacks ? witness(nextPacks) : null, pi: piManifest.version, node: process.version,
    fixture: [fileURLToPath(import.meta.url), helper, ...["installed-embedded.acceptance.mjs", "support/subagent-offline-model.ts",
      "support/installed-embedded-reload.ts", "fixtures/agent/extensions/fake.ts"].map(name => join(process.cwd(), "test", name))].map(digestFile) };
  const sourceArgs = [stageSource, stageSourceSha256, attempt];
  if (sourceArgs.some(value => value !== undefined)) assert.ok(protectedPipe && !hosted && stageName !== "full" && sourceArgs.every(Boolean),
    "Bound stage capture requires a protected pipe, original source and attempt");
  if (protectedPipe && !hosted && stageName !== "full") assert.ok(sourceArgs.every(Boolean), "Protected targeted stage requires the matching controller binding");
  if (stageSource) verifyCaptureSource(stageSource, stageSourceSha256, attempt, stageName, candidateManifest);
  if (!hosted && stageName === "full") requireTargetedPasses(candidateManifest, approval, approvalSha256);
  if (!windows) for (const directory of ["home", "tmp"]) mkdirSync(join(root, directory), { mode: 0o700 });
  // Use npm's packer for synthetic Windows updates. The overlay relies on bsdtar's build-specific options.
  const useArchiveOverlay = !nextPacks && process.platform === "darwin";
  const tar = windows ? join(process.env.SystemRoot, "System32", "tar.exe") : useArchiveOverlay ? "/usr/bin/tar" : "tar";
  const nextVersion = "999.0.0-windows-embedded";
  // npm can satisfy a tarball by integrity from a previous local fixture run.
  const updateFixture = randomUUID();
  const artifacts = [];
  const candidate = {}, next = {}, serverIdentities = {}, integrity = {}, goalArchives = {};
  const components = ["pi-better-background-tasks", "pi-better-subagents"];
  const goal = "pi-better-goal";
  const harnessManifest = files => {
    const matches = packsFor(files, name);
    assert.equal(matches.length, 1, `Expected one exact tarball for ${name}`);
    return JSON.parse(readArchiveMember(tar, matches[0], "package.json"));
  };
  const harnessA = harnessManifest(packs);
  const harnessB = nextPacks ? harnessManifest(nextPacks) : harnessA;
  const bundled = (harness, component) => harness.bundledDependencies?.includes(component);
  const external = harness => externalPins(harness).filter(name => name !== server);
  const externalA = external(harnessA);
  const externalB = external(harnessB);
  for (const dependency of externalA) assert.ok(harnessB.dependencies?.[dependency], `B Harness lost its ${dependency} pin`);
  if (harnessA.dependencies?.[goal] !== undefined) assert.ok(harnessB.dependencies?.[goal], "B Harness lost its Goal pin");
  const dependencies = [...new Set([...externalA, ...externalB])];
  const localNames = new Set([name, server, ...components, goal, ...dependencies]);
  function record(file, manifest, permissionSha256) {
    const bytes = readFileSync(file);
    const digest = `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
    integrity[`${manifest.name}@${manifest.version}`] = digest;
    const tarball = `/${manifest.name}/-/${basename(file)}`;
    if (manifest.name === goal) goalArchives[manifest.version] = { tarball, permissionSha256 };
    artifacts.push({ manifest, bytes, digest, path: tarball });
  }
  for (const packageName of [server, ...dependencies, name]) {
    const needsA = !dependencies.includes(packageName) || externalA.includes(packageName);
    const needsB = !dependencies.includes(packageName) || externalB.includes(packageName);
    const stage = join(root, `pack-${packageName}`);
    let original, source, permissionSha256;
    const readA = path => useArchiveOverlay ? readArchiveMember(tar, source, path) : readFileSync(join(stage, path));
    if (needsA) {
      const matches = packsFor(packs, packageName);
      assert.equal(matches.length, 1, `Expected one exact A tarball for ${packageName}`);
      [source] = matches;
      if (!useArchiveOverlay) {
        mkdirSync(stage);
        execFileSync(tar, ["-xf", source, "--strip-components=1", "-C", stage], { windowsHide: true, timeout: 30000 });
      }
      original = useArchiveOverlay && packageName === name ? harnessA : JSON.parse(readA("package.json"));
      assert.equal(original.name, packageName);
      if (dependencies.includes(packageName)) assert.equal(original.version, harnessA.dependencies?.[packageName], `A Harness pin for ${packageName}`);
      if (packageName === name || components.includes(packageName)) {
        assert.equal(original.dependencies?.[server], candidate[server], `A ${packageName} pin for ${server}`);
      }
      if (packageName === goal) permissionSha256 = createHash("sha256").update(readA("src/permission-hold.ts")).digest("hex");
      record(source, original, permissionSha256);
      candidate[packageName] = original.version;
      if (packageName === server && (nextPacks || !updateNeeded)) {
        serverIdentities[original.version] = createHash("sha256").update(readA("src/version.ts")).digest("hex");
      }
    }
    if (!needsB) continue;
    if (nextPacks) {
      const replacements = packsFor(nextPacks, packageName);
      assert.equal(replacements.length, 1, `Expected one exact B tarball for ${packageName}`);
      const replacement = join(root, `next-${packageName}`);
      mkdirSync(replacement);
      execFileSync(tar, ["-xf", replacements[0], "--strip-components=1", "-C", replacement], { windowsHide: true, timeout: 30000 });
      const manifest = json(join(replacement, "package.json"));
      assert.equal(manifest.name, packageName);
      if (packageName === server || packageName === name) assert.notEqual(manifest.version, original.version, `B must identify a distinct ${packageName} release`);
      else {
        assert.equal(manifest.version, harnessB.dependencies?.[packageName], `B Harness pin for ${packageName}`);
        if (manifest.version === original?.version) assert.deepEqual(readFileSync(replacements[0]), artifacts.find(item => item.manifest === original).bytes,
          `Same-version ${packageName} must have identical bytes`);
      }
      next[packageName] = manifest.version;
      if (packageName === server) serverIdentities[manifest.version] = digestFile(join(replacement, "src", "version.ts"));
      if (packageName === name || components.includes(packageName)) assert.equal(manifest.dependencies?.[server], next[server], `B ${packageName} pin for ${server}`);
      if (packageName === goal) permissionSha256 = digestFile(join(replacement, "src", "permission-hold.ts"));
      if (updateNeeded && manifest.version !== original?.version) record(replacements[0], manifest, permissionSha256);
      continue;
    }
    if (!updateNeeded) continue;
    next[packageName] = nextVersion;
    const manifest = { ...original, version: nextVersion, dependencies: { ...original.dependencies }, updateFixture };
    const updates = new Map();
    if (packageName === server) {
      const path = "src/version.ts";
      const bytes = readA(path);
      serverIdentities[original.version] = createHash("sha256").update(bytes).digest("hex");
      const before = bytes.toString("utf8");
      const after = before.replace(JSON.stringify(original.version), JSON.stringify(nextVersion));
      assert.notEqual(after, before, "Server version source did not match the candidate manifest");
      updates.set(path, after);
      serverIdentities[nextVersion] = createHash("sha256").update(after).digest("hex");
    } else if (packageName === name || components.includes(packageName)) {
      manifest.dependencies[server] = nextVersion;
    }
    if (packageName === name) {
      for (const dependency of externalB) manifest.dependencies[dependency] = nextVersion;
      for (const component of components) {
        manifest.dependencies[component] = nextVersion;
        if (!bundled(harnessA, component)) continue;
        const path = `node_modules/${component}/package.json`;
        const inner = JSON.parse(readA(path));
        assert.equal(inner.dependencies[server], candidate[server]);
        inner.version = nextVersion;
        inner.dependencies[server] = nextVersion;
        updates.set(path, JSON.stringify(inner));
      }
    }
    updates.set("package.json", JSON.stringify(manifest));
    const destination = join(root, `${packageName}-${nextVersion}.tgz`);
    if (useArchiveOverlay) {
      overlayArchive(tar, source, destination, stage, updates);
    } else {
      for (const [path, bytes] of updates) writeFileSync(join(stage, path), bytes);
      execFileSync(process.execPath, [npm, "pack", "--quiet", "--ignore-scripts", "--pack-destination", root], {
        cwd: stage, env: { ...env, npm_config_cache: join(root, "pack-cache") }, windowsHide: true, stdio: "inherit", timeout: 60000,
      });
    }
    record(destination, manifest, permissionSha256);
  }
  writeFileSync(join(root, "artifacts.json"), JSON.stringify({ piVersion: piManifest.version,
    candidate, next, serverIdentities, integrity, goalArchives, scenario: stageName, hostedCheck, candidateManifest, approvalSha256 }));
  const npmRoot = join(agent, "npm");
  mkdirSync(npmRoot, { recursive: true, mode: 0o700 });
  writeFileSync(join(npmRoot, "package.json"), '{"private":true}');
  writeFileSync(join(agent, "settings.json"), JSON.stringify({ packages: [`npm:${name}`], npmCommand: [process.execPath, npm] }), { mode: 0o600 });
  const updateMarker = join(root, "latest");
  const fetched = new Set();
  const registry = createServer((req, res) => {
    const packageName = req.url.slice(1);
    const item = artifacts.find(artifact => artifact.path === req.url);
    if (artifacts.some(artifact => artifact.manifest.name === packageName)) {
      const base = `http://127.0.0.1:${registry.address().port}`;
      const versions = Object.fromEntries(artifacts.filter(({ manifest }) => manifest.name === packageName)
        .map(({ manifest, digest, path }) => [manifest.version, { ...manifest, dist: { integrity: digest, tarball: base + path } }]));
      res.setHeader("content-type", "application/json");
      res.setHeader("cache-control", "no-store");
      const latest = existsSync(updateMarker) ? next : candidate;
      res.end(JSON.stringify({ name: packageName,
        "dist-tags": { latest: latest[packageName] ?? candidate[packageName] ?? next[packageName] }, versions }));
    } else if (item) {
      fetched.add(item.path);
      res.end(item.bytes);
    } else if (localNames.has(new URL(req.url, "http://127.0.0.1").pathname.split("/")[1])) {
      res.writeHead(404).end();
    } else {
      res.writeHead(307, { location: `https://registry.npmjs.org${req.url}` }).end();
    }
  });
  await new Promise(resolve => registry.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${registry.address().port}`;
  const windowsPreparation = windows ? { sdkInstallMs: Number(process.env.PI_TEST_EMBEDDED_SDK_INSTALL_MS), registryReadyMs: Math.round(performance.now() - preparationStarted) } : undefined;
  async function runChild(stage, args, directory, childEnv, timeout, timing) {
    const started = performance.now();
    const child = spawn(process.execPath, args, { cwd: directory, env: childEnv, stdio: "inherit", windowsHide: true });
    let watchdogFired = false;
    const timer = setTimeout(() => {
      watchdogFired = true;
      if (windows && stage === "Installed Embedded driver") {
        for (const marker of ["embedded-A.executions.abort", "final-background.executions.abort"]) {
          try { writeFileSync(join(root, marker), ""); } catch { /* The process-tree watchdog still applies. */ }
        }
        if (child.pid) {
          try {
            execFileSync(join(process.env.SystemRoot, "System32", "taskkill.exe"), ["/PID", String(child.pid), "/T", "/F"],
              { windowsHide: true, stdio: "ignore", timeout: 10000 });
          } catch { /* Fall back to the retained Node child handle. */ }
        }
      }
      const killSent = child.kill("SIGTERM");
      console.error(JSON.stringify({ check: "installed-embedded-child", event: "watchdog-fired", stage,
        pid: child.pid, timeoutMs: timeout, elapsedMs: Math.round(performance.now() - started), signal: "SIGTERM", killSent }));
    }, timeout);
    try {
      const [code, signal] = await once(child, "exit");
      console.log(JSON.stringify({ check: "installed-embedded-child", event: "exit", stage, pid: child.pid,
        code, signal, watchdogFired, elapsedMs: Math.round(performance.now() - started) }));
      if (watchdogFired || code !== 0) {
        childFailure = { kind: watchdogFired ? "watchdog" : code === null ? "child-signal" : "child-exit", status: code };
      }
      assert.ok(!watchdogFired && code === 0, `${stage} ${watchdogFired ? "watchdog expired" : `exited (${code ?? signal})`}`);
    } finally {
      clearTimeout(timer);
      if (windows) windowsPreparation[timing] = Math.round(performance.now() - started);
    }
  }
  let passed = false, activeRpcMs, windowsTiming, childFailure, phase = policyOnly ? "install-b" : "install-a";
  try {
    const installEnv = { ...env, npm_config_registry: baseUrl };
    const generation = policyOnly ? next : candidate;
    await runChild(policyOnly ? "Generation B reification" : "Generation A reification",
      [npm, "install", "--save-exact", `${name}@${generation[name]}`, ...npmOptions],
      npmRoot, installEnv, 120000, policyOnly ? "installBMs" : "installAMs");
    phase = "driver-run";
    const driver = join(process.cwd(), "test", "installed-embedded.acceptance.mjs");
    const launch = windows ? pi : join(process.cwd(), "node_modules", ".bin", "pi");
    await runChild("Installed Embedded driver", ["--import", import.meta.resolve("tsx"), driver, launch, root, windows ? "windows-embedded" : "ordinary-subagent"],
      project, { ...env, COEXIST_REGISTRY: baseUrl, npm_config_prefer_offline: "false", ...(stageSource && {
        PI_EMBEDDED_CAPTURE_ATTEMPT: attempt, PI_EMBEDDED_CAPTURE_SOURCE_SHA256: stageSourceSha256 }) }, driverMs, "driverMs");
    phase = "verify-driver-result";
    for (const pkg of hosted ? [name, server, ...externalB] : []) {
      const tarball = artifacts.find(item => item.manifest.name === pkg && item.manifest.version === next[pkg])?.path;
      assert.ok(tarball && fetched.has(tarball), `Pi did not fetch exact B ${pkg} during ${policyOnly ? "policy install" : "update"}`);
    }
    const completed = json(join(root, "embedded.json"));
    assert.ok(completed.hostedCheck === hostedCheck && completed.stage === "done" && completed.verified === true &&
      !completed.firstFailure && !completed.cleanupFailure,
      "Installed Embedded driver did not record a clean pass");
    activeRpcMs = completed.activeRpcMs;
    windowsTiming = completed.windowsTiming;
    passed = true;
  } catch (error) {
    if (diagnose) writeEmbeddedDiagnostic("launcher", phase, childFailure?.kind ?? embeddedFailureKind(error), childFailure ?? error);
    throw error;
  } finally {
    try {
      if (!passed) {
        const progress = join(root, "embedded-progress.jsonl");
        if (existsSync(progress)) {
          const fd = openSync(progress, "r");
          try {
            const size = fstatSync(fd).size;
            const tail = Buffer.alloc(Math.min(size, 16384));
            const start = size - tail.length;
            const bytes = readSync(fd, tail, 0, tail.length, start);
            const text = tail.toString("utf8", 0, bytes);
            console.error(text.slice(start ? text.indexOf("\n") + 1 : 0));
          } finally { closeSync(fd); }
        }
      }
      const report = join(root, "embedded.json");
      if (windows && evidence) {
        const result = existsSync(report) ? json(report) : { stage: "driver", firstFailure: { stage: "driver" } };
        writeFileSync(join(evidence, `${stageName}.json`), JSON.stringify({ ...result, scenario: stageName, candidate: candidateManifest,
          verified: passed && result.verified, registryTarballsFetched: [...fetched].sort(), windowsPreparation }, null, 2), { flag: "wx" });
      }
      if (windows) publishWindowsEmbeddedSummary({ stageName, hostedCheck, passed, candidateManifest, hosted, activeRpcMs, windowsPreparation, windowsTiming });
      else if (existsSync(report)) console.log(readFileSync(report, "utf8"));
    } catch (error) {
      console.error("Failed to retain installed Embedded evidence:", error.message);
      if (evidence) process.exitCode = 1;
    } finally {
      registry.closeAllConnections();
      await new Promise(resolve => registry.close(resolve));
    }
  }
}

async function run(agent, npm, packs) {
  assert.equal(`${process.platform}-${process.arch}`, "win32-x64");
  mkdirSync(agent, { recursive: true });
  agent = realpathSync(agent);
  const cwd = process.cwd(); // Existing SDK install and tsx loader.
  const npmRoot = join(agent, "npm");
  const installed = harnessAt(agent);
  const env = { ...process.env, PI_CODING_AGENT_DIR: agent, PI_OFFLINE: "1", NODE_DISABLE_COMPILE_CACHE: "1" };
  const invoke = (args, options = {}) => execFileSync(process.execPath, args, {
    cwd, env, windowsHide: true, stdio: ["ignore", "pipe", "inherit"], encoding: "utf8", timeout: 120000, ...options,
  });
  writeFileSync(join(agent, "settings.json"), JSON.stringify({ defaultProvider: "openai", defaultModel: "gpt-4.1",
    piBetterHarness: { runtime: { executionMode: "direct" }, subagents: { providerExtensions: { openai: fixture } } } }));
  writeFileSync(join(agent, "auth.json"), JSON.stringify({ openai: { type: "api_key", key: "offline-fixture" } }));
  const old = installGenerationA(agent, npm, packs, env);
  mkdirSync(join(npmRoot, "node_modules", ".pi", "loops"), { recursive: true });
  const aVersion = json(join(installed, "package.json")).version;
  const stage = join(agent, "pack-b"), bVersion = "999.0.0-generation-test";
  mkdirSync(stage);
  execFileSync(join(process.env.SystemRoot, "System32", "tar.exe"), ["-xf", old, "--strip-components=1", "-C", stage], { windowsHide: true });
  const manifestPath = join(stage, "package.json");
  writeFileSync(manifestPath, JSON.stringify({ ...json(manifestPath), version: bVersion }));
  invoke([npm, "pack", "--ignore-scripts", "--pack-destination", agent], { cwd: stage });
  const next = join(agent, `pi-better-harness-${bVersion}.tgz`);
  assert.ok(existsSync(next));

  const pi = join(cwd, "node_modules", "@earendil-works", "pi-coding-agent");
  const bin = json(join(pi, "package.json")).bin;
  const piEntry = realpathSync(join(pi, typeof bin === "string" ? bin : bin.pi));
  const diagnostic = env.PI_FIXTURE_WINDOWS_STARTUP_TIMING === "1" ? await import("./windows-startup-timing.mjs") : undefined;
  delete env.PI_SUBAGENT_PREFLIGHT;
  const owner = spawn(process.execPath, ["--import", import.meta.resolve("tsx"), piEntry,
    "--mode", "rpc", "--no-extensions", "--extension", fixture], {
    cwd: agent, env, windowsHide: true, stdio: ["pipe", "inherit", "inherit", "ipc"],
  });
  const ownerExit = once(owner, "exit");
  const message = action => generationOwnerMessage(owner, ownerExit, agent, action);
  const selectArgs = ["--import", "tsx", fixture, "--select", agent];
  const sweep = () => JSON.parse(invoke(selectArgs));
  const release = name => writeFileSync(join(agent, name), "release");
  let interrupted;
  let firstFailure;
  try {
    const selectionStarted = diagnostic && performance.now();
    let a;
    try { a = await message(); }
    finally {
      diagnostic?.recordStartupInput(join(npmRoot, "node_modules", ".package-lock.json"), Math.round(performance.now() - selectionStarted), a ? "received" : "failed");
    }
    assert.equal(a.pid, owner.pid);
    assert.equal(existsSync(join(dirname(a.root), ".pi")), false);
    assert.equal(a.node, process.execPath);
    assert.equal(sweep().root, a.root, "The second process should share A");
    const { stale, unrelated } = await message("stale");
    const uncertain = join(stateAt(agent), `live-${process.pid}-absent`);
    mkdirSync(uncertain);
    reify(npm, agent, env, "update", ["install", "--save-exact", next]);
    const b = sweep();
    assert.equal(b.version, bVersion);
    assert.ok(b.reclaimed.includes(stale), "An unrelated live PID delayed reclamation");
    assert.ok(existsSync(uncertain), "A missing lease was interpreted as released");
    assert.ok(existsSync(a.root), "The live foreground's copy disappeared during update");
    assert.equal((await message("inspect")).version, aVersion);
    const { directRunId } = await message("direct-start");
    const directEvidence = join(agent, "direct-worker.json");
    await eventually(() => existsSync(directEvidence), `Public Direct worker ${directRunId} did not prove its inherited handle`);
    const direct = json(directEvidence);
    assert.equal(direct.root.toLowerCase(), a.root.toLowerCase());
    assert.equal(direct.node, process.execPath);
    assert.equal(direct.sdkEntry, piEntry);
    assert.equal(direct.sdkRoot, realpathSync(pi));
    assert.equal(direct.sdkVersion, json(join(pi, "package.json")).version);
    assert.notEqual(direct.pid, owner.pid);
    let directResult;
    await eventually(async () => {
      directResult = await message("direct-result");
      return directResult.status === "completed";
    }, "Public Direct worker did not complete");
    assert.match(directResult.text, /generation-worker-complete/);
    console.log(JSON.stringify({ check: "Windows public Direct worker lease", status: "passed", directRunId, ...direct }));
    const { taskDir, runner } = await message("background-supervisor-control");

    // Stop real npm after reification replaced the package, before it can commit
    // the hidden installed lock. The preload is confined to this one fixture npm.
    const barrier = join(agent, "npm-before-hidden-lock"), preload = join(agent, "pause-npm.cjs");
    const preloadStarted = join(agent, "npm-preload-started"), logs = join(agent, "npm-timings", "interrupted-rollback");
    writeFileSync(preload, `const fs = require('node:fs/promises');
require('node:fs').writeFileSync(${JSON.stringify(preloadStarted)}, 'ready');
const write = fs.writeFile;
fs.writeFile = async function (path, ...args) {
  if (String(path).endsWith('/.package-lock.json') || String(path).endsWith('\\\\.package-lock.json')) {
    await write(${JSON.stringify(barrier)}, 'ready');
    await require('node:timers/promises').setTimeout(45000);
  }
  return write.call(this, path, ...args);
};`);
    const interruptStarted = performance.now();
    interrupted = spawn(process.execPath, ["--require", preload, npm, "install", "--prefix", npmRoot, "--save-exact", ...npmOptions, "--timing", `--logs-dir=${logs}`, old], {
      cwd: npmRoot, env, stdio: "inherit", windowsHide: true,
    });
    const interruptedExit = once(interrupted, "exit");
    // The exit promise is also awaited after the deliberate interruption. Race
    // it here so an npm start or reification error is visible before the deadline.
    try {
      await Promise.race([
        eventually(() => existsSync(barrier) || interrupted.exitCode !== null || interrupted.signalCode !== null,
          "npm did not reach the hidden-lock commit barrier", 45000),
        interruptedExit.then(([code, signal]) => { throw new Error(`npm exited before the hidden-lock commit barrier (${code ?? signal})`); }),
      ]);
    } finally {
      reportNpmTiming(logs, interruptStarted, { stage: "interrupted-rollback", preloadStarted: existsSync(preloadStarted),
        barrierReached: existsSync(barrier), code: interrupted.exitCode, signal: interrupted.signalCode });
    }
    assert.ok(existsSync(barrier) && interrupted.exitCode === null && interrupted.signalCode === null,
      `npm exited before the hidden-lock commit barrier (${interrupted.exitCode ?? interrupted.signalCode})`);
    assert.equal(json(join(installed, "package.json")).version, aVersion, "Rollback had not reified before interruption");
    interrupted.kill("SIGKILL");
    await interruptedExit;
    assert.throws(() => execFileSync(process.execPath, selectArgs, { cwd, env, windowsHide: true, timeout: 60000 }),
      /Cannot select a committed Runtime generation/);
    assert.equal((await message("inspect")).version, aVersion);
    reify(npm, agent, env, "rollback-repair", ["install", "--save-exact", old]);
    assert.equal(sweep().root, a.root, "Rollback should select the original live build");
    reify(npm, agent, env, "retire-a", ["install", "--save-exact", next]);

    owner.kill("SIGKILL");
    await ownerExit;
    process.kill(runner, 0);
    assert.equal(sweep().root, b.root);
    assert.ok(existsSync(a.root), "A surviving Background runner did not retain generation A");
    release("release-runner");
    const terminal = join(taskDir, "result.json");
    await eventually(() => existsSync(terminal), "The surviving runner did not publish its result");
    assert.equal(json(terminal).exitCode, 0, JSON.stringify(json(terminal)));
    assert.equal(readFileSync(join(taskDir, "stdout.log"), "utf8").trim(), aVersion);
    // PID observations are test evidence only. Production uses the lease handle.
    await eventually(() => { try { process.kill(runner, 0); return false; } catch (error) { if (error.code === "ESRCH") return true; throw error; } },
      "The completed runner did not exit");
    const reclaimed = sweep().reclaimed;
    assert.ok(reclaimed.includes(basename(dirname(dirname(a.root)))) && !existsSync(a.root), "A was not reclaimed after final release");
    process.kill(unrelated, 0);
    assert.ok(existsSync(uncertain));

    // A is now a cold build. Check the ACL before any source file can enter it.
    reify(npm, agent, env, "acl-probe", ["install", "--save-exact", old]);
    const untrusted = join(installed, "extensions/runtime-generation/task-record.ts");
    execFileSync(join(process.env.SystemRoot, "System32", "icacls.exe"), [untrusted, "/grant", "*S-1-1-0:R"], { windowsHide: true });
    assert.throws(() => execFileSync(process.execPath, selectArgs, { cwd, env, windowsHide: true, timeout: 60000 }),
      /task-record\.ts: untrusted Allow access mask/);
    console.log(JSON.stringify({ check: "Windows installed generation retention", aVersion, bVersion, hostNode: process.version,
      foregroundPid: owner.pid, runnerPid: runner, interruptedReification: true, rollback: true, reclaimedAfterExit: true, unsafeAclRefused: true }));
  } catch (error) {
    firstFailure = error;
    throw error;
  } finally {
    try {
      if (interrupted?.exitCode === null && interrupted.signalCode === null) interrupted.kill("SIGKILL");
      release("release-runner");
      release("release-unrelated");
      if (owner.exitCode === null && owner.signalCode === null) owner.kill("SIGKILL");
      await ownerExit;
    } catch (error) {
      console.error("Windows generation fixture cleanup failed", error);
      if (!firstFailure) throw error;
    }
  }
}

if (process.argv[2] === "--select") await select(resolve(process.argv[3]));
if (process.argv[2] === "--install-generation-a") installGenerationA(resolve(process.argv[3]), process.argv[4], process.argv.slice(5), process.env);
if (process.argv[2] === "--generation-test") await run(resolve(process.argv[3]), process.argv[4], process.argv.slice(5));
if (process.argv[2] === "--embedded-test") {
  const args = process.argv.slice(5);
  const supported = new Set(["--stage", "--hosted-check", "--evidence", "--next-packs", "--approval", "--approval-sha256", "--stage-source", "--stage-source-sha256", "--attempt"]);
  const flags = new Map();
  for (const arg of args.filter(arg => arg.startsWith("--"))) {
    if (arg === "--protected-pipe") continue;
    const separator = arg.indexOf("=");
    const name = arg.slice(0, separator);
    assert.ok(separator > 0 && supported.has(name) && !flags.has(name) && arg.length > separator + 1, "Invalid Embedded fixture option");
    flags.set(name, arg.slice(separator + 1));
  }
  const replacement = flags.get("--next-packs");
  await runEmbedded(resolve(process.argv[3]), process.argv[4], args.filter(arg => !arg.startsWith("--")), {
    scenario: flags.get("--stage"), hostedCheck: flags.get("--hosted-check"), evidence: flags.get("--evidence"),
    approval: flags.get("--approval"), approvalSha256: flags.get("--approval-sha256"),
    protectedPipe: args.includes("--protected-pipe"), stageSource: flags.get("--stage-source"),
    stageSourceSha256: flags.get("--stage-source-sha256"), attempt: flags.get("--attempt"),
    nextPacks: replacement && readdirSync(replacement).filter(name => name.endsWith(".tgz")).map(name => join(replacement, name)),
  });
}
