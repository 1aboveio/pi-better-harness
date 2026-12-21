import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const [parent, mode = "installed-entry"] = process.argv.slice(2);
assert.ok(parent && ["installed-entry", "embedded", "ordinary-subagent", "shared-subagent", "live-embedded", "live-supersede", "live-legacy", "live-handoff-failures", "observation", "observation-budget", "all"].includes(mode), "Supply an existing evidence directory and optional acceptance mode");
const supersede = mode === "live-supersede";
const live = mode === "live-embedded" || mode === "live-handoff-failures" || supersede;
const legacy = mode === "live-legacy";
const legacyRevision = process.env.PI_TEST_LEGACY_REVISION;
if (legacy) assert.match(legacyRevision ?? "", /^[0-9a-f]{40}$/, "Supply the historical pre-handoff commit as PI_TEST_LEGACY_REVISION");
const needsRollback = mode === "installed-entry" || mode === "all";
const root = mkdtempSync(join(realpathSync(parent), "wave0-update-"));
for (const name of ["agent", "home", "inputs", "pi", "project", "tmp"]) mkdirSync(join(root, name), { mode: 0o700 });
console.log(root);
const agent = join(root, "agent"), cwd = join(root, "project");
const env = { PATH: process.env.PATH, HOME: join(root, "home"), LC_ALL: "C", PI_CODING_AGENT_DIR: agent,
  TMPDIR: join(root, "tmp"), npm_config_cache: process.env.npm_config_cache ?? join(root, "../npm"), npm_config_ignore_scripts: "true",
  npm_config_prefer_offline: "true", npm_config_fetch_retries: "0", npm_config_fetch_timeout: "8000" };
if (process.env.PI_TEST_LOCAL_FIXTURES_ONLY === "1") Object.assign(env, {
  npm_config_proxy: "http://127.0.0.1:9", npm_config_https_proxy: "http://127.0.0.1:9", npm_config_noproxy: "127.0.0.1",
});
process.env.npm_config_cache = env.npm_config_cache;
process.env.TMPDIR = env.TMPDIR;
const workspace = fileURLToPath(new URL("../../../../", import.meta.url));
const packageDir = name => join(workspace, "packages", name);
const name = "pi-better-harness";
const server = "pi-better-server", background = "pi-better-background-tasks", subagents = "pi-better-subagents";
const goal = "pi-better-goal";
const json = path => JSON.parse(readFileSync(path, "utf8"));
const manifestOf = directory => json(join(directory, "package.json"));
const related = [background, subagents, server];
const harness = manifestOf(packageDir(name));
// Keep unrelated pins stable so the update changes only the retained runtime.
const fixed = Object.fromEntries(Object.entries(harness.dependencies).filter(([dependency]) =>
  dependency.startsWith("pi-better-") && !related.includes(dependency)));
const baseline = { [name]: "0.0.0-coexistence-a", [background]: "0.23.1", [subagents]: "0.44.1", [server]: "0.14.1", ...fixed };
const candidate = { ...Object.fromEntries([name, ...related].map(name => [name, manifestOf(packageDir(name)).version])), ...fixed };
function successor(generation) {
  return { ...Object.fromEntries([name, ...related].map(name => {
    const version = candidate[name];
    const [major, minor, patch] = version.split("-")[0].split(".");
    return [name, `${major}.${minor}.${Number(patch) + 1}-coexistence.${generation}`];
  })), ...fixed };
}
const next = successor(2), interrupted = successor(3);
const piVersion = "1.7.0";
const workspaceLock = json(join(workspace, "package-lock.json")).packages;
const overrides = Object.fromEntries(["tsx", "esbuild"].map(name => [name, workspaceLock[`node_modules/${name}`].version]));
function run(command, args, cwd, env, ms = 40_000) {
  return new Promise((complete, reject) => {
    const child = spawn(command, args, { cwd, env, stdio: ["ignore", "inherit", "inherit"] });
    const timeout = setTimeout(() => child.kill("SIGTERM"), ms);
    child.once("error", error => { clearTimeout(timeout); reject(error); });
    child.once("exit", (code, signal) => {
      clearTimeout(timeout);
      if (code === 0) complete();
      else reject(new Error(`${command} ${args.join(" ")} exited ${code ?? signal}`));
    });
  });
}

