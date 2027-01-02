import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { DefaultPackageManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { checkRuntimeInventory, discoverRuntimeEntries } from "./performance/runtime-inventory.mjs";
import { requireRuntimeJob, validateRuntimeReport } from "./performance/runtime-report.mjs";

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "runtime-pr-fixture-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function packageExtensions(root, workspace) {
  const manager = new DefaultPackageManager({ cwd: root, agentDir: root });
  const resources = Object.fromEntries(["extensions", "skills", "prompts", "themes"].map(kind => [kind, new Map()]));
  manager.collectPackageResources(workspace, resources, undefined, {});
  return [...resources.extensions.keys()].sort();
}

test("new workspace extension and worker must be named before inventory can pass", t => {
  const root = fixture(t);
  const workspace = join(root, "packages", "fixture");
  mkdirSync(workspace, { recursive: true });
  writeFileSync(join(root, "package.json"), JSON.stringify({ workspaces: ["packages/*"] }));
  writeFileSync(join(workspace, "package.json"), JSON.stringify({ name: "fixture", pi: { extensions: ["lifecycle.ts"] } }));
  writeFileSync(join(workspace, "lifecycle.ts"), `
    import { Worker as Thread } from "node:worker_threads";
    import * as children from "node:child_process";
    import { fileURLToPath } from "node:url";
    const child = new URL(
      "./child.mjs", import.meta.url,
    );
    export default () => {
      new Thread(
        new URL("./job.mjs", import.meta.url),
      );
      children.fork(
        fileURLToPath(child), [],
      );
    };
    // new Worker(new URL("./comment.mjs", import.meta.url));
  `);
  writeFileSync(join(workspace, "job.mjs"), 'export {};\n');
  writeFileSync(join(workspace, "child.mjs"), 'export {};\n');
  const manifest = { cases: [{ id: "lifecycle" }], coveredEntries: {}, exemptions: [] };
  assert.throws(() => checkRuntimeInventory(root, manifest), {
    message: /Uncovered runtime entry: extension:packages\/fixture\/lifecycle\.ts\nUncovered runtime entry: worker:packages\/fixture\/child\.mjs\nUncovered runtime entry: worker:packages\/fixture\/job\.mjs/,
  });
  manifest.coveredEntries.lifecycle = ["extension:packages/fixture/lifecycle.ts", "worker:packages/fixture/child.mjs", "worker:packages/fixture/job.mjs"];
  assert.deepEqual(checkRuntimeInventory(root, manifest), { discovered: 3, covered: 3 });
});

for (const { name, path, declaration, entry, launch } of [
  { name: "bin", path: "scripts/cli.mjs", declaration: { bin: "./scripts/cli.mjs" },
    entry: "bin:fixture:fixture:packages/fixture/scripts/cli.mjs",
    launch: 'import { Worker } from "node:worker_threads"; new Worker(new URL("../index-job.mjs", import.meta.url));' },
  { name: "extension", path: "generated/ext.mjs", declaration: { pi: { extensions: ["./generated/ext.mjs"] } },
    entry: "extension:packages/fixture/generated/ext.mjs",
    launch: 'import { fork } from "node:child_process"; fork(\nnew URL("../index-job.mjs", import.meta.url));' },
]) test(`declared ${name} exposes workers even in a skipped directory`, t => {
  const root = fixture(t);
  const workspace = join(root, "packages", "fixture");
  mkdirSync(join(workspace, path, ".."), { recursive: true });
  mkdirSync(join(workspace, "scripts"), { recursive: true });
  writeFileSync(join(root, "package.json"), JSON.stringify({ workspaces: ["packages/*"] }));
  writeFileSync(join(workspace, "package.json"), JSON.stringify({ name: "fixture", ...declaration }));
  writeFileSync(join(workspace, path), launch);
  writeFileSync(join(workspace, "index-job.mjs"), "export {};\n");
  writeFileSync(join(workspace, "scripts", "build.mjs"), 'new Worker(new URL("./build-job.mjs", import.meta.url));\n');
  const manifest = { cases: [{ id: "launcher" }], coveredEntries: { launcher: [entry] }, exemptions: [] };
  const worker = "worker:packages/fixture/index-job.mjs";
  assert.throws(() => checkRuntimeInventory(root, manifest), { message: `Uncovered runtime entry: ${worker}` });
  manifest.coveredEntries.launcher.push(worker);
  assert.deepEqual(checkRuntimeInventory(root, manifest), { discovered: 2, covered: 2 });
});

for (const { name, path, declaration, entry, launch } of [
  { name: "string bin", path: "scripts/cli", declaration: { bin: "./scripts/cli" },
    entry: "bin:fixture:fixture:packages/fixture/scripts/cli",
    launch: '#!/usr/bin/env node\nimport { Worker } from "node:worker_threads"; new Worker(new URL("../index-job.mjs", import.meta.url));' },
  { name: "mapped bin", path: "scripts/cli.launch", declaration: { bin: { launch: "./scripts/cli.launch" } },
    entry: "bin:fixture:launch:packages/fixture/scripts/cli.launch",
    launch: '#!/usr/bin/env -S node --no-warnings\nimport { fork } from "node:child_process"; fork(\nnew URL("../index-job.mjs", import.meta.url));' },
  { name: "extension", path: "generated/ext", declaration: { pi: { extensions: ["./generated/ext"] } },
    entry: "extension:packages/fixture/generated/ext",
    launch: 'import { Worker } from "node:worker_threads"; new Worker(new URL("../index-job.mjs", import.meta.url));' },
]) test(`declared ${name} exposes workers without a recognized suffix`, t => {
  const root = fixture(t);
  const workspace = join(root, "packages", "fixture");
  mkdirSync(join(workspace, path, ".."), { recursive: true });
  writeFileSync(join(root, "package.json"), JSON.stringify({ workspaces: ["packages/*"] }));
  writeFileSync(join(workspace, "package.json"), JSON.stringify({ name: "fixture", type: "module", ...declaration }));
  writeFileSync(join(workspace, path), launch, { mode: 0o755 });
  writeFileSync(join(workspace, "index-job.mjs"), "export {};\n");
  const manifest = { cases: [{ id: "launcher" }], coveredEntries: { launcher: [entry] }, exemptions: [] };
  assert.throws(() => checkRuntimeInventory(root, manifest), { message: "Uncovered runtime entry: worker:packages/fixture/index-job.mjs" });
  manifest.coveredEntries.launcher.push("worker:packages/fixture/index-job.mjs");
  assert.deepEqual(checkRuntimeInventory(root, manifest), { discovered: 2, covered: 2 });
});

test("declared launcher inspection keeps non-Node bins and rejects checkout escapes", { skip: process.platform === "win32" }, t => {
  const parent = fixture(t);
  const root = join(parent, "repo");
  const workspace = join(root, "packages", "fixture");
  mkdirSync(workspace, { recursive: true });
  writeFileSync(join(root, "package.json"), JSON.stringify({ workspaces: ["packages/*"] }));
  writeFileSync(join(workspace, "package.json"), JSON.stringify({ name: "fixture", bin: "./cli" }));
  writeFileSync(join(workspace, "cli"), '#!/bin/sh\ncase "$1" in fork) exit 0;; esac\n');
  assert.deepEqual(discoverRuntimeEntries(root), ["bin:fixture:fixture:packages/fixture/cli"]);
  rmSync(join(workspace, "cli"));
  writeFileSync(join(parent, "outside"), '#!/usr/bin/env node\nconsole.log("outside");\n');
  symlinkSync(join(parent, "outside"), join(workspace, "cli"));
  assert.throws(() => discoverRuntimeEntries(root), /Declared runtime entry is missing or not a file inside the checkout: packages\/fixture\/cli/);
});

