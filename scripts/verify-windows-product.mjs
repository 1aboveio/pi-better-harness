import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { release, userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

assert.equal(process.platform + "-" + process.arch, "win32-x64");
const { homedir, username } = userInfo();
assert.ok(["pi product test", "piwintest"].includes(username.toLowerCase()), "Expected a disposable ordinary test account");
assert.doesNotMatch(execFileSync("whoami.exe", ["/groups", "/fo", "csv"], { encoding: "utf8" }), /S-1-5-32-544/);
const registry = process.argv[2] === "--registry";
const sandboxBaseline = process.argv.includes("--sandbox-baseline");
let candidates;
if (registry) {
  assert.match(process.argv[3] ?? "", /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/, "Expected a published Harness version");
  candidates = ["pi-better-harness@" + process.argv[3]];
} else {
  const packs = resolve(process.argv[2]);
  candidates = readdirSync(packs).filter(name => name.endsWith(".tgz")).map(name => join(packs, name));
  assert.equal(candidates.length, 4);
  if (sandboxBaseline) {
    for (const file of candidates) console.log("Candidate SHA-256", createHash("sha256").update(readFileSync(file)).digest("hex"), file);
  }
}
const ancestor = process.argv.includes("--corporate-profile") ? join(homedir, "managed-policy-fixture") : homedir;
const root = mkdtempSync(join(ancestor, "Windows managed tools "));
const approvedCache = process.argv.includes("--corporate-profile") ? readFileSync("corporate-cache.txt", "utf8") : undefined;
const packages = approvedCache ? mkdtempSync(join(dirname(approvedCache), "packages-")) : root;
const install = join(packages, "npm install");
mkdirSync(install);
const npm = join(dirname(process.execPath), "node_modules/npm/bin/npm-cli.js");
const local = join(homedir, "AppData/Local"), temp = join(local, "Temp");
const redirectedLocal = approvedCache && join(dirname(approvedCache), "LocalAppData");
const defaultCache = redirectedLocal && join(redirectedLocal, "PiBetter", "managed-runtime");
mkdirSync(temp, { recursive: true });
const env = { ...process.env, USERPROFILE: homedir, LOCALAPPDATA: redirectedLocal || local, APPDATA: join(homedir, "AppData/Roaming"),
  TEMP: temp, TMP: temp, npm_config_cache: join(local, "npm-cache") };
delete env.PI_SERVER_RUNTIME_ROOT;
const sdk = ["@earendil-works/pi-coding-agent@1.7.0", "@earendil-works/pi-ai@1.7.0", "@earendil-works/pi-tui@1.7.0"];
function npmRun(directory, args) {
  console.log("Running npm", args[0], "in", directory);
  const cachePolicy = registry ? "--prefer-online" : "--prefer-offline";
  execFileSync(process.execPath, [npm, ...args, "--save-exact", cachePolicy, "--no-audit", "--no-fund"], {
    cwd: directory, env, stdio: "inherit", windowsHide: true, timeout: 420000,
  });
}
// Run the detached bootstrap and its SDK CLI against the same npm installation.
function verifyBootstrap(directory) {
  for (const path of [
    "scripts/smoke-subagent-bootstrap.mjs", "scripts/fixtures/subagent-console.mjs",
    "scripts/fixtures/subagent-console.ps1", "packages/pi-better-server/package.json",
    "packages/pi-better-server/test/support/subagent-offline-model.ts",
  ]) {
    const dest = join(directory, path);
    mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(fileURLToPath(new URL("../" + path, import.meta.url)), dest);
  }
  execFileSync(process.execPath, ["--import", "tsx", "scripts/smoke-subagent-bootstrap.mjs", directory, "--check-windows"], {
    cwd: directory, env, stdio: "inherit", windowsHide: true, timeout: 180000,
  });
}
function verify(directory, mode = "fresh") {
  const fixtures = [
    ["./fixtures/windows-public-tools.mjs", "windows-public-tools.mjs"],
    ["./fixtures/subagent-console.ps1", "subagent-console.ps1"],
    ["../packages/pi-better-server/test/support/subagent-offline-model.ts", "subagent-offline-model.mts"],
  ];
  for (const [source, name] of fixtures) {
    copyFileSync(fileURLToPath(new URL(source, import.meta.url)), join(directory, name));
  }
  const flags = process.argv.includes("--batch-session") ? ["--batch-session"] : [];
  if (sandboxBaseline) flags.push("--sandbox-baseline");
  if (mode !== "fresh") flags.push("--recover");
  if (mode === "switch-cache") flags.push("--switch-cache");
  if (mode === "fallback") flags.push("--check-fallback");
  let launchEnv = env;
  if (mode === "fallback") launchEnv = { ...env, PI_SERVER_RUNTIME_ROOT: join(ancestor, "rejected-cache") };
  else if (mode !== "fresh" && approvedCache) launchEnv = { ...env, LOCALAPPDATA: ancestor, PI_SERVER_RUNTIME_ROOT: approvedCache };
  execFileSync(process.execPath, ["--import", "tsx", "windows-public-tools.mjs", root, ...flags], {
    cwd: directory, env: launchEnv, stdio: "inherit", windowsHide: true, timeout: 840000,
  });
}
function verifyDirect(directory, entry, backgroundEntry) {
  for (const path of ["scripts/smoke-direct-subagents.mjs", "packages/pi-better-server/package.json", "packages/pi-better-server/test/support/subagent-offline-model.ts"]) {
    const dest = join(directory, path);
    mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(fileURLToPath(new URL("../" + path, import.meta.url)), dest);
  }
  execFileSync(process.execPath, ["--import", "tsx", "scripts/smoke-direct-subagents.mjs", entry, backgroundEntry], {
    cwd: directory, env, stdio: "inherit", windowsHide: true, timeout: 180000,
  });
}
function verifyDirectBackground(directory, entries, autoCache) {
  const fixture = "direct-background-tools.mjs";
  copyFileSync(fileURLToPath(new URL(`./fixtures/${fixture}`, import.meta.url)), join(directory, fixture));
  execFileSync(process.execPath, [fixture, ...entries], {
    cwd: directory, env: { ...env, ...(autoCache && { PI_TEST_BACKGROUND_AUTO_CACHE: autoCache }) },
    stdio: "inherit", windowsHide: true, timeout: 240000,
  });
}
try {
  npmRun(install, ["install", ...candidates, ...sdk]);
  if (process.argv.includes("--direct-only")) {
    verifyDirect(install, "node_modules/pi-better-harness/extensions/subagents/index.ts", "node_modules/pi-better-harness/extensions/background-tasks/index.ts");
    verifyDirectBackground(install, ["background-tasks", "sandbox", "subagents"].map(name => `node_modules/pi-better-harness/extensions/${name}/index.ts`));
    const standalone = join(root, "standalone");
    mkdirSync(standalone);
    const standalonePacks = candidates.filter(path => /pi-better-(?:server|subagents|background-tasks)-[^/\\]+\.tgz$/.test(path));
    assert.equal(standalonePacks.length, 3);
    npmRun(standalone, ["install", ...standalonePacks, ...sdk]);
    verifyDirect(standalone, "node_modules/pi-better-subagents/index.ts", "node_modules/pi-better-background-tasks/src/index.ts");
    verifyDirectBackground(standalone, ["node_modules/pi-better-background-tasks/src/index.ts"]);
  } else {
    if (defaultCache) assert.equal(existsSync(defaultCache), false, "npm installation selected a runtime cache");
    const manifest = join(install, "node_modules/pi-better-harness/package.json");
    const harness = JSON.parse(readFileSync(manifest));
    const installed = createRequire(manifest);
    if (registry) assert.equal(harness.version, process.argv[3]);
    console.log("Installed Harness", harness.version, "as", username, homedir, "on", release(), "from", candidates);
    for (const name of ["pi-better-subagents", "pi-better-background-tasks", "pi-better-server"]) {
      const dependency = JSON.parse(readFileSync(installed.resolve(name + "/package.json")));
      assert.equal(dependency.version, harness.dependencies[name]);
      console.log(name, dependency.version);
    }
    if (sandboxBaseline) {
      const pi = JSON.parse(readFileSync(join(install, "node_modules/@earendil-works/pi-coding-agent/package.json")));
      console.log("Host Node", process.version, process.arch, "Pi", pi.version);
      verify(install);
    } else {
      if (!process.argv.includes("--batch-session")) verifyBootstrap(install);
      verify(install);
      if (defaultCache) {
        assert.ok(readdirSync(join(defaultCache, "releases")).length, "first launch did not populate the default cache");
        verifyDirectBackground(install, ["node_modules/pi-better-harness/extensions/background-tasks/index.ts"], defaultCache);
        verify(install, "fallback");
        assert.equal(existsSync(join(approvedCache, "releases")), false);
        verify(install, "switch-cache");
        assert.ok(readdirSync(join(approvedCache, "releases")).length, "cold start did not populate the override cache");
      }
      const reinstall = join(packages, "clean reinstall");
      mkdirSync(reinstall);
      npmRun(reinstall, ["install", ...candidates, ...sdk]);
      verify(reinstall, "offline");

      const upgrade = join(packages, "registry upgrade");
      mkdirSync(upgrade);
      npmRun(upgrade, ["install", "pi-better-harness@0.63.6", ...sdk]);
      npmRun(upgrade, ["install", ...candidates]);
      verify(upgrade, "offline");
    }
  }
} catch (error) {
  console.error("Installed-package acceptance failed", error);
  throw error;
} finally {
  // The service releases its logs and SQLite handles after the idle timeout.
  rmSync(root, { recursive: true, force: true, maxRetries: 15, retryDelay: 350 });
  if (packages !== root) rmSync(packages, { recursive: true, force: true, maxRetries: 15, retryDelay: 350 });
}
