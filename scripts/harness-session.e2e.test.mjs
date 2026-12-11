/**
 * Whole-session demonstration: fresh sandbox profiles start Off. Main and
 * Background opt in independently, then enforce their selected kernel policy.
 *
 * Nothing here is a stand-in for the product. The extension set is read out of
 * the published meta package's own manifest and loaded through its own shims, in
 * its own order; the tools are the ones those extensions register; the writes are
 * real writes checked against the real filesystem; and the confinement is the
 * kernel's, not a string check. The native Pi SDK supplies session identity, extension registration and lifecycle.
 *
 * Fixtures live under the canonical /var/tmp — never os.tmpdir(), which on macOS
 * is /private/var/folders and is always writable inside the profile, so an
 * "outside the project" probe placed there would false-pass.
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import test, { after, before } from "node:test";

import { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { describeSandboxSupport } from "../packages/sandbox-core/index.ts";
import { inspectDaemonOwner } from "../packages/pi-better-server/src/daemon-owner.ts";
import { prepareOwnedRuntime, removeOwnedFixture } from "./test-support/remove-owned-fixture.mjs";
process.env.PI_SANDBOX_RECOVERY_SNAPSHOT ??= "off"; // never create real APFS snapshots from tests

const repoRoot = resolve(import.meta.dirname, "..");
const support = describeSandboxSupport();

// A platform CI lane sets this so a runner without the backend fails here rather
// than reporting the whole demonstration as skipped.
const requiredBackend = process.env.PI_SANDBOX_REQUIRE_BACKEND;
if (requiredBackend !== undefined && requiredBackend !== "") {
  if (!support.supported) {
    throw new Error(
      `PI_SANDBOX_REQUIRE_BACKEND=${requiredBackend} but no sandbox backend is available: ${support.reason}`,
    );
  }
  if (support.backend !== requiredBackend) {
    throw new Error(
      `PI_SANDBOX_REQUIRE_BACKEND=${requiredBackend} but this runner selected ${support.backend}.`,
    );
  }
}

const skip = support.supported ? false : `requires a real sandbox backend: ${support.reason}`;

const fixtures = realpathSync(mkdtempSync(join(realpathSync("/var/tmp"), "pi-harness-session-")));
const projectRoot = join(fixtures, "project");
const outside = join(fixtures, "outside");
mkdirSync(join(projectRoot, ".git", "hooks"), { recursive: true });
mkdirSync(outside, { recursive: true });
writeFileSync(join(projectRoot, ".env"), "SECRET=original\n");
writeFileSync(join(projectRoot, "editable.txt"), "first line\n");
writeFileSync(join(outside, "readable.txt"), "readable from inside the sandbox\n");

// Every extension in the set reads pi's agent directory. Redirecting it keeps
// this test off the developer's real ~/.pi state — deny-rule overrides,
// background-task registries and all.
const agentDir = join(fixtures, "agent");
mkdirSync(agentDir, { recursive: true });
process.env.PI_CODING_AGENT_DIR = agentDir;
const serverDir = join(agentDir, "server");
process.env.PI_SERVER_DIR = serverDir;
let runtimeOwner;

async function stopOwnedRuntime() {
  const owner = inspectDaemonOwner(serverDir);
  if (owner.status === "missing" || owner.status === "dead") return;
  assert.equal(owner.status, "live", "fixture runtime ownership must be known before cleanup");
  assert.deepEqual(owner.owner, runtimeOwner, "cleanup must not stop a replacement runtime");
  try { process.kill(owner.owner.pid, "SIGTERM"); }
  catch (error) { if (error.code !== "ESRCH") throw error; }
  const deadline = Date.now() + 10000;
  for (;;) {
    const current = inspectDaemonOwner(serverDir);
    if (current.status === "missing" || current.status === "dead") return;
    assert.deepEqual(current, owner, "runtime ownership changed during fixture shutdown");
    assert.ok(Date.now() < deadline, `fixture runtime ${owner.owner.pid} did not stop`);
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}

const originalCwd = process.cwd();
let session;
after(async () => {
  const errors = [];
  try {
    if (session) {
      try { await session.abort(); await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }); }
      catch (error) { errors.push(error); }
      finally { session.dispose(); }
    }
  } finally {
    process.chdir(originalCwd);
  }
  try {
    await stopOwnedRuntime();
    removeOwnedFixture(fixtures);
    assert.equal(existsSync(fixtures), false, "the exact owned fixture is removed");
  } catch (error) {
    errors.push(error);
  }
  if (errors.length) throw new AggregateError(errors, "session shutdown or owned fixture cleanup failed");
});

/**
 * The default extension set, resolved the way pi resolves it: the published meta
 * package's `pi.extensions`, through the shims it ships, in manifest order.
 */