for (const [kind, extensions, files] of [
  ["exact file", ["./generated/extensions/main.ts"], ["main.ts"]],
  ["directory", ["./generated/extensions"], ["main.ts", "nested/index.ts", "omit.ts", "restore.ts"]],
  ["glob and overrides", ["./generated/extensions/**/*.ts", "!{omit,restore}.ts", "+generated/extensions/restore.ts", "-generated/extensions/nested/index.ts"], ["main.ts", "restore.ts"]],
]) test(`Pi extension inventory resolves ${kind} and checks its direct workers`, t => {
  const root = realpathSync(fixture(t));
  const workspace = join(root, "packages", "fixture");
  const dir = join(workspace, "generated", "extensions");
  mkdirSync(join(dir, "nested"), { recursive: true });
  writeFileSync(join(root, "package.json"), JSON.stringify({ workspaces: ["packages/*"] }));
  writeFileSync(join(workspace, "package.json"), JSON.stringify({ name: "fixture", pi: { extensions } }));
  writeFileSync(join(dir, "main.ts"), `
    import { Worker } from "node:worker_threads";
    throw new Error("The inventory must never execute an extension");
    new Worker(new URL("../../index-job.mjs", import.meta.url));
  `);
  writeFileSync(join(workspace, "index-job.mjs"), "export {};\n");
  for (const file of ["nested/index.ts", "omit.ts", "restore.ts", ".hidden.ts", "readme.md"]) {
    writeFileSync(join(dir, file), "export {};\n");
  }
  assert.deepEqual(packageExtensions(root, workspace), files.map(file => join(dir, file)).sort());
  const entries = files.map(file => `extension:packages/fixture/generated/extensions/${file}`).sort();
  const worker = "worker:packages/fixture/index-job.mjs";
  const manifest = { cases: [{ id: "launcher" }], coveredEntries: { launcher: [] }, exemptions: [] };
  assert.throws(() => checkRuntimeInventory(root, manifest), { message: [...entries, worker].map(entry => `Uncovered runtime entry: ${entry}`).join("\n") });
  manifest.coveredEntries.launcher.push(...entries);
  assert.throws(() => checkRuntimeInventory(root, manifest), { message: `Uncovered runtime entry: ${worker}` });
  manifest.coveredEntries.launcher.push(worker);
  assert.deepEqual(checkRuntimeInventory(root, manifest), { discovered: entries.length + 1, covered: entries.length + 1 });
  manifest.coveredEntries.launcher.push("extension:packages/fixture/generated/extensions/.hidden.ts");
  assert.throws(() => checkRuntimeInventory(root, manifest), { message: "Stale runtime entry: extension:packages/fixture/generated/extensions/.hidden.ts" });
});

test("Pi convention extensions and their workers require coverage unless the manifest disables convention discovery", t => {
  const root = realpathSync(fixture(t));
  const workspace = join(root, "extras", "fixture");
  const dir = join(workspace, "extensions");
  mkdirSync(join(dir, "generated"), { recursive: true });
  writeFileSync(join(root, "package.json"), JSON.stringify({ workspaces: ["extras/*"] }));
  const pkg = { name: "fixture", keywords: ["pi-package"] };
  const writeManifest = manifest => writeFileSync(join(workspace, "package.json"), JSON.stringify(manifest));
  writeManifest(pkg);
  writeFileSync(join(dir, "demo.ts"), 'throw new Error("inventory executed the extension");');
  writeFileSync(join(dir, "generated", "index.ts"), 'new Worker(new URL("../task.mjs", import.meta.url));');
  writeFileSync(join(dir, "task.mjs"), "export {};");
  writeFileSync(join(dir, "ignored.ts"), "export {};");
  writeFileSync(join(dir, ".gitignore"), "ignored.ts\n");
  assert.deepEqual(packageExtensions(root, workspace), [join(dir, "demo.ts"), join(dir, "generated", "index.ts")]);
  const extensions = ["extension:extras/fixture/extensions/demo.ts", "extension:extras/fixture/extensions/generated/index.ts"];
  const worker = "worker:extras/fixture/extensions/task.mjs";
  const manifest = { cases: [{ id: "launcher" }], coveredEntries: { launcher: [] }, exemptions: [] };
  assert.throws(() => checkRuntimeInventory(root, manifest), { message: [...extensions, worker].map(entry => `Uncovered runtime entry: ${entry}`).join("\n") });
  manifest.coveredEntries.launcher.push(...extensions, worker);
  assert.deepEqual(checkRuntimeInventory(root, manifest), { discovered: 3, covered: 3 });
  for (const pi of [{}, { extensions: [] }, { extensions: ["!*.ts"] }]) {
    writeManifest({ ...pkg, pi });
    assert.deepEqual(packageExtensions(root, workspace), []);
    assert.deepEqual(discoverRuntimeEntries(root), []);
    assert.throws(() => checkRuntimeInventory(root, manifest), { message: [...extensions, worker].map(entry => `Stale runtime entry: ${entry}`).join("\n") });
  }
});