async function inParallel(tasks) {
  const failures = [];
  // Wait for every child before returning the first failure. The shell may
  // collect evidence or remove the fixture as soon as this runner exits.
  await Promise.all(tasks.map(async ([label, task]) => {
    const start = performance.now();
    try {
      await task();
      console.log(`${label} completed in ${Math.round(performance.now() - start)} ms`);
    } catch (error) {
      failures.push(error);
      console.error(`${label} failed`, error);
    }
  }));
  if (failures.length) throw failures[0];
}

const provisionEnv = { ...env, npm_config_fetch_retries: "2", npm_config_fetch_timeout: "15000" };
const piPrefix = join(root, "pi"), pi = join(piPrefix, "node_modules/.bin/pi");
const piPackage = "@earendil-works/pi-coding-agent";
async function installPi() {
  writeFileSync(join(piPrefix, "package.json"), JSON.stringify({ private: true, dependencies: { [piPackage]: piVersion },
    overrides: Object.fromEntries(["ai", "agent-core", "tui", "schema", "mcp", "codemode", "telemetry"].map(name => [`@earendil-works/pi-${name}`, piVersion])) }));
  await run("npm", ["install", "--no-audit", "--no-fund"], piPrefix, provisionEnv, 120_000);
  const piLock = json(join(piPrefix, "package-lock.json")).packages;
  assert.equal(piLock[`node_modules/${piPackage}`].version, piVersion);
  for (const [path, entry] of Object.entries(piLock)) {
    if (/(?:^|\/)node_modules\/@earendil-works\/pi-[^/]+$/.test(path)) assert.equal(entry.version, piVersion, path);
  }
}

const inputs = join(root, "inputs");
const baselineTarball = name => join(inputs, `${name}-${baseline[name]}.tgz`);
async function unpack(path, directory) {
  mkdirSync(directory, { recursive: true });
  await run("tar", ["-xzf", path, "--strip-components=1", "-C", directory], cwd, env);
}
async function provisionBaseline(name) {
  const directory = join(inputs, name);
  await run("npm", ["pack", "--quiet", "--pack-destination", inputs, `${name}@${baseline[name]}`], cwd, provisionEnv, 75_000);
  await unpack(baselineTarball(name), directory);
  assert.equal(manifestOf(directory).version, baseline[name]);
}

console.log(`Prepare installed generation fixtures (${mode})`);
await inParallel([
  [`Install Pi ${piVersion}`, installPi],
  ...(needsRollback ? [background, server].map(name => [`Fetch ${name}@${baseline[name]}`, () => provisionBaseline(name)]) : []),
  ["Build Harness web assets", () => run("npm", ["run", "build:web", "-w", name], workspace, env)],
  ["Build Server archives and runtime clients", async () => {
    await run(process.execPath, ["scripts/sync-runtime-client.mjs"], workspace, env);
    for (const task of ["build:installer", "build:doctor"]) await run("npm", ["run", task, "-w", server], workspace, env);
  }],
]);