function defaultExtensionEntries() {
  const harnessDir = join(repoRoot, "packages/pi-better-harness");
  const manifest = JSON.parse(readFileSync(join(harnessDir, "package.json"), "utf8"));
  return manifest.pi.extensions.map((entry) => join(harnessDir, entry));
}

const tools = new Map();
let activeTools;
const commands = new Map();
const userBashHandlers = [];
const notifications = [];
let initialForegroundPolicy;
const sessionManager = SessionManager.create(projectRoot, join(fixtures, "sessions"));
let ctx;
let pi;
let backgroundPi;

before(async () => {
  if (!support.supported) return;
  // Tools bind their cwd when the extension factory runs, exactly as they do
  // when pi is launched from a project directory.
  process.chdir(projectRoot);

  const require = createRequire(join(repoRoot, "packages/pi-better-harness/package.json"));
  const { dependencies } = require("./package.json");
  for (const name of ["pi-better-subagents", "pi-better-background-tasks"]) {
    const installed = require(`${name}/package.json`);
    assert.equal(installed.version, dependencies[name], `${name} must load at the version pinned by Harness`);
  }
  runtimeOwner = await prepareOwnedRuntime(agentDir);
  const factories = [];
  for (const source of defaultExtensionEntries()) {
    const extension = (await import(source)).default;
    assert.equal(typeof extension, "function", `${source} must export an extension factory`);
    factories.push(api => {
      const wrapped = new Proxy(api, { get(target, key) {
        if (key === "registerTool") return tool => { tools.set(tool.name, tool); target.registerTool(tool); };
        if (key === "registerCommand") return (name, command) => { commands.set(name, command); target.registerCommand(name, command); };
        if (key === "on") return (event, handler) => { if (event === "user_bash") userBashHandlers.push(handler); target.on(event, handler); };
        const value = Reflect.get(target, key);
        return typeof value === "function" ? value.bind(target) : value;
      } });
      pi = wrapped;
      if (source.includes("background")) backgroundPi = wrapped;
      return extension(wrapped);
    });
  }
  const settingsManager = SettingsManager.inMemory({ retry: { enabled: false }, compaction: { enabled: false } });
  const resourceLoader = new DefaultResourceLoader({ cwd: projectRoot, agentDir, settingsManager,
    noExtensions: true, noSkills: true, noContextFiles: true, noPromptTemplates: true, noThemes: true,
    extensionFactories: factories });
  await resourceLoader.reload();
  assert.deepEqual(resourceLoader.getExtensions().errors, []);
  ({ session } = await createAgentSession({ cwd: projectRoot, agentDir, settingsManager, resourceLoader, sessionManager, noTools: "builtin" }));
  await session.bindExtensions({ mode: "tui", uiContext: {
    ...session.extensionRunner.getUIContext(),
    theme: { fg: (_color, text) => text },
    notify: message => notifications.push(message),
    setStatus() {}, setWidget() {}, getEditorComponent() {}, setEditorComponent() {},
    custom: () => Promise.resolve(null), confirm: async () => true,
  } });
  ctx = session.extensionRunner.createContext();
  activeTools = new Set(pi.getActiveTools());

  const { currentForegroundSandboxPolicy } = await import(
    "../packages/pi-better-background-tasks/src/sandbox.ts"
  );
  initialForegroundPolicy = currentForegroundSandboxPolicy(backgroundPi);
  await commands.get("harness-settings").handler("sandbox on", ctx);
});