test("trusted project extension inventory uses tracked files and checks direct workers", async t => {
  const root = realpathSync(fixture(t));
  const put = (path, text) => {
    mkdirSync(join(root, path, ".."), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  put("package.json", '{"workspaces":[]}');
  put(".gitignore", ".pi/\n");
  const nested = ".pi/extensions/nested";
  const files = [".pi/extensions/demo.ts", `${nested}/entry.ts`, "extras/explicit.mjs", "extras/package/run.ts"];
  put(files[0], 'throw new Error("inventory executed the extension");');
  put(`${nested}/package.json`, '{"pi":{"extensions":["entry.ts"]}}');
  put(files[1], 'new Worker(\nnew URL("./task.mjs", import.meta.url));');
  put(`${nested}/task.mjs`, "export {};");
  put(files[2], "export {};");
  put(files[3], "export {};");
  put("extras/package/package.json", '{"pi":{"extensions":["run.ts"]}}');
  put("extras/dir/index.ts", "export {};");
  put(".pi/extensions/disabled.ts", "export {};");
  put(".pi/extensions/ignored.ts", "export {};");
  put(".pi/extensions/.ignore", "ignored.ts\n");
  put(".pi/settings.json", JSON.stringify({ extensions: ["../extras/explicit.mjs", "../extras/dir", "-extensions/disabled.ts"],
    packages: ["./../extras/package"] }));
  files.push("extras/dir/index.ts");
  const agentDir = join(root, "private-agent");
  const manager = new DefaultPackageManager({ cwd: root, agentDir,
    settingsManager: SettingsManager.create(root, agentDir, { projectTrusted: true }) });
  const pi = await manager.resolve();
  assert.deepEqual(pi.extensions.filter(entry => entry.enabled && entry.metadata.scope === "project")
    .map(entry => entry.path.slice(root.length + 1).replaceAll("\\", "/")).sort(), files.sort());
  const expected = [...files.map(path => `extension:${path}`), `worker:${nested}/task.mjs`];
  const manifest = { cases: [{ id: "project" }], coveredEntries: {}, exemptions: [] };
  const assertCoverage = () => {
    assert.throws(() => checkRuntimeInventory(root, manifest), { message: expected.map(entry => `Uncovered runtime entry: ${entry}`).join("\n") });
    assert.deepEqual(checkRuntimeInventory(root, { ...manifest, coveredEntries: { project: expected } }), { discovered: 6, covered: 6 });
  };
  assertCoverage(); // Exported source trees and temporary fixtures can lack Git metadata.
  execFileSync("git", ["init", "-q", "--template="], { cwd: root });
  assert.deepEqual(discoverRuntimeEntries(root), []);
  execFileSync("git", ["add", "-f", "--", ".pi", "extras", "package.json", ".gitignore"], { cwd: root });
  put(".pi/extensions/index.ts", 'new Worker("untracked");');
  put(".pi/extensions/.gitignore", "demo.ts\n");
  put(".pi/extensions/personal.ts", "export {};");
  assertCoverage();
  put(".pi/settings.json", '{"extensions":["../../external.ts"]}');
  assert.throws(() => discoverRuntimeEntries(root), /inside the checkout: \.\.\/\.\.\/external\.ts/);
});

test("trusted project links retain Pi entry names and require tracked workers", { skip: process.platform === "win32" }, async t => {
  const root = realpathSync(fixture(t));
  const git = (...args) => execFileSync("git", args, { cwd: root });
  mkdirSync(join(root, ".pi", "extensions"), { recursive: true });
  mkdirSync(join(root, "actual"));
  writeFileSync(join(root, "package.json"), '{"workspaces":[]}');
  writeFileSync(join(root, ".pi", "settings.json"), '{"extensions":["./alias"]}');
  writeFileSync(join(root, "actual", "index.ts"), 'new Worker(new URL("./job.mjs", import.meta.url));');
  writeFileSync(join(root, "actual", "job.mjs"), "export {};");
  writeFileSync(join(root, "actual", "file.ts"), "export {};");
  symlinkSync("../second", join(root, ".pi", "extensions", "sub"));
  symlinkSync("../actual", join(root, ".pi", "second"));
  symlinkSync("../actual", join(root, ".pi", "alias"));
  symlinkSync("../../actual/file.ts", join(root, ".pi", "extensions", "file.ts"));
  symlinkSync("../irrelevant", join(root, "unrelated"));
  git("init", "-q", "--template=");
  git("add", "-f", "--", ".pi", "actual", "package.json", "unrelated");
  const entries = ["extension:.pi/alias/index.ts", "extension:.pi/extensions/file.ts", "extension:.pi/extensions/sub/index.ts", "worker:actual/job.mjs"];
  const agentDir = join(root, "private-agent");
  const settingsManager = SettingsManager.create(root, agentDir, { projectTrusted: true });
  const pi = await new DefaultPackageManager({ cwd: root, agentDir, settingsManager }).resolve();
  // Pi deduplicates aliases to the same loaded module. Inventory keeps each declaration.
  assert.deepEqual(pi.extensions.filter(item => item.enabled && item.metadata.scope === "project")
    .map(item => item.path.slice(root.length + 1)).sort(), [".pi/alias/index.ts", ".pi/extensions/file.ts"]);
  const manifest = { cases: [{ id: "project" }], coveredEntries: {}, exemptions: [] };
  assert.throws(() => checkRuntimeInventory(root, manifest), { message: entries.map(entry => `Uncovered runtime entry: ${entry}`).join("\n") });
  assert.deepEqual(checkRuntimeInventory(root, { ...manifest, coveredEntries: { project: entries } }), { discovered: 4, covered: 4 });
  git("rm", "--cached", "--", "actual/job.mjs");
  assert.throws(() => discoverRuntimeEntries(root), /Worker entry is missing or not a file inside the checkout: \.\/job\.mjs/);
});

test("project inventory rejects unsafe tracked links on discovery paths", { skip: process.platform === "win32" }, t => {
  const parent = realpathSync(fixture(t));
  const root = join(parent, "repo");
  mkdirSync(join(root, ".pi", "extensions"), { recursive: true });
  mkdirSync(join(parent, "outside"));
  writeFileSync(join(parent, "outside", "index.ts"), "export {};");
  mkdirSync(join(root, "untracked"));
  writeFileSync(join(root, "untracked", "index.ts"), "export {};");
  writeFileSync(join(root, "package.json"), '{"workspaces":[]}');
  execFileSync("git", ["init", "-q", "--template="], { cwd: root });
  for (const target of ["../../../outside", "../../untracked", "./alias", "../../missing"]) {
    const alias = join(root, ".pi", "extensions", "alias");
    symlinkSync(target, alias);
    execFileSync("git", ["add", "-f", "--", ".pi", "package.json"], { cwd: root });
    assert.throws(() => discoverRuntimeEntries(root), /inside the checkout: \.pi\/extensions\/alias/, target);
    rmSync(alias);
  }
});

test("project inventory uses Git link modes even when the checkout stores link text", t => {
  const root = realpathSync(fixture(t));
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  mkdirSync(join(root, ".pi", "extensions"), { recursive: true });
  mkdirSync(join(root, "actual"));
  writeFileSync(join(root, "package.json"), '{"workspaces":[]}');
  writeFileSync(join(root, "actual", "index.ts"), "export {};");
  git("init", "-q", "--template=");
  git("config", "core.symlinks", "false");
  git("add", "-f", "--", "actual", "package.json");
  for (const [path, target] of [[".pi/extensions/sub", "../../actual"], [".pi/extensions/alias.ts", "../../actual/index.ts"]]) {
    writeFileSync(join(root, path), target);
    const object = execFileSync("git", ["hash-object", "-w", "--stdin"], { cwd: root, input: target, encoding: "utf8" }).trim();
    git("update-index", "--add", "--cacheinfo", `120000,${object},${path}`);
  }
  assert.deepEqual(discoverRuntimeEntries(root), ["extension:.pi/extensions/alias.ts", "extension:.pi/extensions/sub/index.ts"]);
});

for (const atProjectRoot of [true, false]) test(`tracked ${atProjectRoot ? "project root" : "convention directory"} link keeps its logical paths`,
  { skip: process.platform === "win32" }, async t => {
    const root = realpathSync(fixture(t));
    const git = (...args) => execFileSync("git", args, { cwd: root });
    const config = join(root, atProjectRoot ? "config" : ".pi");
    const directory = atProjectRoot ? join(config, "extensions") : join(root, "actual");
    mkdirSync(config);
    mkdirSync(directory);
    writeFileSync(join(root, "package.json"), '{"workspaces":[]}');
    writeFileSync(join(config, "settings.json"), '{"extensions":["-extensions/demo.ts"]}');
    writeFileSync(join(directory, "demo.ts"), "export {};");
    writeFileSync(join(directory, "selected.ts"), "export {};");
    symlinkSync(atProjectRoot ? "config" : "../actual", atProjectRoot ? join(root, ".pi") : join(config, "extensions"));
    git("init", "-q", "--template=");
    git("add", "-f", "--", ".");
    const agentDir = join(root, "private-agent");
    const settingsManager = SettingsManager.create(root, agentDir, { projectTrusted: true });
    const pi = await new DefaultPackageManager({ cwd: root, agentDir, settingsManager }).resolve();
    const enabled = pi.extensions.filter(entry => entry.enabled && entry.metadata.scope === "project");
    assert.deepEqual(enabled.map(entry => entry.path), [join(root, ".pi", "extensions", "selected.ts")]);
    assert.deepEqual(discoverRuntimeEntries(root), ["extension:.pi/extensions/selected.ts"]);
  });

test("Pi extension inventory rejects paths and symlinks outside the checkout", { skip: process.platform === "win32" }, t => {
  const parent = fixture(t);
  const root = join(parent, "repo");
  const workspace = join(root, "packages", "fixture");
  const generated = join(workspace, "generated");
  const outside = join(parent, "outside");
  mkdirSync(generated, { recursive: true });
  mkdirSync(outside);
  writeFileSync(join(root, "package.json"), JSON.stringify({ workspaces: ["packages/*"] }));
  writeFileSync(join(outside, "entry.ts"), "export {};\n");
  symlinkSync(outside, join(workspace, "external-dir"));
  symlinkSync(join(outside, "entry.ts"), join(generated, "entry.ts"));
  for (const declaration of ["../../../outside/entry.ts", "../../../outside/*.ts", "./external-dir", "./external-dir/*.ts", "./generated", "./generated/*.ts", "./generated/entry.ts"]) {
    writeFileSync(join(workspace, "package.json"), JSON.stringify({ name: "fixture", pi: { extensions: [declaration] } }));
    assert.throws(() => discoverRuntimeEntries(root), /missing or not a file inside the checkout/, declaration);
  }
  writeFileSync(join(workspace, "package.json"), JSON.stringify({ name: "fixture" }));
  symlinkSync(outside, join(workspace, "extensions"));
  assert.throws(() => discoverRuntimeEntries(root), /inside the checkout: packages\/fixture\/extensions/);
  rmSync(join(workspace, "extensions"));
  mkdirSync(join(workspace, "extensions"));
  symlinkSync(outside, join(workspace, "extensions", "nested"));
  assert.throws(() => discoverRuntimeEntries(root), /inside the checkout: packages\/fixture\/extensions\/nested/);
});

test("worker discovery rejects unverifiable targets", t => {
  const root = fixture(t);
  const workspace = join(root, "packages", "fixture");
  mkdirSync(workspace, { recursive: true });
  writeFileSync(join(root, "package.json"), JSON.stringify({ workspaces: ["packages/*"] }));
  writeFileSync(join(workspace, "package.json"), JSON.stringify({ name: "fixture" }));
  const source = join(workspace, "index.mjs");
  for (const [line, error] of [
    ['new Worker(process.env.RUNTIME_JOB)', /Worker entry must be a static relative URL/],
    ['fork("./cwd-relative.mjs")', /fork entry must be a static relative URL/],
    ['new Worker(new URL("./missing.mjs", import.meta.url))', /Worker entry is missing or not a file inside the checkout/],
    ['fork(new URL("../../../outside.mjs", import.meta.url))', /fork entry is missing or not a file inside the checkout/],
  ]) {
    writeFileSync(source, line);
    assert.throws(() => discoverRuntimeEntries(root), error);
  }
});

test("only an exact, nonempty PR prose diff selects the lifecycle skip", t => {
  const root = fixture(t);
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  git("config", "user.name", "CI Replay");
  git("config", "user.email", "ci@example.invalid");
  git("commit", "-q", "--allow-empty", "-m", "base");
  const base = git("rev-parse", "HEAD");
  git("switch", "-q", "-c", "pr");
  writeFileSync(join(root, "README.md"), "Docs\n");
  git("add", "README.md");
  git("commit", "-qm", "docs");
  const head = git("rev-parse", "HEAD");
  git("switch", "-q", "main");
  git("merge", "--quiet", "--no-ff", "pr");
  const script = fileURLToPath(new URL("./ci-changed-areas.mjs", import.meta.url));
  const select = (headSha, event = "pull_request") => execFileSync(process.execPath, [script], { cwd: root, encoding: "utf8", env: {
    ...process.env, GITHUB_OUTPUT: "", GITHUB_EVENT_NAME: event, GITHUB_BASE_REF: "main", CI_PR_BASE_SHA: base, CI_PR_HEAD_SHA: headSha,
  } });
  assert.match(select(head), /^runtime_lifecycle=docs-only$/m);
  assert.match(select(base), /^runtime_lifecycle=run$/m);
  assert.match(select(head, "workflow_dispatch"), /^runtime_lifecycle=run$/m);
  const selectorEnv = { ...process.env, GITHUB_OUTPUT: "", GITHUB_EVENT_NAME: "pull_request", GITHUB_BASE_REF: "main",
    CI_PR_BASE_SHA: base, CI_PR_HEAD_SHA: head };
  const unknown = spawnSync(process.execPath, [script], { cwd: fixture(t), encoding: "utf8", env: selectorEnv });
  assert.equal(unknown.status, 0, unknown.stderr);
  assert.match(unknown.stdout, /^runtime_lifecycle=run$/m);
  assert.match(unknown.stdout, /^workspace=true$/m);
  const failed = spawnSync(process.execPath, [script], { cwd: root, encoding: "utf8", env: { ...selectorEnv, GITHUB_OUTPUT: root } });
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /EISDIR|EPERM|EACCES/);
  const gate = fileURLToPath(new URL("./performance/runtime-report.mjs", import.meta.url));
  const rejected = spawnSync(process.execPath, [gate, "require-job"], { cwd: root, encoding: "utf8", env: {
    ...process.env, CHANGES_RESULT: "failure", RUNTIME_SELECTION: "docs-only", RUNTIME_RESULT: "skipped",
  } });
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr, /Runtime lifecycle selector: failure/);
  git("switch", "-q", "pr");
  git("mv", "README.md", "new-runtime.mjs");
  git("commit", "-qm", "rename across boundary");
  const code = git("rev-parse", "HEAD");
  git("switch", "-q", "main");
  git("merge", "--quiet", "--no-ff", "pr");
  const firstParent = git("rev-parse", "HEAD^1");
  assert.match(execFileSync(process.execPath, [script], { cwd: root, encoding: "utf8", env: {
    ...process.env, GITHUB_OUTPUT: "", GITHUB_EVENT_NAME: "pull_request", GITHUB_BASE_REF: "main", CI_PR_BASE_SHA: firstParent, CI_PR_HEAD_SHA: code,
  } }), /^runtime_lifecycle=run$/m);

  function selectNewChange(path, text, executable = false) {
    const parent = git("rev-parse", "HEAD");
    git("switch", "-q", "-C", "pr");
    mkdirSync(join(root, path, ".."), { recursive: true });
    writeFileSync(join(root, path), text);
    if (executable) chmodSync(join(root, path), 0o755);
    git("add", "--", path);
    if (executable) git("update-index", "--chmod=+x", "--", path);
    git("commit", "-qm", `change ${path}`);
    const candidate = git("rev-parse", "HEAD");
    git("switch", "-q", "main");
    git("merge", "--quiet", "--no-ff", "pr");
    return execFileSync(process.execPath, [script], { cwd: root, encoding: "utf8", env: {
      ...selectorEnv, CI_PR_BASE_SHA: parent, CI_PR_HEAD_SHA: candidate,
    } });
  }
  assert.match(selectNewChange("docs/guides/ordinary.md", "# Ordinary guide\n"), /^runtime_lifecycle=docs-only$/m);
  for (const path of ["docs/prompts/example.md", ".pi/prompts/review.md",
    "packages/pi-better-harness/extensions/harness-instructions/modules/engineering.md"]) {
    const result = selectNewChange(path, "Review $1.\n");
    assert.match(result, /^runtime_lifecycle=run$/m, path);
    assert.match(result, /^workspace=true$/m, path);
  }
  assert.match(selectNewChange("docs/guides/executable.md", "#!/bin/sh\nexit 0\n", true), /^runtime_lifecycle=run$/m);
  const launcher = selectNewChange("packages/example/scripts/cli", "#!/usr/bin/env node\nexport {};\n", true);
  assert.match(launcher, /^runtime_lifecycle=run$/m);
  assert.match(launcher, /^workspace=true$/m);
});