const packages = [];
const serverIdentities = {};
const goalArchives = {};
function recordPackage(manifest, path) {
  const bytes = readFileSync(path);
  packages.push({ manifest, path, bytes, integrity: `sha512-${createHash("sha512").update(bytes).digest("base64")}` });
}
async function pack(stage, manifest) {
  writeFileSync(join(stage, "package.json"), JSON.stringify(manifest));
  // npm pack caches the tarball, even for a freshly built local directory.
  await run("npm", ["pack", "--quiet", "--ignore-scripts", "--pack-destination", root], stage, { ...env, npm_config_cache: join(root, "pack-cache") });
  recordPackage(manifest, join(root, `${manifest.name}-${manifest.version}.tgz`));
}
const updatePlans = legacy ? [next] : needsRollback || live ? [candidate, next, interrupted] : [candidate, next];
function stagePackage(component, stage = join(root, `pack-${component}`)) {
  cpSync(packageDir(component), stage, { recursive: true, filter: path => basename(path) !== "node_modules" });
  return stage;
}
async function packServer() {
  const stage = stagePackage(server);
  const original = manifestOf(stage);
  const serverSource = join(stage, "src/version.ts");
  const source = readFileSync(serverSource, "utf8");
  const contractPath = join(stage, "src/runtime/embedded-preflight.json");
  const originalContract = readFileSync(contractPath, "utf8");
  for (const { [server]: version } of updatePlans) {
    const manifest = { ...original, version };
    if (version !== original.version) {
      writeFileSync(serverSource, source.replace(JSON.stringify(original.version), JSON.stringify(version)));
    }
    serverIdentities[version] = createHash("sha256").update(readFileSync(serverSource)).digest("hex");
    if (supersede) {
      // The first update carries one real advisory finding. All runtime code and
      // mandatory contract capabilities remain present in the fixture tarball.
      const contract = JSON.parse(originalContract);
      if (version === next[server]) contract.capabilities = contract.capabilities.filter(id => id !== "runtime-supervisor-review-recipient-v1");
      writeFileSync(contractPath, JSON.stringify(contract));
    }
    // npm may otherwise use the tarball by integrity without making a request.
    if (version === interrupted[server]) manifest.coexistenceFixture = randomUUID();
    await pack(stage, manifest);
  }
}
function componentManifest(manifest, plan) {
  assert.equal(manifest.dependencies[server], candidate[server], `${manifest.name} must use the candidate Server pin`);
  return { ...manifest, version: plan[manifest.name], dependencies: { ...manifest.dependencies, [server]: plan[server] } };
}