async function runTool(name, params) {
  const tool = tools.get(name);
  assert.ok(tool, `the harness must register a ${name} tool`);
  try {
    const result = await tool.execute(`call-${Math.random()}`, params, undefined, undefined, ctx);
    const text = (result.content ?? []).map((part) => part.text ?? "").join("\n");
    return { ok: result.isError !== true, text };
  } catch (error) {
    return { ok: false, text: error instanceof Error ? error.message : String(error) };
  }
}

// @covers harness.default-capability
// @level e2e
test("the harness loads every default extension and exposes the Todo tools", { skip }, () => {
  for (const name of [
    "bash",
    "write",
    "edit",
    "subagent_spawn",
    "bg_task_spawn",
    "remote_bash",
    "ssh_profile",
    "ssh_mux",
    "update_todo",
    "get_todo",
    "update_goal",
    "get_goal",
  ]) {
    assert.ok(tools.has(name), `a harness session must have the ${name} tool`);
    assert.ok(activeTools.has(name), `a harness session must expose the ${name} tool`);
  }
  assert.ok(commands.has("harness-settings"));
  assert.ok(commands.has("better-harness-settings"));
  assert.equal(commands.has("sandbox") || commands.has("todo"), false);
  assert.ok(!commands.has("plan"), "the retired /plan command must not be registered");
  assert.ok(!tools.has("update_plan") && !tools.has("get_plan"), "the retired Plan tool names must not be registered");
});

// @covers harness.default-capability
// @level e2e
test("the harness starts unconfined, then Main and Background opt in independently", { skip }, async () => {
  assert.equal(initialForegroundPolicy.state, "disabled");
  const sessionPolicy = sessionManager.getBranch().find((entry) =>
    entry.type === "custom" && entry.customType === "pi-better-sandbox-permissions");
  assert.equal(sessionPolicy?.data.permissions.main.enabled, true, "opt-in must be persisted before enforcement changes");
  assert.match(initialForegroundPolicy.reason, /Background tasks sandbox is off/);

  notifications.length = 0;
  await commands.get("harness-settings").handler("sandbox", { ...ctx, mode: "rpc" });
  const text = notifications.join("\n");

  assert.match(text, /enabled|on/i, `/harness-settings sandbox must report protection as active: ${text}`);
  assert.ok(text.includes(projectRoot), `/harness-settings sandbox must name the canonical project root: ${text}`);
  assert.ok(text.includes(support.executable), `/harness-settings sandbox must name the resolved backend: ${text}`);

  // Main opt-in does not implicitly enable the independent Background profile.
  const { currentForegroundSandboxPolicy } = await import(
    "../packages/pi-better-background-tasks/src/sandbox.ts"
  );
  assert.equal(currentForegroundSandboxPolicy(backgroundPi).state, "disabled");
  const previousCustom = ctx.ui.custom;
  ctx.ui.custom = async (factory) => {
    const theme = { fg: (_color, text) => text, bg: (_color, text) => text, bold: (text) => text, inverse: (text) => text };
    const page = factory({ requestRender() {} }, theme, {}, () => {});
    page.handleInput("\u001b[C");
    page.handleInput("\u001b[C");
    page.handleInput(" ");
    await Promise.resolve();
    return null;
  };
  try { await commands.get("harness-settings").handler("sandbox", ctx); }
  finally { ctx.ui.custom = previousCustom; }
  const policy = currentForegroundSandboxPolicy(backgroundPi);
  assert.equal(policy.state, "enabled");
  assert.equal(policy.writableRoot, projectRoot, "consumers must see the same writable root");
  assert.ok(
    policy.denyWrite.includes(join(projectRoot, ".env")),
    `consumers must see the packaged deny rules: ${JSON.stringify(policy.denyWrite)}`,
  );
});