test("PR selection checks both trees for prompt inputs outside conventional prompt paths", t => {
  const script = fileURLToPath(new URL("./ci-changed-areas.mjs", import.meta.url));
  for (const [kind, prompt] of [
    ["explicit", true], ["alias", true], ["package", true], ["package-alias", true], ["deleted", true],
    ["ambiguous", true], ["mixed", true], ["ordinary", false],
    ...[".pi/SYSTEM.md", ".pi/APPEND_SYSTEM.md", "AGENTS.md", "AGENTS.override.md", "AGENTS.MD", "CLAUDE.md", "CLAUDE.MD"].map(path => [path, true]),
  ]) {
    if ((["alias", "package-alias"].includes(kind) || /\.md$/i.test(kind)) && process.platform === "win32") continue;
    const root = fixture(t);
    const git = (...args) => execFileSync("git", ["-c", "user.name=CI", "-c", "user.email=ci@example.invalid",
      "-c", "commit.gpgsign=false", ...args], { cwd: root, encoding: "utf8" }).trim();
    const put = (path, text) => {
      mkdirSync(join(root, path, ".."), { recursive: true });
      writeFileSync(join(root, path), text);
    };
    put("docs/review.md", "Review $1.\n");
    if (/\.md$/i.test(kind)) {
      mkdirSync(join(root, kind, ".."), { recursive: true });
      symlinkSync(kind.startsWith(".pi/") ? "../docs/review.md" : "docs/review.md", join(root, kind));
    }
    if (["explicit", "deleted"].includes(kind)) put(".pi/settings.json", '{"prompts":["../docs/review.md","!draft.md"]}');
    if (kind === "alias") {
      mkdirSync(join(root, ".pi", "prompts"), { recursive: true });
      symlinkSync("../../docs/review.md", join(root, ".pi", "prompts", "review.md"));
    }
    if (kind === "package") put("package.json", '{"pi":{"prompts":["./docs"]}}');
    if (kind === "package-alias") {
      put("package.json", '{"name":"fixture"}');
      symlinkSync("docs", join(root, "prompts"));
    }
    if (kind === "ambiguous") put(".pi/settings.json", '{"packages":[{"source":"../local","prompts":["+docs/review.md"]}]}');
    if (kind === "ordinary") {
      put("package.json", '{"pi":{"prompts":["./prompts"]}}');
      put("prompts/example.md", "Other prompt\n");
    }
    git("init", "-q", "-b", "main");
    git("add", "-f", "--", ".");
    git("commit", "-qm", "base");
    const base = git("rev-parse", "HEAD");
    git("switch", "-qc", "pr");
    if (kind === "deleted") git("rm", "--", "docs/review.md");
    else put("docs/review.md", "Revised $1.\n");
    if (kind === "mixed") put("new-runtime.mjs", "export {};\n");
    git("add", "-A");
    git("commit", "-qm", "candidate");
    const head = git("rev-parse", "HEAD");
    git("switch", "-q", "main");
    git("merge", "-q", "--no-ff", "pr");
    const output = execFileSync(process.execPath, [script], { cwd: root, encoding: "utf8", env: {
      ...process.env, GITHUB_OUTPUT: "", GITHUB_EVENT_NAME: "pull_request", GITHUB_BASE_REF: "main", CI_PR_BASE_SHA: base, CI_PR_HEAD_SHA: head,
    } });
    assert.match(output, prompt ? /^runtime_lifecycle=run$/m : /^runtime_lifecycle=docs-only$/m, kind);
    assert.match(output, prompt ? /^workspace=true$/m : /^workspace=false$/m, kind);
  }
});

