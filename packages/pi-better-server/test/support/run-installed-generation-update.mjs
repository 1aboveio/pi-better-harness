import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { stageHarnessDependencies } from "../../../../scripts/stage-harness-dependencies.mjs";

const [pi, parent, oldBackground] = process.argv.slice(2);
assert.ok(pi && parent && oldBackground, "Supply installed Pi, an evidence directory, and the installed Background Tasks 0.23.1 directory");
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
const versions = ["0.71.2000", "0.71.2001"];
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
for (const [index, version] of versions.entries()) {
  const stage = join(root, `pack-${version}`);
  cpSync(source, stage, { recursive: true, filter: path => basename(path) !== "node_modules" });
  stageHarnessDependencies({ harnessRoot: stage, ignoreScripts: true });
  const manifestPath = join(stage, "package.json"), manifest = json(manifestPath);
  const background = "pi-better-background-tasks", subagents = "pi-better-subagents";
  manifest.version = version;
  if (index === 0) {
    manifest.dependencies[background] = "0.23.1";
    manifest.dependencies[subagents] = "0.44.1";
    manifest.dependencies["pi-better-server"] = "0.14.1";
    for (const packageName of [background, subagents]) {
      const path = join(stage, "node_modules", packageName, "package.json");
      const inner = json(path);
      inner.version = manifest.dependencies[packageName];
      inner.dependencies["pi-better-server"] = manifest.dependencies["pi-better-server"];
      writeFileSync(path, JSON.stringify(inner));
    }
    cpSync(join(oldBackground, "runtime-client/artifacts"), join(stage, "node_modules", background, "runtime-client/artifacts"), { recursive: true });
  }
  writeFileSync(manifestPath, JSON.stringify(manifest));
  await run("npm", ["pack", "--ignore-scripts", "--pack-destination", root], stage, env);
  const path = join(root, `${name}-${version}.tgz`);
  const bytes = readFileSync(path);
  packages.push({ manifest, path, bytes, integrity: `sha512-${createHash("sha512").update(bytes).digest("base64")}` });
}
await run("npm", ["install", "--legacy-peer-deps", "--no-fund", "--no-audit", "--prefix", join(agent, "npm"), packages[0].path], cwd, env);
writeFileSync(join(agent, "settings.json"), JSON.stringify({ packages: [`npm:${name}`] }));
const fetched = [];
const registry = createServer((req, res) => {
  const path = req.url;
  if (path === `/${name}`) {
    const base = `http://127.0.0.1:${registry.address().port}`;
    fetched.push(path);
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ name, "dist-tags": { latest: versions[1] }, versions: Object.fromEntries(packages.map(({ manifest, integrity }) => [manifest.version,
      { ...manifest, dist: { integrity, tarball: `${base}/${name}/-/${name}-${manifest.version}.tgz` } }])) }));
    return;
  }
  const item = packages.find(({ path: file }) => path === `/${name}/-/${basename(file)}`);
  if (item) { fetched.push(path); res.end(item.bytes); return; }
  res.writeHead(307, { location: `https://registry.npmjs.org${path}` }).end();
});
await new Promise(resolve => registry.listen(0, "127.0.0.1", resolve));
try {
  const driver = fileURLToPath(new URL("../installed-coexistence.acceptance.mjs", import.meta.url));
  await run(process.execPath, [driver, pi, root, "installed-entry"], resolve(source, "../.."),
    { ...env, COEXIST_REGISTRY: `http://127.0.0.1:${registry.address().port}` }, 57_000);
  const locked = json(join(agent, "npm", "package-lock.json")).packages[`node_modules/${name}`];
  assert.ok(fetched.includes(`/${name}`), "Pi must check the fixture registry");
  assert.equal(locked.version, versions[1]);
  assert.equal(locked.integrity, packages[1].integrity);
  assert.match(locked.resolved, /^http:\/\/127\.0\.0\.1:\d+\/pi-better-harness\//);
} finally {
  writeFileSync(join(root, "registry-requests.json"), JSON.stringify(fetched));
  registry.closeAllConnections();
  await new Promise(resolve => registry.close(resolve));
}
