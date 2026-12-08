import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { stageHarnessDependencies } from "../../../../scripts/stage-harness-dependencies.mjs";

const [pi, parent, oldBackground, currentModules] = process.argv.slice(2);
assert.ok(pi && parent && oldBackground && currentModules, "Supply installed Pi, an evidence directory, installed Background Tasks 0.23.1 and installed Harness B npm modules");
const root = mkdtempSync(join(realpathSync(parent), "wave0-update-"));
for (const name of ["agent", "home", "project", "tmp"]) mkdirSync(join(root, name), { mode: 0o700 });
console.log(root);
const agent = join(root, "agent"), cwd = join(root, "project");
const env = { PATH: process.env.PATH, HOME: join(root, "home"), LC_ALL: "C", PI_CODING_AGENT_DIR: agent,
  TMPDIR: join(root, "tmp"), npm_config_cache: join(root, "../npm"), npm_config_ignore_scripts: "true",
  npm_config_prefer_offline: "true", npm_config_fetch_retries: "0", npm_config_fetch_timeout: "8000" };
process.env.npm_config_cache = env.npm_config_cache;
process.env.TMPDIR = env.TMPDIR;
const source = fileURLToPath(new URL("../../../pi-better-harness/", import.meta.url));
const name = "pi-better-harness";
const versions = ["0.71.2000", "0.71.2001", "0.71.2002", "0.71.2003"];
const server = "pi-better-server", interruptedServer = "0.14.2003";
const json = path => JSON.parse(readFileSync(path, "utf8"));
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
const packages = [];
async function pack(stage, manifest) {
  writeFileSync(join(stage, "package.json"), JSON.stringify(manifest));
  // npm pack caches the tarball, even for a freshly built local directory.
  await run("npm", ["pack", "--quiet", "--ignore-scripts", "--pack-destination", root], stage, { ...env, npm_config_cache: join(root, "pack-cache") });
  const path = join(root, `${manifest.name}-${manifest.version}.tgz`);
  const bytes = readFileSync(path);
  packages.push({ manifest, path, bytes, integrity: `sha512-${createHash("sha512").update(bytes).digest("base64")}` });
}
for (const version of ["0.14.2", "0.14.2002", interruptedServer]) {
  const stage = join(root, `pack-server-${version}`);
  cpSync(join(currentModules, server), stage, { recursive: true });
  const serverSource = join(stage, "src/version.ts");
  writeFileSync(serverSource, readFileSync(serverSource, "utf8").replace('"0.14.2"', JSON.stringify(version)));
  const manifest = { ...json(join(stage, "package.json")), version };
  // npm may otherwise use the tarball by integrity without making a request.
  if (version === interruptedServer) manifest.coexistenceFixture = randomUUID();
  await pack(stage, manifest);
}
for (const [index, version] of versions.entries()) {
  const stage = join(root, `pack-${version}`);
  cpSync(source, stage, { recursive: true, filter: path => basename(path) !== "node_modules" });
  stageHarnessDependencies({ harnessRoot: stage, ignoreScripts: true });
  const manifestPath = join(stage, "package.json"), manifest = json(manifestPath);
  const background = "pi-better-background-tasks", subagents = "pi-better-subagents";
  manifest.version = version;
  if (index !== 1) {
    manifest.dependencies[background] = index === 0 ? "0.23.1" : `0.23.${2000 + index}`;
    manifest.dependencies[subagents] = index === 0 ? "0.44.1" : `0.44.${2000 + index}`;
    manifest.dependencies[server] = index === 0 ? "0.14.1" : `0.14.${2000 + index}`;
    for (const packageName of [background, subagents]) {
      const path = join(stage, "node_modules", packageName, "package.json");
      const inner = json(path);
      inner.version = manifest.dependencies[packageName];
      inner.dependencies[server] = manifest.dependencies[server];
      writeFileSync(path, JSON.stringify(inner));
    }
  }
  const artifacts = join(stage, "node_modules", background, "runtime-client/artifacts");
  cpSync(join(index === 0 ? oldBackground : join(currentModules, name, "node_modules", background), "runtime-client/artifacts"), artifacts, { recursive: true });
  await pack(stage, manifest);
}
const seed = packages.find(({ manifest }) => manifest.name === name && manifest.version === versions[0]);
await run("npm", ["install", "--legacy-peer-deps", "--no-fund", "--no-audit", "--prefix", join(agent, "npm"), seed.path], cwd, env);
writeFileSync(join(agent, "settings.json"), JSON.stringify({ packages: [`npm:${name}`] }));
const fetched = [];
const registry = createServer((req, res) => {
  const path = req.url;
  if (path === `/${name}` || path === `/${server}`) {
    const base = `http://127.0.0.1:${registry.address().port}`;
    fetched.push(path);
    res.setHeader("content-type", "application/json");
    res.setHeader("cache-control", "no-store");
    const packageName = path.slice(1);
    const latest = packageName === server ? interruptedServer : readFileSync(join(root, "latest"), "utf8");
    res.end(JSON.stringify({ name: packageName, "dist-tags": { latest }, versions: Object.fromEntries(packages.filter(({ manifest }) => manifest.name === packageName).map(({ manifest, integrity }) => [manifest.version,
      { ...manifest, dist: { integrity, tarball: `${base}/${packageName}/-/${packageName}-${manifest.version}.tgz` } }])) }));
    return;
  }
  const item = packages.find(({ manifest, path: file }) => path === `/${manifest.name}/-/${basename(file)}`);
  if (item) {
    fetched.push(path);
    if (item.manifest.version === interruptedServer && existsSync(join(root, "hold-update-tarball"))) {
      res.writeHead(200, { "content-length": item.bytes.length });
      res.write(item.bytes.subarray(0, 8192));
      writeFileSync(join(root, "update-tarball-in-flight"), "open");
    } else res.end(item.bytes);
    return;
  }
  res.writeHead(307, { location: `https://registry.npmjs.org${path}` }).end();
});
await new Promise(resolve => registry.listen(0, "127.0.0.1", resolve));
try {
  writeFileSync(join(root, "latest"), versions[1]);
  // Store expected artifact integrity alongside the acceptance evidence.
  writeFileSync(join(root, "artifacts.json"), JSON.stringify(Object.fromEntries(packages.map(({ manifest, integrity }) => [manifest.version, integrity]))));
  const driver = fileURLToPath(new URL("../installed-coexistence.acceptance.mjs", import.meta.url));
  await run(process.execPath, [driver, pi, root, "installed-entry"], resolve(source, "../.."),
    { ...env, COEXIST_REGISTRY: `http://127.0.0.1:${registry.address().port}` }, 110_000);
  assert.ok(fetched.includes(`/${name}`), "Pi must check the fixture registry");
  assert.ok(fetched.includes(`/${server}/-/${server}-${interruptedServer}.tgz`), "Pi must fetch the interrupted dependency");
} finally {
  writeFileSync(join(root, "registry-requests.json"), JSON.stringify(fetched));
  registry.closeAllConnections();
  await new Promise(resolve => registry.close(resolve));
}