test("local launch bindings reach real Worker and fork targets across module relays", t => {
  const root = realpathSync(fixture(t));
  const workspace = join(root, "packages", "demo");
  mkdirSync(join(workspace, "scripts"), { recursive: true });
  const put = (path, text) => writeFileSync(join(workspace, path), text);
  writeFileSync(join(root, "package.json"), '{"workspaces":["packages/*"]}');
  put("package.json", '{"name":"demo","bin":"scripts/main.mjs"}');
  put("threads.mjs", 'export { Worker as Thread } from "node:worker_threads";');
  put("star.mjs", 'export * from "./threads.mjs"; export { default as processes } from "node:child_process";');
  put("relay.mjs", 'import * as lib from "./star.mjs"; const Thread = lib.Thread; export default Thread; export {lib};');
  put("scripts/main.mjs", `
    import Thread, {lib} from "../relay.mjs";
    const { fork: start } = lib.processes;
    new Thread(new URL("./thread.mjs", import.meta.url));
    start(new URL("./process.mjs", import.meta.url));
    function shadow(Thread) { new Thread("irrelevant"); }
    shadow(class {});
  `);
  put("scripts/thread.mjs", 'console.log("thread ran");');
  put("scripts/process.mjs", 'console.log("process ran");');
  const output = execFileSync(process.execPath, [join(workspace, "scripts/main.mjs")], { encoding: "utf8" });
  assert.deepEqual(output.trim().split("\n").sort(), ["process ran", "thread ran"]);
  const bin = "bin:demo:demo:packages/demo/scripts/main.mjs";
  const worker = path => `worker:packages/demo/scripts/${path}.mjs`;
  const manifest = { cases: [{ id: "launch" }], coveredEntries: { launch: [bin] }, exemptions: [] };
  assert.throws(() => checkRuntimeInventory(root, manifest), {
    message: [worker("process"), worker("thread")].map(entry => `Uncovered runtime entry: ${entry}`).join("\n"),
  });
  manifest.coveredEntries.launch.push(worker("process"), worker("thread"));
  assert.deepEqual(checkRuntimeInventory(root, manifest), { discovered: 3, covered: 3 });
  put("scripts/main.mjs", 'import Thread from "../relay.mjs"; new Thread(process.env.WORKER_ENTRY);');
  assert.throws(() => discoverRuntimeEntries(root), /scripts\/main\.mjs:1: Worker entry must be a static relative URL/);
});