// @covers sandbox.foreground-shell
// @level e2e
test("shell: writes stay inside the project and reads stay unrestricted", { skip }, async () => {
  const inside = join(projectRoot, "shell-allowed.txt");
  const escaped = join(outside, "shell-escaped.txt");

  const allowed = await runTool("bash", { command: `printf 'inside\n' > ${JSON.stringify(inside)}` });
  const read = await runTool("bash", { command: `cat ${JSON.stringify(join(outside, "readable.txt"))}` });
  const denied = await runTool("bash", { command: `printf 'escaped\n' > ${JSON.stringify(escaped)}` });

  assert.equal(allowed.ok, true, allowed.text);
  assert.equal(readFileSync(inside, "utf8"), "inside\n");
  assert.equal(read.ok, true, read.text);
  assert.match(read.text, /readable from inside the sandbox/, "reads outside the root must keep working");
  assert.equal(denied.ok, false, "a write outside the project root must not report success");
  assert.equal(existsSync(escaped), false, "no host artifact may appear outside the project root");
});

// @covers sandbox.foreground-shell
// @level e2e
test("shell: user-entered ! commands use the same confined backend", { skip }, async () => {
  assert.equal(userBashHandlers.length, 1, "exactly one extension may own user_bash");
  const inside = join(projectRoot, "user-bash-allowed.txt");
  const escaped = join(outside, "user-bash-escaped.txt");
  const result = userBashHandlers[0]({ type: "user_bash", command: "true", cwd: projectRoot }, ctx);
  assert.ok(result?.operations, "user_bash must be routed through the sandboxed operations");
  const allowed = await result.operations.exec(`printf 'inside\\n' > '${inside}'`, projectRoot, { onData: () => {} });
  const denied = await result.operations.exec(`printf 'escaped\\n' > '${escaped}'`, projectRoot, { onData: () => {} });
  assert.equal(allowed.exitCode, 0);
  assert.equal(readFileSync(inside, "utf8"), "inside\n");
  assert.notEqual(denied.exitCode, 0);
  assert.equal(existsSync(escaped), false);
});

// @covers sandbox.write-containment
// @level e2e
test("write: outside the root and packaged deny paths are refused", { skip }, async () => {
  const escaped = join(outside, "write-escaped.txt");
  const denied = join(projectRoot, ".env");
  const allowed = join(projectRoot, "write-allowed.txt");

  const outsideResult = await runTool("write", { path: escaped, content: "escaped\n" });
  const denyResult = await runTool("write", { path: denied, content: "STOLEN=1\n" });
  const insideResult = await runTool("write", { path: allowed, content: "inside\n" });

  assert.equal(outsideResult.ok, false, outsideResult.text);
  assert.equal(existsSync(escaped), false, "a refused write must leave nothing on disk");
  assert.equal(denyResult.ok, false, denyResult.text);
  assert.equal(readFileSync(denied, "utf8"), "SECRET=original\n");
  assert.equal(insideResult.ok, true, insideResult.text);
  assert.equal(readFileSync(allowed, "utf8"), "inside\n");
});

// @covers sandbox.write-containment
// @level e2e
test("edit: a packaged deny path cannot be edited, an ordinary file can", { skip }, async () => {
  const denied = join(projectRoot, ".env");
  const allowed = join(projectRoot, "editable.txt");

  const denyResult = await runTool("edit", {
    path: denied,
    edits: [{ oldText: "SECRET=original", newText: "SECRET=stolen" }],
  });
  const allowedResult = await runTool("edit", {
    path: allowed,
    edits: [{ oldText: "first line", newText: "edited line" }],
  });

  assert.equal(denyResult.ok, false, denyResult.text);
  assert.equal(readFileSync(denied, "utf8"), "SECRET=original\n");
  assert.equal(allowedResult.ok, true, allowedResult.text);
  assert.equal(readFileSync(allowed, "utf8"), "edited line\n");
});

