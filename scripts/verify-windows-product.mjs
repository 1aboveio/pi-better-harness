import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { release, userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

assert.equal(process.platform + "-" + process.arch, "win32-x64");
const { homedir, username } = userInfo();
assert.ok(["pi product test", "piwintest"].includes(username.toLowerCase()), "Expected a disposable ordinary test account");
assert.doesNotMatch(execFileSync("whoami.exe", ["/groups", "/fo", "csv"], { encoding: "utf8" }), /S-1-5-32-544/);
const packs = resolve(process.argv[2]);
const tarballs = readdirSync(packs).filter(name => name.endsWith(".tgz")).map(name => join(packs, name));
assert.equal(tarballs.length, 4);
const root = mkdtempSync(join(homedir, "Windows managed tools "));
const install = join(root, "npm install");
mkdirSync(install);
const npm = join(dirname(process.execPath), "node_modules/npm/bin/npm-cli.js");
const local = join(homedir, "AppData/Local"), temp = join(local, "Temp");
mkdirSync(temp, { recursive: true });
const env = { ...process.env, USERPROFILE: homedir, LOCALAPPDATA: local, APPDATA: join(homedir, "AppData/Roaming"),
  TEMP: temp, TMP: temp, npm_config_cache: join(local, "npm-cache") };
const sdk = ["@earendil-works/pi-coding-agent@1.7.0", "@earendil-works/pi-ai@1.7.0", "@earendil-works/pi-tui@1.7.0"];
function npmRun(directory, args) {
  console.log("Running npm", args[0], "in", directory);
  execFileSync(process.execPath, [npm, ...args, "--save-exact", "--prefer-offline", "--no-audit", "--no-fund"], {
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
function verify(directory, recover = false) {
  const fixtures = [
    ["./fixtures/windows-public-tools.mjs", "windows-public-tools.mjs"],
    ["./fixtures/subagent-console.ps1", "subagent-console.ps1"],
    ["../packages/pi-better-server/test/support/subagent-offline-model.ts", "subagent-offline-model.mts"],
  ];
  for (const [source, name] of fixtures) {
    copyFileSync(fileURLToPath(new URL(source, import.meta.url)), join(directory, name));
  }
  const flags = process.argv.includes("--batch-session") ? ["--batch-session"] : [];
  if (recover) flags.push("--recover");
  execFileSync(process.execPath, ["--import", "tsx", "windows-public-tools.mjs", root, ...flags], {
    cwd: directory, env, stdio: "inherit", windowsHide: true, timeout: 840000,
  });
}
try {
  npmRun(install, ["install", ...tarballs, ...sdk]);
  const metadata = name => JSON.parse(readFileSync(join(install, "node_modules", name, "package.json")));
  console.log("Installed as", username, homedir, "on", release(),
    tarballs.map(name => name.slice(packs.length + 1)));
  const harness = metadata("pi-better-harness");
  for (const name of ["pi-better-subagents", "pi-better-background-tasks", "pi-better-server"]) {
    assert.equal(metadata(name).version, harness.dependencies[name]);
  }
  if (!process.argv.includes("--batch-session")) verifyBootstrap(install);
  verify(install);
  const reinstall = join(root, "clean reinstall");
  mkdirSync(reinstall);
  npmRun(reinstall, ["install", ...tarballs, ...sdk]);
  verify(reinstall, true);

  const upgrade = join(root, "registry upgrade");
  mkdirSync(upgrade);
  npmRun(upgrade, ["install", "pi-better-harness@0.63.6", ...sdk]);
  npmRun(upgrade, ["install", ...tarballs]);
  verify(upgrade, true);
} catch (error) {
  console.error("Installed-package acceptance failed", error);
  throw error;
} finally {
  // The service releases its logs and SQLite handles after the idle timeout.
  rmSync(root, { recursive: true, force: true, maxRetries: 15, retryDelay: 350 });
}