test("declared CLI resolves launch primitives through static object properties", async t => {
  const root = realpathSync(fixture(t));
  const workspace = join(root, "packages", "fixture");
  mkdirSync(workspace, { recursive: true });
  const put = (path, source) => writeFileSync(join(workspace, path), source);
  writeFileSync(join(root, "package.json"), '{"workspaces":["packages/*"]}');
  put("package.json", '{"name":"fixture","bin":"cli.mjs"}');
  put("job.mjs", 'console.log("job ran");');
  put("child.mjs", 'console.log("child ran");');
  const imports = 'import { Worker } from "node:worker_threads"; import { fork } from "node:child_process";';
  const named = 'import { launch } from "./launch.mjs";';
  const fake = '{Worker: class {}, fork() {}}';
  const bin = "bin:fixture:fixture:packages/fixture/cli.mjs";
  const children = ["worker:packages/fixture/child.mjs", "worker:packages/fixture/job.mjs"];
  const check = entries => checkRuntimeInventory(root, { cases: [{ id: "cli" }], coveredEntries: { cli: [bin, ...entries] }, exemptions: [] });
  for (const [label, source, prelude, worker, fork, live = true, guard = false] of [
    ["shorthand", 'export const launch = { Worker, fork };', named, "launch.Worker", "launch.fork"],
    ["renamed", 'export const launch = { Thread: Worker, start: fork };', named, "launch.Thread", "launch.start"],
    ["default and bracket", 'export default { ["Worker"]: Worker, ["fork"]: fork };',
      'import api from "./launch.mjs";', 'api["Worker"]', 'api["fork"]'],
    ["nested and destructured", 'export const launch = { api: { Worker, fork } };',
      `${named} const { api: { Worker: Thread, fork: start } } = launch;`, "Thread", "start"],
    ["namespace, re-export and spread", `const primitives = { Worker, fork }; export const launch = { ...${fake}, ...primitives };`,
      'import * as relay from "./relay.mjs"; const api = relay.api;', "api.Worker", "api.fork"],
    ["unrelated members", `export const launch = ${fake};`, named, "launch.Worker", "launch.fork", false],
    ["later spread wins", `export const launch = { Worker, fork, ...${fake} };`, named, "launch.Worker", "launch.fork", false],
    ["unknown spread blocks inference", `function extra() { return ${fake}; } export const launch = { Worker, fork, ...extra() };`,
      named, "launch.Worker", "launch.fork", false],
    ["known empty primitive spreads retain earlier launchers", `const empty = { nullish: null, disabled: false, count: 2, large: 3n };
      export const launch = { Worker, fork, ...empty.nullish, ...empty.disabled, ...empty.count, ...empty.large, ...undefined };`,
      named, "launch.Worker", "launch.fork"],
    ["string spread leaves out-of-range and noncanonical indices alone",
      'const letters = "ab"; export const launch = { 2: Worker, "01": fork, ...letters };', named, "launch[2]", 'launch["01"]'],
    ["string copy preserves code units and exclusions through nested spread and rest", `const { 0: first, 1: second, ...letters } = "\u{1F680}t";
      const wrapped = { metadata: 0, api: { 0: Worker, t: fork, ...letters } };
      export const { metadata, ...launch } = wrapped;`, named, "launch.api[0]", "launch.api[launch.api[2]]"],
    ["string length is excluded from spread and rest", `const { ...letters } = "ab";
      export const launch = { length: Worker, fork, ..."cd", ...letters };`, named, "launch.length", "launch.fork"],
    ["later string indices overwrite launchers and suppress binding defaults",
      'export const launch = { Worker, fork, 0: Worker, [1n]: fork, ..."ab" };',
      `${named} const { 0: Thread = launch.Worker, 1: start = launch.fork } = launch;`, "Thread", "start", false, true],
    ["missing primitive properties use nested binding defaults", `const seed = { text: "ab", number: 42 };
      const { text: { 2: Thread = Worker }, number: { missing: start = fork } } = seed;
      export const launch = { Thread, start };`, named, "launch.Thread", "launch.start"],
    ["explicit prototype fields participate in direct defaults", `const value = { __proto__: { Thread: Worker } };
      const { Thread: W = class {}, missing: F = fork } = value;
      export const launch = { W, F };`, named, "launch.W", "launch.F"],
    ["inherited constructors suppress defaults for boxed primitives and rest copies", `const { constructor: W = Worker } = "ab";
      const { ...rest } = {};
      const { constructor: F = fork } = rest;
      export const launch = { W, F };`, named, "launch.W", "launch.F", false],
    ["exported rest", 'const api = { Worker, fork, disabled: false }; export const { disabled, ...launch } = api;',
      named, "launch.Worker", "launch.fork"],
    ["nested rest with a computed exclusion and defaults", `const api = { runtime: { Worker, fork, extra: false } };
      const { runtime: { [\`ex\${"tra"}\`]: extra, ...keep } } = api;
      const { nothing = keep } = {};
      export const launch = { api: { ...nothing } };`,
      'import { api } from "./relay.mjs"; const { api: { Worker: Thread, fork: start } } = api;', "Thread", "start"],
    ["explicit undefined allows defaults through a rest copy", `const api = { Worker: undefined, fork: void 0 };
      const { ...rest } = api;
      const { Worker: Thread = Worker, fork: start = fork } = { ...${fake}, ...rest };
      export const launch = { Worker: Thread, fork: start };`, named, "launch.Worker", "launch.fork"],
    ["excluded fields leave earlier spread members intact", `const original = ${fake};
      const { Worker: dropWorker, ["fork"]: dropFork, ...rest } = original;
      export const launch = { Worker, fork, ...rest };`, named, "launch.Worker", "launch.fork"],
    ["excluded launchers stay absent and allow defaults", `const api = { Worker, fork };
      const { ["Worker"]: dropWorker, fork: dropFork, ...rest } = api;
      const { Worker: Thread = class {}, fork: start = () => {} } = rest;
      export const launch = { Worker: Thread, fork: start };`, named, "launch.Worker", "launch.fork", false],
    ["rest respects later overrides", `const api = { Worker, fork, extra: false, ...${fake} };
      export const { extra, ...launch } = api;`, named, "launch.Worker", "launch.fork", false],
    ["rest leaves inherited fields out of a spread", `const api = { __proto__: { Worker, fork } };
      const { ...rest } = api; export const launch = { ...${fake}, ...rest };`, named, "launch.Worker", "launch.fork", false],
    ["unknown exclusions do not prove a launch", `const api = { Worker, fork };
      function key() { return "Worker"; }
      const { [key()]: dropWorker, fork: dropFork, ...rest } = api;
      export const launch = { ...${fake}, ...rest };`, named, "launch.Worker", "launch.fork", false],
    ["signed keys normalized across declarations and access", 'const w = -1, f = -(1 + 1); export const launch = { [w]: Worker, [f]: fork };',
      named, 'launch["-1"]', 'launch[-0x2]'],
    ["numeric keys normalized in bindings and rest", `const api = { [-0]: Worker, 1_000: fork, [-1]: false };
      const { [-(+1)]: excluded, ...rest } = api;
      export const launch = { api: rest };`,
      `${named} const { api: { [+0]: Thread, [1e3]: start } } = launch;`, "Thread", "start"],
    ["bigint keys share string property names", 'const api = { [-1n]: Worker, [0x2n]: fork }; export const launch = api;',
      named, 'launch[-1]', 'launch["2"]'],
    ["bare bigint declarations preserve adjacent keys beyond safe integer range",
      'const api = { 0x20_0000_0000_0001n: Worker, 9_007_199_254_740_992n: fork }; export const launch = { ...api };',
      'import { api } from "./relay.mjs"; const key = "9007199254740993";', "api[key]", "api[9007199254740992n]"],
    ["bare bigint binding keys match computed and string fields", 'export const launch = { [5n]: Worker, "8": fork };',
      `${named} const { 0b1_01n: Thread, 0o1_0n: start } = launch;`, "Thread", "start"],
    ["bare bigint rest exclusions use the same keys as spread fields", `const api = { ["5"]: class {}, [8n]() {} };
      const { 0b1_01n: dropWorker, 0o1_0n: dropFork, ...rest } = api;
      export const launch = { 5: Worker, [8n]: fork, ...rest };`, named, "launch[5n]", 'launch["8"]'],
    ["unrelated bare bigint fields do not hide earlier launchers", `const api = { Worker, fork, 0x3n: false };
      export const { 3n: extra, ...launch } = api;`, named, "launch.Worker", "launch.fork"],
    ["bare bigint fields and methods override equivalent launcher keys",
      'export const launch = { "1": Worker, [2]: fork, 0x1n: class {}, 0b10n() {} };', named, 'launch["1"]', "launch[2n]", false],
    ["normalized later keys override launchers", `const api = { [-0]: Worker, [0x2n]: fork,
      0: class {}, ["2"]() {} }; export const launch = api;`, named, "launch[0]", "launch[2]", false],
  ]) await t.test(label, () => {
    put("launch.mjs", imports + source);
    put("relay.mjs", 'export { launch as api } from "./launch.mjs";');
    const calls = `new ${worker}(new URL("./job.mjs", import.meta.url)); ${fork}(new URL("./child.mjs", import.meta.url));`;
    put("cli.mjs", `${prelude} ${guard ? `if (typeof ${worker} === "function" && typeof ${fork} === "function") { ${calls} }` : calls}`);
    const output = execFileSync(process.execPath, [join(workspace, "cli.mjs")], { encoding: "utf8", timeout: 4000 });
    assert.deepEqual(output.trim().split("\n").filter(Boolean).sort(), live ? ["child ran", "job ran"] : [], label);
    if (live) assert.throws(() => check([]), { message: children.map(entry => `Uncovered runtime entry: ${entry}`).join("\n") }, label);
    const expected = live ? [bin, ...children] : [bin];
    assert.deepEqual(discoverRuntimeEntries(root), expected, label);
    assert.deepEqual(check(live ? children : []), { discovered: expected.length, covered: expected.length }, label);
  });
});