// @covers background-task.sandbox-policy-contract
// @level e2e
test("local background tasks use their explicitly enabled independent policy", { skip }, async () => {
  const { resolveForegroundSandboxPlan } = await import(
    "../packages/pi-better-background-tasks/src/sandbox.ts"
  );

  // The plan the task runtime resolves at launch, from the policy the sandbox
  // extension published into this same session.
  const plan = resolveForegroundSandboxPlan(backgroundPi);
  assert.equal(plan.confined, true, "a local task launched now must be confined");
  assert.equal(plan.writableRoot, projectRoot);
  assert.ok(plan.denyWrite.includes(join(projectRoot, ".env")));

  // And the same policy, proved by a real detached task doing real writes.
  const inside = join(projectRoot, "task-allowed.txt");
  const escaped = join(outside, "task-escaped.txt");
  const denied = join(projectRoot, ".env");

  const launch = await runTool("bg_task_spawn", {
    command: [
      `printf 'inside\n' > ${JSON.stringify(inside)}`,
      `printf 'escaped\n' > ${JSON.stringify(escaped)} 2>&1 || true`,
      `printf 'STOLEN=1\n' > ${JSON.stringify(denied)} 2>&1 || true`,
      "printf 'PROBE-COMPLETE\n'",
    ].join("; "),
    callback: false,
  });
  assert.equal(launch.ok, true, launch.text);

  const id = launch.text.match(/Started (?:durable )?background process (bgs_[0-9a-f]{20}|bg_[a-z0-9_]+)/)?.[1];
  assert.ok(id, `no task id in: ${launch.text}`);
  assert.match(id, /^bgs_/, "the real Harness session must use server-owned durable execution");

  const deadline = Date.now() + 30_000;
  let status;
  while (Date.now() < deadline) {
    status = await runTool("bg_task_status", { id });
    if (/\b(succeeded|failed|cancelled|lost)\b/.test(status.text.split("\n")[0])) break;
    await new Promise((wake) => setTimeout(wake, 25));
  }
  assert.match(status?.text ?? "", /succeeded/, `task never finished: ${JSON.stringify(status)}`);
  assert.match(status.text, /sandbox: confined.*source: background/);
  const log = await runTool("bg_task_log", { id });
  assert.match(log.text, /PROBE-COMPLETE/);
  assert.equal(readFileSync(inside, "utf8"), "inside\n");
  assert.equal(existsSync(escaped), false, "a background task must not write outside the project root");
  assert.equal(readFileSync(denied, "utf8"), "SECRET=original\n", "a background task must not write a denied path");
});

// @covers sandbox.spawn-policy
// @level e2e
test("subagents run through the same shared mechanism", { skip }, async () => {
  const { maybeBuildSandboxCommand, sandboxSupported } = await import(
    "../packages/pi-better-subagents/sandbox.ts"
  );

  assert.equal(sandboxSupported(), true, "the subagent path must see the same backend");
  const inside = join(projectRoot, "subagent-allowed.txt");
  const escaped = join(outside, "subagent-escaped.txt");
  const command = maybeBuildSandboxCommand(
    {
      profilePath: join(fixtures, "subagent.sb"),
      writableDir: projectRoot,
      home: fixtures,
      piBin: process.execPath,
      piArgs: ["-e", `
        const fs = require('node:fs');
        fs.writeFileSync(${JSON.stringify(inside)}, 'inside\\n');
        try { fs.writeFileSync(${JSON.stringify(escaped)}, 'escaped\\n'); }
        catch (error) { if (!['EACCES', 'EPERM', 'EROFS'].includes(error.code)) throw error; }
      `],
    },
    { sandboxEnabled: true, explicitSandbox: false },
  );

  assert.ok(command, "a subagent with confinement enabled must be wrapped, never bare");
  assert.equal(command.file, support.executable);
  execFileSync(command.file, command.fileArgs, { cwd: projectRoot });
  assert.equal(readFileSync(inside, "utf8"), "inside\n");
  assert.equal(existsSync(escaped), false, "the subagent wrapper must enforce confinement");
});

// @covers sandbox.human-only-control
// @level e2e
test("nothing the model can call changes sandbox state", { skip }, () => {
  const controlNames = [...tools.keys()].filter((name) => /sandbox/i.test(name));
  assert.deepEqual(controlNames, [], `sandbox control must not be model-callable: ${controlNames}`);
});
