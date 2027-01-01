import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { checkRuntimeInventory } from "./performance/runtime-inventory.mjs";
import { requireRuntimeJob, validateRuntimeReport } from "./performance/runtime-report.mjs";

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "runtime-pr-fixture-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test("new workspace extension and worker must be named before inventory can pass", t => {
  const root = fixture(t);
  const workspace = join(root, "packages", "fixture");
  mkdirSync(workspace, { recursive: true });
  writeFileSync(join(root, "package.json"), JSON.stringify({ workspaces: ["packages/*"] }));
  writeFileSync(join(workspace, "package.json"), JSON.stringify({ name: "fixture", pi: { extensions: ["lifecycle.ts"] } }));
  writeFileSync(join(workspace, "lifecycle.ts"), 'import { Worker } from "node:worker_threads";\nexport default () => new Worker(new URL("./job.mjs", import.meta.url));\n');
  writeFileSync(join(workspace, "job.mjs"), 'export {};\n');
  const manifest = { cases: [{ id: "lifecycle" }], coveredEntries: {}, exemptions: [] };
  assert.throws(() => checkRuntimeInventory(root, manifest), {
    message: /Uncovered runtime entry: extension:packages\/fixture\/lifecycle\.ts\nUncovered runtime entry: worker:packages\/fixture\/job\.mjs/,
  });
  manifest.coveredEntries.lifecycle = ["extension:packages/fixture/lifecycle.ts", "worker:packages/fixture/job.mjs"];
  assert.deepEqual(checkRuntimeInventory(root, manifest), { discovered: 2, covered: 2 });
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
    ...process.env, CHANGES_RESULT: "failure", RUNTIME_SELECTION: "docs-only", RUNTIME_RESULT: "skipped", RUNTIME_VERIFIED: "",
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

test("required aggregate accepts a proven skip or a successful job with validated evidence", t => {
  const admitted = { selector: "success", selection: "run", result: "success", verified: "true" };
  assert.doesNotThrow(() => requireRuntimeJob(admitted));
  assert.doesNotThrow(() => requireRuntimeJob({ ...admitted, selection: "docs-only", result: "skipped", verified: "" }));
  for (const result of ["skipped", "cancelled", "failure", "timed_out", ""]) {
    assert.throws(() => requireRuntimeJob({ ...admitted, result }), /Runtime lifecycle gate/);
  }
  assert.throws(() => requireRuntimeJob({ ...admitted, verified: "" }), /validated-report=missing/);
  assert.throws(() => requireRuntimeJob({ ...admitted, selection: "" }), /selection=missing/);
  assert.throws(() => requireRuntimeJob({ ...admitted, selector: "failure" }), /selector: failure/);
  const script = fileURLToPath(new URL("./performance/runtime-report.mjs", import.meta.url));
  const missing = spawnSync(process.execPath, [script, "validate", join(fixture(t), "absent.json")], { encoding: "utf8" });
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /ENOENT.*absent\.json/);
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