function harnessManifest(manifest, plan) {
  const dependencies = { ...manifest.dependencies };
  for (const dependency of related) {
    assert.equal(dependencies[dependency], candidate[dependency], `Harness must use the candidate ${dependency} pin`);
    dependencies[dependency] = plan[dependency];
  }
  return { ...manifest, version: plan[name], dependencies };
}
async function packVersions(component, fixtureManifest) {
  // Only the fixture manifests vary. Pack each version to completion before
  // reusing its staging tree. npm still produces a distinct tarball each time.
  const stage = stagePackage(component);
  const original = manifestOf(stage);
  for (const plan of updatePlans) await pack(stage, fixtureManifest(original, plan));
}
async function packLegacy() {
  const archive = join(inputs, "pre-handoff-src.tar");
  const components = [name, ...related];
  await run("git", ["archive", `--output=${archive}`, legacyRevision, "packages", "scripts"], workspace, env);
  await run("tar", ["-xf", archive, "-C", inputs], cwd, env);
  symlinkSync(join(workspace, "node_modules"), join(inputs, "node_modules"), "dir");
  await run(process.execPath, ["scripts/sync-runtime-client.mjs"], inputs, env);
  const legacyServer = join(inputs, "packages", server);
  const esbuild = join(workspace, "node_modules/.bin/esbuild");
  for (const [source, target] of [["src/runtime/doctor.ts", "dist/doctor.mjs"], ["src/startup/install-local.ts", "dist/install.mjs"]]) {
    await run(esbuild, [source, "--bundle", "--platform=node", "--format=esm", "--target=node22", `--outfile=${target}`], legacyServer, env);
  }
  serverIdentities[candidate[server]] = createHash("sha256").update(readFileSync(join(legacyServer, "src/version.ts"))).digest("hex");
  for (const component of components) {
    const stage = join(inputs, "packages", component);
    const manifest = manifestOf(stage);
    assert.equal(manifest.version, candidate[component], `${component} historical fixture pin`);
    await pack(stage, manifest);
  }
}
await inParallel([
  ...(legacy ? [["Pack historical pre-handoff packages", packLegacy]] : []),
  [`Pack ${server}`, packServer],
  ...[background, subagents].map(component => [`Pack ${component}`, () => packVersions(component, componentManifest)]),
  [`Pack ${name}`, () => packVersions(name, harnessManifest)],
  ...Object.entries(fixed).map(([component, version]) => [`Pack ${component}`, async () => {
    const stage = stagePackage(component);
    const manifest = manifestOf(stage);
    assert.equal(manifest.version, version, `Harness must use the candidate ${component} pin`);
    await pack(stage, manifest);
    if (component === goal) goalArchives[version] = { tarball: `/${goal}/-/${goal}-${version}.tgz`,
      permissionSha256: createHash("sha256").update(readFileSync(join(stage, "src/permission-hold.ts"))).digest("hex") };
  }]),
]);
if (needsRollback) {
  recordPackage(manifestOf(join(inputs, server)), baselineTarball(server));
  const stage = stagePackage(name, join(root, `pack-${baseline[name]}`));
  for (const component of [background, subagents]) {
    const bundled = join(stage, "node_modules", component);
    await unpack(join(root, `${component}-${candidate[component]}.tgz`), bundled);
    writeFileSync(join(bundled, "package.json"), JSON.stringify(componentManifest(manifestOf(bundled), baseline)));
    if (component === background) {
      cpSync(join(inputs, background, "runtime-client/artifacts"), join(bundled, "runtime-client/artifacts"), { recursive: true });
    }
  }
  const manifest = harnessManifest(manifestOf(stage), baseline);
  manifest.bundledDependencies = [background, subagents];
  await pack(stage, manifest);
}
const fetched = [];
const registry = createServer((req, res) => {
  const path = req.url;
  const metadataPackage = path?.slice(1);
  if (Object.hasOwn(candidate, metadataPackage)) {
    const base = `http://127.0.0.1:${registry.address().port}`;
    fetched.push(path);
    res.setHeader("content-type", "application/json");
    res.setHeader("cache-control", "no-store");
    const latest = metadataPackage === name ? readFileSync(join(root, "latest"), "utf8") : candidate[metadataPackage];
    res.end(JSON.stringify({ name: metadataPackage, "dist-tags": { latest }, versions: Object.fromEntries(packages.filter(({ manifest }) => manifest.name === metadataPackage).map(({ manifest, integrity }) => [manifest.version,
      { ...manifest, dist: { integrity, tarball: `${base}/${metadataPackage}/-/${metadataPackage}-${manifest.version}.tgz` } }])) }));
    return;
  }
  const item = packages.find(({ manifest, path: file }) => path === `/${manifest.name}/-/${basename(file)}`);
  if (item) {
    fetched.push(path);
    if (item.manifest.name === server && item.manifest.version === interrupted[server] && existsSync(join(root, "hold-update-tarball"))) {
      res.writeHead(200, { "content-length": item.bytes.length });
      res.write(item.bytes.subarray(0, 8192));
      writeFileSync(join(root, "update-tarball-in-flight"), "open");
    } else res.end(item.bytes);
    return;
  }
  if (Object.hasOwn(candidate, metadataPackage?.split("/")[0])) res.writeHead(404).end();
  else res.writeHead(307, { location: `https://registry.npmjs.org${path}` }).end();
});
await new Promise(resolve => registry.listen(0, "127.0.0.1", resolve));
try {
  const updatesEnv = { ...env, COEXIST_REGISTRY: `http://127.0.0.1:${registry.address().port}`,
    PI_TEST_LIVE_EMBEDDED_ACTIVE: process.env.PI_TEST_LIVE_EMBEDDED_ACTIVE,
    PI_TEST_LIVE_EMBEDDED_SSH: process.env.PI_TEST_LIVE_EMBEDDED_SSH,
    ...(mode === "observation-budget" && { GITHUB_ACTIONS: process.env.GITHUB_ACTIONS,
      PI_TEST_OBSERVATION_TWO_PEERS: process.env.PI_TEST_OBSERVATION_TWO_PEERS,
      PI_TEST_OBSERVATION_SAME_PEERS: process.env.PI_TEST_OBSERVATION_SAME_PEERS }) };
  async function install(directory, initial) {
    const npm = join(directory, "npm");
    mkdirSync(npm, { mode: 0o700 });
    writeFileSync(join(npm, "package.json"), JSON.stringify({ private: true, overrides }));
    console.log(`Install ${initial[name]} into the disposable Pi npm directory`);
    writeFileSync(join(root, "latest"), initial[name]);
    await run("npm", ["install", "--legacy-peer-deps", "--no-fund", "--no-audit", "--prefix", npm, `${name}@${initial[name]}`], cwd,
      { ...provisionEnv, npm_config_registry: updatesEnv.COEXIST_REGISTRY }, 120_000);
    writeFileSync(join(directory, "settings.json"), JSON.stringify({ packages: [`npm:${name}`] }));
  }
  // Store expected artifact integrity alongside the acceptance evidence.
  const integrity = Object.fromEntries(packages.map(({ manifest, integrity }) => [`${manifest.name}@${manifest.version}`, integrity]));
  writeFileSync(join(root, "artifacts.json"), JSON.stringify({ piVersion, baseline, candidate, next, interrupted, overrides, integrity, serverIdentities, goalArchives,
    ...(legacy && { legacyRevision }) }, null, 2));
  if (mode !== "shared-subagent") {
    await install(agent, live || legacy || ["embedded", "ordinary-subagent", "observation", "observation-budget"].includes(mode) ? candidate : baseline);
    writeFileSync(join(root, "latest"), candidate[name]);
  }
  if (needsRollback) {
    const driver = fileURLToPath(new URL("../installed-coexistence.acceptance.mjs", import.meta.url));
    await run(process.execPath, [driver, pi, root, "installed-entry"], workspace, updatesEnv, 180_000);
    assert.ok(fetched.includes(`/${server}/-/${server}-${interrupted[server]}.tgz`), "Pi must fetch the interrupted dependency");
  }
  if (live || legacy || ["embedded", "ordinary-subagent", "observation", "observation-budget", "all"].includes(mode)) {
    const driver = fileURLToPath(new URL("../installed-embedded.acceptance.mjs", import.meta.url));
    await run(process.execPath, [driver, pi, root, mode], workspace, updatesEnv, mode === "observation-budget" ? 240_000 : 180_000);
    assert.equal(json(join(root, "embedded.json")).stage, "done");
    if (live) assert.ok(fetched.includes(`/${server}/-/${server}-${interrupted[server]}.tgz`), "Pi must fetch the interrupted dependency");
  }
  if (mode === "shared-subagent" || mode === "all") {
    const sharedRoot = join(root, "shared-subagent");
    const sharedAgent = join(sharedRoot, "agent");
    mkdirSync(sharedRoot, { mode: 0o700 });
    mkdirSync(sharedAgent, { mode: 0o700 });
    await install(sharedAgent, candidate);
    writeFileSync(join(root, "latest"), next[name]);
    const report = join(root, "shared-subagent.json");
    // The workspace SDK comes from npm ci, independently of the packaged CLI.
    const alternatePi = process.env.SHARED_SUBAGENT_ALTERNATE_PI
      ?? dirname(dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"))));
    await run(process.execPath, ["--import", "tsx", "--test", "packages/pi-better-server/test/runtime-shared-subagent.test.ts"], workspace,
      { ...updatesEnv, SHARED_SUBAGENT_UPDATE_ROOT: sharedRoot, SHARED_SUBAGENT_INSTALLED_PI: pi, SHARED_SUBAGENT_REPORT: report,
        SHARED_SUBAGENT_ALTERNATE_PI: alternatePi,
        SHARED_SUBAGENT_ARTIFACTS: join(root, "artifacts.json"), npm_config_registry: updatesEnv.COEXIST_REGISTRY }, 75_000);
    assert.equal(json(report).status, "passed");
  }
  assert.ok(fetched.includes(`/${name}`), "Pi must check the fixture registry");
} finally {
  writeFileSync(join(root, "registry-requests.json"), JSON.stringify(fetched));
  registry.closeAllConnections();
  await new Promise(resolve => registry.close(resolve));
}