for (const position of ["declaration", "access", "binding"]) test(`declared CLI resolves static computed ${position} keys`, t => {
  const root = realpathSync(fixture(t));
  const workspace = join(root, "packages", "fixture");
  mkdirSync(workspace, { recursive: true });
  const put = (path, source) => writeFileSync(join(workspace, path), source);
  writeFileSync(join(root, "package.json"), '{"workspaces":["packages/*"]}');
  put("package.json", '{"name":"fixture","bin":"cli.mts"}');
  put("job.mjs", 'console.log("job ran");');
  put("child.mjs", 'console.log("child ran");');
  put("keys.mts", 'const text = "ad" as const; export const thread = ("lo" + text) as "load"; export const method = `st${"art"}`; export const other = "metadata";');
  put("relay.mts", 'export { thread as workerKey, method as forkKey, other } from "./keys.mts";');
  const importKeys = 'import { workerKey, forkKey, other } from "./relay.mts";';
  const members = position === "declaration" ? '[(workerKey!)]: Worker, [forkKey]: fork, [other]: 0' : 'load: Worker, start: fork';
  put("launch.mts", `${importKeys} import { Worker } from "node:worker_threads"; import { fork } from "node:child_process";
    export const launch = { api: { ${members} } };`);
  const handler = {
    declaration: 'const { load: Thread, start } = launch.api;',
    access: 'const Thread = launch.api[(workerKey as string)]; const start = launch.api[forkKey];',
    binding: 'const { api: { [workerKey]: Thread, [forkKey]: start } } = launch;',
  }[position];
  put("cli.mts", `${importKeys} import { launch } from "./launch.mts"; ${handler}
    new Thread(new URL("./job.mjs", import.meta.url)); start(new URL("./child.mjs", import.meta.url));
    const unrelated = { [workerKey]: class {}, [forkKey]() {} };
    new unrelated[workerKey]("irrelevant"); unrelated[forkKey]("irrelevant");
    function unreachable() {
      const strings = { [workerKey]: "Worker", [forkKey]: "fork" };
      new strings[workerKey]("irrelevant"); strings[forkKey]("irrelevant");
      const a = b, b = a;
      new launch.api[a]("unknown key");
    }`);
  const output = execFileSync(process.execPath, ["--experimental-strip-types", join(workspace, "cli.mts")], { encoding: "utf8", timeout: 4000 });
  assert.deepEqual(output.trim().split("\n").sort(), ["child ran", "job ran"]);
  const bin = "bin:fixture:fixture:packages/fixture/cli.mts";
  const targets = ["worker:packages/fixture/child.mjs", "worker:packages/fixture/job.mjs"];
  const check = entries => checkRuntimeInventory(root, { cases: [{ id: "cli" }], coveredEntries: { cli: [bin, ...entries] }, exemptions: [] });
  assert.throws(() => check([]), { message: targets.map(entry => `Uncovered runtime entry: ${entry}`).join("\n") });
  assert.deepEqual(check(targets), { discovered: 3, covered: 3 });
});

test("measured results must match the required case IDs exactly once", () => {
  const candidate = "c".repeat(40);
  const limits = { wallMs: 100 };
  const manifest = { version: 1, suite: "fixture", cases: [{ id: "a", limits }, { id: "b", limits }] };
  const measured = id => ({ id, status: "passed", trace: [{ phase: "finished" }], measurements: { callbacks: 1 }, limits, resources: { wallMs: 20 } });
  const report = { version: 1, manifestVersion: 1, suite: "fixture", candidate, cases: [measured("a"), measured("b")] };
  assert.doesNotThrow(() => validateRuntimeReport(report, manifest, candidate));
  assert.throws(() => validateRuntimeReport({ ...report, cases: [measured("a"), measured("a")] }, manifest, candidate), /duplicate measured case: a/);
  assert.throws(() => validateRuntimeReport({ ...report, cases: [measured("a")] }, manifest, candidate), /Missing measured cases: b/);
  assert.throws(() => validateRuntimeReport(report, manifest, "a".repeat(40)), /identity or version mismatch/);
  const timedOut = { ...measured("b"), resources: { wallMs: 101 } };
  assert.throws(() => validateRuntimeReport({ ...report, cases: [measured("a"), timedOut] }, manifest, candidate), /invalid resource measurement for wallMs/);
});

const domainCandidate = "c".repeat(40);
function checkDomainCase(id, measurements, trace, seed) {
  const limits = { wallMs: 100 };
  const manifest = { version: 1, suite: "runtime-pr-v1", cases: [{ id, limits, seed }] };
  const report = { version: 1, manifestVersion: 1, suite: manifest.suite, candidate: domainCandidate, cases: [
    { id, seed, status: "passed", trace, measurements, limits, resources: { wallMs: 20 } },
  ] };
  validateRuntimeReport(report, manifest, domainCandidate);
}

