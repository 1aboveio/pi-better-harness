import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { closeSync, copyFileSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, renameSync, writeFileSync } from "node:fs";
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
const mixedBaseline = "1268dfad50ad2787820ba21e901206999920ff70";
const tar = process.platform === "win32" ? join(process.env.SystemRoot, "System32", "tar.exe") : "tar";
const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");
const sourceHash = bytes => sha256(bytes.toString().replaceAll("\r\n", "\n"));
const integrityOf = bytes => `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
const packageNames = ["pi-better-harness", "pi-better-server", "pi-better-subagents", "pi-better-background-tasks"];
const [harness, serverPackage, subagentsPackage, background] = packageNames;
const serverEntry = "src/runtime/background-tools.ts";
const coordinatorEntry = "src/runtime/domain/coordinator/src/store.mjs";
const subagentEntry = "managed-launch-host.ts";
const domain = "src/runtime/domain/subagents";
const domainEntry = `${domain}/managed-launch-host.domain.mjs`;
const legacyCoordinator = {
  revision: "4ce5b941887ce95cac0e3b515dd97863bebd5e19",
  version: "0.14.1",
  integrity: "sha512-+Et9ATwCMNyI9H3dRBa+RXBTruvmpJbHkwZXwIjSNlyrfcERZKOa2gH0Z/6QcKhWRvEPWgXc6bXljWUfgf2/Kg==",
  storeSha256: "2b96e112851c5a7736f192d3e676a772b3d54e2e5b9d48a7ecde4a9d7f560d92",
};

async function legacyPublication(prefix, path, sessionId, cwd, expected) {
  const home = join(prefix, "node_modules", serverPackage);
  const lock = json(join(prefix, "package-lock.json")).packages[`node_modules/${serverPackage}`];
  assert.equal(lock.version, legacyCoordinator.version);
  assert.equal(lock.integrity, legacyCoordinator.integrity);
  assert.equal(json(join(home, "package.json")).version, lock.version);
  const coordinator = join(home, "src/runtime/domain/coordinator");
  const storeSha256 = sha256(readFileSync(join(home, coordinatorEntry)));
  assert.equal(storeSha256, legacyCoordinator.storeSha256);
  const { openStore, SCHEMA_VERSION } = await load(join(coordinator, "index.mjs"));
  const owner = { kind: "parent-session", workspace: cwd, sessionId };
  const operation = { operationId: "origin-0141-operation", taskId: "origin-0141-task", token: "origin-0141-launch" };
  const key = "origin-0141-request", digest = "origin-0141-input";
  const store = openStore({ path });
  try {
    const journal = store.backgroundRequests();
    if (!expected) {
      assert.equal(journal.accept(sessionId, key, digest).prior, false);
      journal.dispatch(sessionId, key);
      store.registerOperation({ ...operation, launchToken: operation.token, owner, observer: { kind: "local-supervisor", version: "1" } });
      journal.operation(sessionId, key, operation);
      journal.finish(sessionId, key, { status: "returned", taskId: operation.taskId });
      store.recordTerminalOutcome({ operationId: operation.operationId, owner, eventId: "origin-0141-terminal", outcome: "succeeded", reason: "Published legacy fixture result" });
    }
    const receipt = journal.read(sessionId, key);
    const history = store.getOperation(operation.operationId);
    assert.equal(receipt.state, "returned");
    assert.equal(history.terminalRevision, 1);
    assert.equal(history.terminalOutcome, "succeeded");
    if (expected) {
      assert.deepEqual({ receipt, history }, expected);
      assert.deepEqual(journal.accept(sessionId, key, digest), { prior: true, record: receipt });
    }
    // Inspect the contract before the publishing connection closes its WAL.
    const { DatabaseSync } = await import("node:sqlite");
    const inspection = new DatabaseSync(path, { readOnly: true });
    try {
      const contract = Object.fromEntries(inspection.prepare("SELECT key, value FROM schema_meta ORDER BY key").all().map(row => [row.key, row.value]));
      return { pid: process.pid, entry: join(coordinator, "index.mjs"), schema: SCHEMA_VERSION, ...legacyCoordinator, receipt, history, contract };
    } finally { inspection.close(); }
  } finally { store.close(); }
}

function exactPack(packs, name) {
  const matches = packs.filter(file => basename(file).startsWith(`${name}-`) && file.endsWith(".tgz"));
  assert.equal(matches.length, 1, `Expected one exact tarball for ${name}`);
  return matches[0];
}

function packSource(packsDir, source, record = false) {
  const packs = readdirSync(packsDir).filter(file => file.endsWith(".tgz")).map(file => join(packsDir, file));
  assert.equal(packs.length, packageNames.length);
  const integrity = Object.fromEntries(packageNames.map(name => {
    const file = exactPack(packs, name);
    return [basename(file), integrityOf(readFileSync(file))];
  }));
  const stamp = join(packsDir, "source.json");
  if (record) {
    const revision = execFileSync("git", ["rev-parse", "HEAD"], { cwd: source, encoding: "utf8" }).trim();
    const lockSha256 = sourceHash(readFileSync(join(source, "package-lock.json")));
    const implementation = {
      server: sourceHash(readFileSync(join(source, "packages", serverPackage, serverEntry))),
      subagent: sourceHash(readFileSync(join(source, "packages", subagentsPackage, subagentEntry))),
    };
    writeFileSync(stamp, JSON.stringify({ revision, lockSha256, integrity, implementation }, null, 2) + "\n");
  }
  const provenance = json(stamp);
  assert.match(provenance.revision, /^[a-f0-9]{40}$/);
  assert.match(provenance.lockSha256, /^[a-f0-9]{64}$/);
  assert.deepEqual(provenance.integrity, integrity, `Pack bytes changed since recording ${stamp}`);
  return { packs, provenance };
}

export function qualifyMixedImplementations(a, b) {
  for (const witness of ["server", "subagent", "fixedDomain"]) {
    for (const set of [a, b]) assert.match(set[witness], /^[a-f0-9]{64}$/);
    assert.notEqual(a[witness], b[witness], `Mixed campaign requires different ${witness} implementation bytes`);
  }
}

function inspectMixedPackSet(stages, { packs, provenance }) {
  const serverRoot = stages[serverPackage], harnessRoot = stages[harness];
  const bundled = name => join(harnessRoot, "node_modules", name);
  const manifest = json(join(harnessRoot, "package.json"));
  const serverManifest = json(join(serverRoot, "package.json"));
  assert.equal(manifest.dependencies[serverPackage], serverManifest.version);
  const extract = (name, path) => execFileSync(tar, ["-xOf", exactPack(packs, name), `package/${path}`], {
    windowsHide: true, timeout: 15000, maxBuffer: 4 * 1024 * 1024,
  });
  for (const name of [subagentsPackage, background]) {
    const bundledManifest = json(join(bundled(name), "package.json"));
    assert.deepEqual(bundledManifest, JSON.parse(extract(name, "package.json")));
    assert.equal(manifest.dependencies[name], bundledManifest.version);
    assert.equal(bundledManifest.dependencies[serverPackage], serverManifest.version);
  }
  const implementation = {
    server: sourceHash(readFileSync(join(serverRoot, serverEntry))),
    subagent: sourceHash(readFileSync(join(bundled(subagentsPackage), subagentEntry))),
    fixedDomain: sourceHash(readFileSync(join(serverRoot, domainEntry))),
  };
  assert.equal(implementation.server, provenance.implementation.server);
  assert.equal(implementation.subagent, provenance.implementation.subagent);
  assert.equal(implementation.subagent, sourceHash(extract(subagentsPackage, subagentEntry)));
  assert.equal(implementation.subagent, sourceHash(readFileSync(join(serverRoot, domain, subagentEntry))));
  const files = {
    [`${serverPackage}/${serverEntry}`]: join(serverRoot, serverEntry),
    [`${serverPackage}/${coordinatorEntry}`]: join(serverRoot, coordinatorEntry),
    [`${serverPackage}/${domainEntry}`]: join(serverRoot, domainEntry),
    [`${serverPackage}/${domain}/managed-launch-bootstrap.mjs`]: join(serverRoot, domain, "managed-launch-bootstrap.mjs"),
    [`${harness}/node_modules/${subagentsPackage}/${subagentEntry}`]: join(bundled(subagentsPackage), subagentEntry),
    [`${harness}/extensions/subagents/index.ts`]: join(harnessRoot, "extensions/subagents/index.ts"),
  };
  const prebuild = `node_modules/${subagentsPackage}/foreground.bundle.mjs`;
  if (existsSync(join(harnessRoot, prebuild))) files[`${harness}/${prebuild}`] = join(harnessRoot, prebuild);
  return { ...provenance, implementation, retainedFiles: Object.fromEntries(Object.entries(files).map(([path, file]) => [path, sha256(readFileSync(file))])) };
}

function retainedEntryLoader() {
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
  return createJiti(sdk, { moduleCache: false, alias });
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
      const root = join(dirname(extension), "../..");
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
  const tools = new Map();
  const api = new Proxy(pi, { get(target, name) {
    if (name === "registerTool") return tool => { tools.set(tool.name, tool); target.registerTool(tool); };
    return Reflect.get(target, name);
  } });
  const entry = realpathSync(join(harnessAt(agent), "extensions/runtime-generation/index.ts"));
  const activate = await retainedEntryLoader().import(entry, { default: true });
  await activate(api);
  pi.on("session_start", async (_event, ctx) => {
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
          const stale = join(stateAt(agent), `live-${process.pid}-staleA`);
          mkdirSync(stale);
          const { createWindowsGenerationLease } = await load(join(paths.root, "extensions/runtime-generation/windows-lease.ts"));
          closeSync(createWindowsGenerationLease(stale));
          const unrelated = spawn(process.execPath, ["-e", waitForFile, join(ctx.cwd, "release-unrelated")], {
            detached: true, stdio: "ignore", windowsHide: true,
          });
          await once(unrelated, "spawn");
          unrelated.unref();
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
          const { retainWindowsInstalledGeneration } = await load(join(paths.root, "extensions/runtime-generation/generation.ts"));
          const generation = await retainWindowsInstalledGeneration(agent, harnessAt(agent));
          assert.equal(generation.root, paths.root);
          const { createLocalSupervisor } = await load(join(paths.root, "node_modules/pi-better-background-tasks/src/supervisor/supervisor.ts"));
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
  // Interrupted npm may only have a debug log. Export timings without paths or registry contents.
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
  // Pi uses the host SDK. Harness already bundles Subagents and Background.
  // Only the two npm inputs for this closure need to be reified in the agent.
  const local = ["pi-better-harness", "pi-better-server"].map(name => {
    const candidates = packs.filter(pack => basename(pack).startsWith(name + "-") && pack.endsWith(".tgz"));
    assert.equal(candidates.length, 1, `Expected one candidate tarball for ${name}`);
    const source = candidates[0];
    return { source, path: join(localPacks, basename(source)) };
  });
  mkdirSync(npmRoot, { recursive: true });
  mkdirSync(localPacks);
  for (const pack of local) copyFileSync(pack.source, pack.path);
  writeFileSync(join(npmRoot, "package.json"), '{"private":true}', { flag: "wx" });
  reify(npm, agent, env, "initial-reification", ["install", "--save-exact", ...local.map(pack => pack.path)]);
  return local[0].path;
}

async function runEmbedded(root, npm, packs, mixed) {
  const { createServer } = await import("node:http");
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
  if (!windows) for (const directory of ["home", "tmp"]) mkdirSync(join(root, directory), { mode: 0o700 });
  const fixtureVersion = "999.0.0-windows-embedded";
  const successor = version => {
    const [major, minor, patch] = version.split("-")[0].split(".");
    return `${major}.${minor}.${Number(patch) + 1}-windows-mixed.1`;
  };
  // npm can satisfy a tarball by integrity from a previous local fixture run.
  const updateFixture = randomUUID();
  const artifacts = [];
  const candidate = {}, next = {}, serverIdentities = {}, integrity = {};
  function record(file, manifest) {
    const bytes = readFileSync(file);
    const digest = integrityOf(bytes);
    integrity[`${manifest.name}@${manifest.version}`] = digest;
    artifacts.push({ manifest, bytes, digest, path: `/${manifest.name}/-/${basename(file)}` });
  }
  const serverIdentity = path => sha256(readFileSync(path));
  function unpack(label, inputs) {
    return Object.fromEntries([server, name].map(packageName => {
      const stage = join(root, `pack-${label}-${packageName}`);
      mkdirSync(stage);
      execFileSync(tar, ["-xf", exactPack(inputs, packageName), "--strip-components=1", "-C", stage], { windowsHide: true, timeout: 60000 });
      return [packageName, stage];
    }));
  }
  const aStages = unpack("a", packs);
  const nextStages = mixed ? unpack("b", mixed.b.packs) : aStages;
  const provenance = mixed && {
    a: inspectMixedPackSet(aStages, mixed.a),
    b: inspectMixedPackSet(nextStages, mixed.b),
  };
  if (provenance) qualifyMixedImplementations(provenance.a.implementation, provenance.b.implementation);
  for (const packageName of [server, name]) {
    const stage = nextStages[packageName];
    const manifestPath = join(stage, "package.json"), original = json(join(aStages[packageName], "package.json"));
    assert.equal(original.name, packageName);
    record(exactPack(packs, packageName), original);
    candidate[packageName] = original.version;
    const input = json(manifestPath);
    const nextVersion = mixed ? successor(input.version) : fixtureVersion;
    next[packageName] = nextVersion;
    const manifest = { ...input, version: nextVersion, dependencies: { ...input.dependencies }, updateFixture };
    if (packageName === server) {
      const source = join(stage, "src", "version.ts");
      serverIdentities[original.version] = serverIdentity(join(aStages[packageName], "src", "version.ts"));
      const before = readFileSync(source, "utf8");
      const after = before.replace(JSON.stringify(input.version), JSON.stringify(nextVersion));
      assert.notEqual(after, before, "Server version source did not match the candidate manifest");
      writeFileSync(source, after);
      serverIdentities[nextVersion] = serverIdentity(source);
    } else {
      manifest.dependencies[server] = next[server];
      for (const bundled of ["pi-better-background-tasks", "pi-better-subagents"]) {
        const file = join(stage, "node_modules", bundled, "package.json");
        const inner = json(file);
        assert.equal(inner.dependencies[server], input.dependencies[server]);
        inner.version = mixed ? successor(inner.version) : nextVersion;
        manifest.dependencies[bundled] = inner.version;
        inner.dependencies[server] = next[server];
        writeFileSync(file, JSON.stringify(inner));
      }
    }
    writeFileSync(manifestPath, JSON.stringify(manifest));
    execFileSync(process.execPath, [npm, "pack", "--quiet", "--ignore-scripts", "--pack-destination", root], {
      cwd: stage, env: { ...env, npm_config_cache: join(root, "pack-cache") }, windowsHide: true, stdio: "inherit", timeout: 60000,
    });
    record(join(root, `${packageName}-${nextVersion}.tgz`), manifest);
  }
  const campaign = mixed ? "mixed-runtime" : "same-runtime-package-retention";
  writeFileSync(join(root, "artifacts.json"), JSON.stringify({ campaign, piVersion: piManifest.version,
    candidate, next, serverIdentities, integrity, provenance, ...(mixed && { legacyCoordinator }) }, null, 2) + "\n");
  const npmRoot = join(agent, "npm");
  mkdirSync(npmRoot, { recursive: true, mode: 0o700 });
  writeFileSync(join(npmRoot, "package.json"), '{"private":true}');
  writeFileSync(join(agent, "settings.json"), JSON.stringify({ packages: [`npm:${name}`], npmCommand: [process.execPath, npm] }), { mode: 0o600 });
  const updateMarker = join(root, "latest");
  const fetched = new Set();
  const legacyReceiver = join(root, "legacy-receiver");
  const registry = createServer((req, res) => {
    const packageName = req.url.slice(1);
    const item = artifacts.find(artifact => artifact.path === req.url);
    if (packageName === name || packageName === server) {
      const base = `http://127.0.0.1:${registry.address().port}`;
      const versions = Object.fromEntries(artifacts.filter(({ manifest }) => manifest.name === packageName)
        .map(({ manifest, digest, path }) => [manifest.version, { ...manifest, dist: { integrity: digest, tarball: base + path } }]));
      res.setHeader("content-type", "application/json");
      res.setHeader("cache-control", "no-store");
      const latest = existsSync(updateMarker) && !(mixed && packageName === server) ? next : candidate;
      res.end(JSON.stringify({ name: packageName, "dist-tags": { latest: latest[packageName] }, versions }));
    } else if (item) {
      if (!existsSync(legacyReceiver)) fetched.add(item.path);
      res.end(item.bytes);
    } else {
      res.writeHead(307, { location: `https://registry.npmjs.org${req.url}` }).end();
    }
  });
  await new Promise(resolve => registry.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${registry.address().port}`;
  async function runChild(stage, args, directory, childEnv, timeout) {
    const started = performance.now();
    const child = spawn(process.execPath, args, { cwd: directory, env: childEnv, stdio: "inherit", windowsHide: true });
    const elapsed = () => Math.round(performance.now() - started);
    let watchdogFired = false;
    const timer = setTimeout(() => {
      watchdogFired = true;
      const killSent = child.kill("SIGTERM");
      console.error(JSON.stringify({ check: "installed-embedded-child", event: "watchdog-fired", stage, pid: child.pid,
        timeoutMs: timeout, elapsedMs: elapsed(), signal: "SIGTERM", killSent }));
    }, timeout);
    try {
      const [code, signal] = await once(child, "exit");
      console.log(JSON.stringify({ check: "installed-embedded-child", event: "exit", stage, pid: child.pid,
        code, signal, watchdogFired, elapsedMs: elapsed() }));
      assert.equal(code, 0, `${stage} exited (${code ?? signal})`);
    } finally { clearTimeout(timer); }
  }
  let passed = false;
  try {
    const installEnv = { ...env, npm_config_registry: baseUrl };
    if (mixed) {
      const producer = join(root, "legacy-producer");
      mkdirSync(producer, { mode: 0o700 });
      writeFileSync(join(producer, "package.json"), '{"private":true}');
      const registryEnv = { ...env, npm_config_registry: "https://registry.npmjs.org/" };
      const archive = join(producer, `${server}-${legacyCoordinator.version}.tgz`);
      await runChild("Legacy coordinator package fetch", [npm, "pack", "--quiet", `${server}@${legacyCoordinator.version}`, ...npmOptions], producer, registryEnv, 45000);
      assert.equal(integrityOf(readFileSync(archive)), legacyCoordinator.integrity);
      await runChild("Legacy coordinator reification", [npm, "install", "--prefix", producer, "--save-exact", archive, ...npmOptions], producer, registryEnv, 60000);
    }
    await runChild("Generation A reification", [npm, "install", "--save-exact", `${name}@${candidate[name]}`, ...npmOptions], npmRoot, installEnv, 120000);
    const driver = join(process.cwd(), "test", "installed-embedded-windows.acceptance.mjs");
    const launch = windows ? pi : join(process.cwd(), "node_modules", ".bin", "pi");
    await runChild("Installed Embedded driver", ["--import", import.meta.resolve("tsx"), driver, launch, root, windows ? "windows-embedded" : "ordinary-subagent"],
      project, { ...env, COEXIST_REGISTRY: baseUrl, COEXIST_FIXTURE: fixture, COEXIST_NPM: npm, npm_config_prefer_offline: mixed ? "true" : "false" }, mixed ? 385000 : 240000);
    for (const pkg of [name, server]) {
      const tarball = `/${pkg}/-/${pkg}-${next[pkg]}.tgz`;
      assert.ok(fetched.has(tarball), `Pi did not fetch ${tarball} during update`);
    }
    assert.equal(json(join(root, "embedded.json")).stage, "done");
    passed = true;
  } finally {
    const progress = join(root, "embedded-progress.jsonl");
    try {
      if (!passed && existsSync(progress)) {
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
    } catch (error) { console.error("Failed to retain installed Embedded progress:", error.message); }
    try {
      const report = join(root, "embedded.json");
      if (existsSync(report)) console.log(readFileSync(report, "utf8"));
      writeFileSync(join(root, "registry-fetches.json"), JSON.stringify([...fetched].sort(), null, 2) + "\n");
    } catch (error) {
      if (passed) throw error;
      console.error("Failed to retain installed Embedded evidence:", error.message);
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
  delete env.PI_SUBAGENT_PREFLIGHT;
  const owner = spawn(process.execPath, ["--import", import.meta.resolve("tsx"), piEntry,
    "--mode", "rpc", "--no-extensions", "--extension", fixture], {
    cwd: agent, env, windowsHide: true, stdio: ["pipe", "inherit", "inherit", "ipc"],
  });
  const ownerExit = once(owner, "exit");
  async function message(action) {
    const response = once(owner, "message", { signal: AbortSignal.timeout(60000) });
    if (action) owner.send(action);
    const [data] = await Promise.race([response, ownerExit.then(([code, signal]) => {
      throw new Error(`Foreground Pi exited before ${action ?? "generation selection"} (${code ?? signal})`);
    })]);
    assert.ok(!data.error, data.error);
    return data;
  }
  const selectArgs = ["--import", "tsx", fixture, "--select", agent];
  const sweep = () => JSON.parse(invoke(selectArgs));
  const release = name => writeFileSync(join(agent, name), "release");
  let interrupted;
  let firstFailure;
  try {
    const a = await message();
    assert.equal(a.pid, owner.pid);
    assert.equal(a.node, process.execPath);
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
    assert.equal(sweep().version, aVersion);

    owner.kill("SIGKILL");
    await ownerExit;
    process.kill(runner, 0);
    assert.equal(sweep().version, aVersion);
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
if (process.argv[2] === "--embedded-test") await runEmbedded(resolve(process.argv[3]), process.argv[4], process.argv.slice(5));
if (process.argv[2] === "--record-packs") packSource(resolve(process.argv[3]), resolve(process.argv[4]), true);
if (process.argv[2] === "--legacy-publication") {
  const [, , , prefix, path, sessionId, cwd, receiptFile] = process.argv;
  const saved = existsSync(receiptFile) ? json(receiptFile) : undefined;
  const result = await legacyPublication(prefix, path, sessionId, cwd, saved && { receipt: saved.receipt, history: saved.history });
  console.log(JSON.stringify(result));
}
if (process.argv[2] === "--mixed-test") {
  const [, , , root, npm, baselinePacks, candidatePacks] = process.argv;
  const a = packSource(resolve(baselinePacks)), b = packSource(resolve(candidatePacks));
  assert.equal(a.provenance.revision, mixedBaseline);
  assert.notEqual(b.provenance.revision, a.provenance.revision);
  await runEmbedded(resolve(root), npm, a.packs, { a, b });
}