test("publication evidence requires the intended owner, scale and budgets", () => {
  const observed = { taskLookups: 1, snapshots: 1, ownerNotifications: 1, unrelatedNotifications: 0, disposedNotifications: 0 };
  const trace = [
    { phase: "warm", unrelated: 16, history: 1000, seed: 1427 },
    { phase: "terminal", id: "bgs_00000000000000000001", recipient: "owner" },
    { phase: "publication", observed, limits: observed },
    { phase: "idle", idleLookups: 0 },
    { phase: "converged", frames: 1, exactLookups: 0 },
  ];
  const check = (measurements, events = trace) => checkDomainCase("background-16", measurements, events, 1427);
  check({ observed, limits: observed });
  const wrongCounts = { ...observed, ownerNotifications: 0, unrelatedNotifications: 1 };
  assert.throws(() => check({ observed: wrongCounts, limits: wrongCounts }), /incorrect publication counts/);
  assert.throws(() => check({ observed, limits: wrongCounts }), /incorrect publication limits/);
  assert.throws(() => check({ observed, limits: observed }, [{ ...trace[0], unrelated: 1, history: 0 }, ...trace.slice(1)]), /incorrect publication scale/);
  assert.throws(() => check({ observed, limits: observed }, [trace[0], { ...trace[1], recipient: "other-0" }, ...trace.slice(2)]), /wrong terminal recipient/);
});

test("lifecycle evidence requires both policy scales and exact passing test names", () => {
  const policyTrace = [{ phase: "policy-replay-restrict-restore", grants: [1, 16], expectedRevocationOnTighten: true, expectedReplayPublications: 1 }];
  checkDomainCase("policy-grants", { passed: 5, grants: [1, 16] }, policyTrace);
  assert.throws(() => checkDomainCase("policy-grants", { passed: 0, grants: [1, 16] }, policyTrace), /incomplete passing tests/);
  assert.throws(() => checkDomainCase("policy-grants", { passed: 5, grants: [1, 1] }, policyTrace), /incorrect grant scales/);
  const expiry = ["fenced expiry advances past eight unreadable launches and backs off",
    "a failed stop does not suppress the next one and a replacement host finishes both"];
  checkDomainCase("expiry-backoff", { passed: expiry }, [{ phase: "finished" }]);
  for (const passed of [[], [expiry[0], expiry[0]]]) {
    assert.throws(() => checkDomainCase("expiry-backoff", { passed }, [{ phase: "finished" }]), /missing, duplicated or skipped test evidence/);
  }
  assert.throws(() => checkDomainCase("unknown-case", { passed: 1 }, [{ phase: "finished" }]), /no PR measurement contract/);
});

test("required aggregate accepts a proven skip or a successful job with validated evidence", t => {
  const admitted = { selector: "success", selection: "run", result: "success" };
  const out = fixture(t);
  const candidate = "c".repeat(40);
  const limits = { wallMs: 100 };
  const manifest = { version: 1, suite: "fixture", cases: [{ id: "a", limits }, { id: "b", limits, shard: "extra" }] };
  const manifestPath = join(out, "cases.json");
  writeFileSync(manifestPath, JSON.stringify(manifest));
  const save = (shard, id, sha = candidate) => {
    const dir = join(out, `runtime-lifecycle-${shard}`);
    mkdirSync(dir, { recursive: true });
    const report = { version: 1, manifestVersion: 1, suite: "fixture", candidate: sha, platform: "linux", arch: "x64", node: "v24.14.1",
      cases: [{ id, status: "passed", trace: ["finished"], measurements: { callbacks: 1 }, limits, resources: { wallMs: 20 } }] };
    writeFileSync(join(dir, "report.json"), JSON.stringify(report));
  };
  const script = fileURLToPath(new URL("./performance/runtime-report.mjs", import.meta.url));
  const check = (env = {}) => spawnSync(process.execPath, [script, "require-job", out, manifestPath, candidate], { encoding: "utf8",
    env: { ...process.env, CHANGES_RESULT: "success", RUNTIME_SELECTION: "run", RUNTIME_RESULT: "success", ...env } });
  assert.equal(check({ RUNTIME_SELECTION: "docs-only", RUNTIME_RESULT: "skipped" }).status, 0);
  save("lifecycle", "a");
  const missing = check();
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /ENOENT.*runtime-lifecycle-extra\/report\.json/);
  save("extra", "b", "d".repeat(40));
  const stale = check();
  assert.equal(stale.status, 1);
  assert.match(stale.stderr, /identity or version mismatch/);
  save("extra", "b");
  const accepted = check();
  assert.equal(accepted.status, 0, accepted.stderr);
  for (const result of ["skipped", "cancelled", "failure", "timed_out", ""]) {
    assert.throws(() => requireRuntimeJob({ ...admitted, result }), /Runtime lifecycle gate/);
  }
  assert.throws(() => requireRuntimeJob({ ...admitted, selection: "" }), /selection=missing/);
  assert.throws(() => requireRuntimeJob({ ...admitted, selector: "failure" }), /selector: failure/);
});

test("Linux watchdog counts waited child I/O once and enforces final counters", { skip: process.platform !== "linux" }, t => {
  const root = fixture(t);
  const watchdog = fileURLToPath(new URL("./performance/runtime-watchdog.py", import.meta.url));
  const mib = 1024 * 1024;
  const limits = { wallMs: 4000, heartbeatMs: 3000, cpuMs: 3000, memoryBytes: 128 * mib,
    fileDescriptors: 64, processStarts: 4, ioBytes: 24 * mib };
  const read = bytes => `with open('/dev/zero', 'rb') as f: f.read(${bytes})`;
  const run = (name, workload) => {
    const output = join(root, name);
    mkdirSync(output);
    execFileSync("python3", [watchdog, output, root, JSON.stringify(limits), "python3", "-c", workload], { timeout: 8000 });
    return JSON.parse(readFileSync(join(output, "measurement.json"), "utf8"));
  };
  const child = `${read(16 * mib)}\nimport time; time.sleep(0.25)`;
  const waited = run("waited", `import subprocess, sys, time
subprocess.run([sys.executable, '-c', ${JSON.stringify(child)}], check=True)
time.sleep(0.15)
print('@runtime {"type":"result","data":{"measurements":{"finished":true}}}')`);
  assert.ok(waited.resources.ioBytes >= 16 * mib, "the child payload must be charged to the workload");
  assert.equal(waited.failure, undefined, JSON.stringify(waited));
  assert.deepEqual(waited.remainingPids, []);

  // Hold the real over-budget process alive until the watchdog samples it.
  const cutoff = run("cutoff", `import signal
with open('/dev/zero', 'rb') as f: assert len(f.read(${32 * mib})) == ${32 * mib}
signal.pause()`);
  assert.ok(cutoff.failure, JSON.stringify(cutoff));
  assert.match(cutoff.failure.error, /^ioBytes: observed .*limit/);
  assert.ok(cutoff.resources.ioBytes >= 32 * mib);
  assert.deepEqual(cutoff.remainingPids, []);

  if (process.getuid() !== 0) {
    // An unprivileged watchdog cannot read proc I/O for a non-dumpable child.
    const opaque = run("unreadable-final", `import ctypes
assert ctypes.CDLL(None).prctl(4, 0, 0, 0, 0) == 0
${read(32 * mib)}
print('@runtime {"type":"result","data":{"measurements":{"finished":true}}}')`);
    assert.ok(opaque.failure, JSON.stringify(opaque));
    assert.match(opaque.failure.error, /^ioBytes: final counters unavailable/);
    assert.deepEqual(opaque.remainingPids, []);
  }
});
