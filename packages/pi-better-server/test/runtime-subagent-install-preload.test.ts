import assert from "node:assert/strict";
import { execFile, fork, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createRequire } from "node:module";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { gzipSync } from "node:zlib";
import { build } from "esbuild";
import { digest, nodeDistribution, stable } from "../scripts/private-runtime/format.ts";
import { inspectDaemonOwner, ownerIsAlive, ownerIdentityVerified } from "../src/daemon-owner.ts";
import { createServerArtifact, decodeServerArtifact, ownPackageDir } from "../src/startup/artifact.ts";
import type { ActivationResult, RuntimePlatform, StagedRuntime } from "../src/startup/managed-types.ts";
import { makeEnv, waitFor } from "./helpers.ts";
import { privateRuntimeNode } from "./private-runtime-node.ts";
import { stageDependencies } from "./support/staged-dependencies.ts";
import { continuationModels, startContinuationModel } from "./support/subagent-offline-model.ts";
import { readBoundedTail } from "../../pi-better-subagents/shared-log-utils.ts";

const { observeFixtureChild, stopFixtureChild } = await import(String("../../pi-better-subagents/tests/fixture-child.mjs"));

test("npm postinstall detaches preparation, tolerates failure and leaves activation explicit", async () => {
  const manifest = JSON.parse(readFileSync(join(ownPackageDir, "package.json"), "utf8"));
  assert.equal(manifest.scripts.postinstall, "node scripts/postinstall.mjs");
  assert.equal(manifest.bin["pi-better-server-install"], "scripts/install-local.mjs");
  const { agentDir, vars } = makeEnv();
  const pkg = join(agentDir, "npm", "node_modules", "pi-better-server");
  const hook = join(pkg, "scripts", "postinstall.mjs");
  mkdirSync(dirname(hook), { recursive: true });
  mkdirSync(join(pkg, "dist"));
  copyFileSync(join(ownPackageDir, "scripts/postinstall.mjs"), hook);
  const addon = join(pkg, "node_modules", "@koromix", "koffi-win32-x64", "win32_x64", "koffi.node");
  if (process.platform === "win32") {
    mkdirSync(dirname(addon), { recursive: true });
    const require = createRequire(import.meta.url);
    copyFileSync(require.resolve("@koromix/koffi-win32-x64"), join(dirname(dirname(addon)), "index.js"));
    copyFileSync(require.resolve("@koromix/koffi-win32-x64/win32_x64/koffi.node"), addon);
  }
  const entered = join(agentDir, "preparing"), release = join(agentDir, "release"), done = join(agentDir, "done");
  writeFileSync(join(pkg, "dist/install.mjs"), `
    import { existsSync, writeFileSync } from "node:fs";
    import { setTimeout } from "node:timers/promises";
    import { createRequire } from "node:module";
    export async function prepareInstalledRuntime(pkg, agent, npmConfigCwd) {
      if (process.platform === "win32") createRequire(import.meta.url)("@koromix/koffi-win32-x64");
      writeFileSync(${JSON.stringify(entered)}, JSON.stringify({ pkg, agent, npmConfigCwd, config: process.env.npm_config_globalconfig }));
      for (let i = 0; i < 500 && !existsSync(${JSON.stringify(release)}); i++) await setTimeout(20);
      writeFileSync(${JSON.stringify(done)}, "");
      throw new Error("offline");
    }`);
  const config = "${CFG_DIR}/company.npmrc";
  const env = { ...process.env, ...vars, PI_OFFLINE: "0", PI_SERVER_COMMAND: "", npm_config_offline: "false", npm_config_globalconfig: config, CFG_DIR: pkg };
  try {
    await promisify(execFile)(process.execPath, [hook], { cwd: pkg, env, timeout: 5000 });
    await waitFor("detached preparation", () => existsSync(entered) || undefined);
    assert.deepEqual(JSON.parse(readFileSync(entered, "utf8")), { pkg, agent: agentDir, npmConfigCwd: pkg, config });
    assert.equal(existsSync(done), false);
    if (process.platform === "win32") unlinkSync(addon);
  } finally { writeFileSync(release, ""); }
  await waitFor("failed preparation", () => existsSync(done) || undefined);
  await promisify(execFile)(process.execPath, [hook, "--prepare"], { cwd: pkg, env, timeout: 5000 });
});

// Seed a private release for the explicit installer to verify and reuse. Resolve
// SDK dependencies from the cache's parent directory, outside the release inventory.
function seedRelease(packageDir: string, agentDir: string, executable: string): StagedRuntime {
  const platform = `${process.platform}-${process.arch}` as RuntimePlatform;
  const artifact = createServerArtifact({ platform, packageDir });
  const installRoot = join(agentDir, "managed-runtime");
  const root = join(installRoot, "releases", artifact.build.contentId);
  const nodePath = nodeDistribution(platform).nodePath;
  const runtime = { format: 1 as const, root, installRoot, build: artifact.build, node: join(root, nodePath),
    entrypoint: join(root, "src", "cli.ts"), manifestPath: join(root, "runtime.json") };
  const inventory: Record<string, string> = {};
  const write = (path: string, bytes: Buffer | string) => {
    const target = join(root, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, bytes, { mode: 0o600 });
    inventory[path] = `0:${digest(bytes)}`;
  };
  for (const file of decodeServerArtifact(artifact).files) write(file.path, Buffer.from(file.data, "base64"));
  write("artifact.gz", artifact.bytes);
  write("managed-build.json", stable(runtime.build));
  write("runtime.json", stable(runtime));
  mkdirSync(dirname(runtime.node), { recursive: true });
  copyFileSync(executable, runtime.node);
  chmodSync(runtime.node, 0o700);
  inventory[nodePath] = `${0o100}:${digest(readFileSync(runtime.node))}`;
  writeFileSync(join(root, "integrity.json"), stable(inventory));
  stageDependencies(installRoot);
  // Compatibility jobs install Server dependencies under the package and SDK peers at the prefix root.
  const serverDependencies = join(ownPackageDir, "node_modules");
  if (existsSync(serverDependencies)) symlinkSync(serverDependencies, join(dirname(root), "node_modules"), "dir");
  return runtime;
}

test("Auto selects the matching sealed Managed release without a foreground copy", {
  skip: process.platform === "win32" ? "POSIX fixture uses mode bits" : false,
}, async () => {
  const { agentDir } = makeEnv();
  const { node } = privateRuntimeNode();
  const runtime = seedRelease(ownPackageDir, agentDir, node);
  const npm = join(agentDir, "npm"), modules = join(npm, "node_modules");
  const installed = join(modules, "pi-better-harness"), server = join(modules, "pi-better-server");
  mkdirSync(installed, { recursive: true });
  mkdirSync(join(server, "runtime-artifacts"), { recursive: true });
  await build({ entryPoints: [join(ownPackageDir, "src/startup/install-local.ts")], bundle: true, platform: "node",
    format: "esm", target: "node22", outfile: join(server, "dist/install.mjs") });
  const version = runtime.build.serverVersion;
  const packages = { "node_modules/pi-better-harness": { version: "1", dependencies: { "pi-better-server": version } },
    "node_modules/pi-better-server": { version } };
  for (const [path, value] of Object.entries(packages)) writeFileSync(join(npm, path, "package.json"), JSON.stringify(value));
  writeFileSync(join(server, "runtime-artifacts", runtime.build.platform + ".build.gz"),
    gzipSync(JSON.stringify({ build: runtime.build }).slice(0, -1)));
  for (const file of ["runtime.json", "managed-build.json", "integrity.json", "src/runtime/embedded.ts", "src/runtime/query-worker.mjs"]) {
    chmodSync(join(runtime.root, file), 0o400);
  }
  const lock = JSON.stringify({ lockfileVersion: 3, packages });
  writeFileSync(join(npm, "package-lock.json"), lock);
  writeFileSync(join(modules, ".package-lock.json"), lock);
  const { preparedServerRoot } = await import("../src/startup/install-local.ts");
  assert.equal(preparedServerRoot(server, agentDir, "0.0.0"), undefined);
  const { retainForegroundGeneration, embeddedEntry } = await import(String("../../pi-better-harness/extensions/runtime-generation/generation.ts"));
  const foreground = await retainForegroundGeneration(agentDir, installed);
  assert.equal(embeddedEntry(foreground), join(runtime.root, "src/runtime/embedded.ts"));
  assert.equal(existsSync(join(agentDir, "runtime-generations-wave0")), false);
  assert.equal(await retainForegroundGeneration(agentDir, installed), foreground);
  chmodSync(join(runtime.root, "src/runtime/embedded.ts"), 0o600);
  assert.throws(() => preparedServerRoot(server, agentDir, version), /Unsafe published Server file/);
});

test("managed workers and a later retry deliver to the original session after the installer preload disappears", {
  timeout: 65_000,
  skip: process.platform === "win32" ? "This fixture uses POSIX daemon ownership and signals" : false,
}, async t => {
  const { node } = privateRuntimeNode();
  const { root, agentDir, serverDir, cwd, vars } = makeEnv();
  const packageDir = join(agentDir, "npm", "node_modules", "pi-better-server");
  mkdirSync(packageDir, { recursive: true });
  mkdirSync(join(packageDir, "scripts"));
  for (const path of ["package.json", "src", "scripts/private-runtime", "scripts/install-local.mjs"]) {
    cpSync(join(ownPackageDir, path), join(packageDir, path), { recursive: true });
  }
  await build({ entryPoints: [join(ownPackageDir, "src/startup/install-local.ts")], bundle: true,
    platform: "node", format: "esm", target: "node22", outfile: join(packageDir, "dist/install.mjs") });
  const runtime = seedRelease(packageDir, agentDir, node);

  const entered = join(cwd, "entered"), release = join(cwd, "release");
  const model = await startContinuationModel(cwd);
  let parent: ChildProcess | undefined;
  t.after(async () => {
    try {
      if (parent) {
        try { await stopFixtureChild(parent, { stop: true }); }
        finally {
          if (parent.exitCode === null && parent.signalCode === null) {
            const exited = once(parent, "exit");
            parent.kill("SIGKILL");
            await exited;
          }
        }
      }
    } finally {
      try {
        for (const lock of ["daemon-owner", "guardian-owner", "activation-owner"]) {
          const state = inspectDaemonOwner(serverDir, lock);
          if (state.status !== "live") continue;
          // The guardian may already be exiting after the daemon's clean stop.
          // Signal only a verified owner, and require observed exit in either case.
          if (ownerIdentityVerified(state.owner)) {
            try { process.kill(state.owner.pid, "SIGTERM"); }
            catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
          }
          await waitFor(`fixture ${lock} ${state.owner.pid} to exit`, () => !ownerIsAlive(state.owner), 8000);
        }
      } finally {
        await model.close();
      }
    }
  });
  writeFileSync(join(agentDir, "models.json"), JSON.stringify(continuationModels(model.baseUrl)));
  writeFileSync(join(agentDir, "auth.json"), JSON.stringify({ openai: { type: "api_key", key: "offline-fixture" } }));
  writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ piBetterHarness: { subagents: {
    defaultTools: "read", maxConcurrent: 1,
    providerExtensions: { openai: new URL("./support/subagent-offline-model.ts", import.meta.url).pathname },
  } } }));
  writeFileSync(release, "release");

  const env: NodeJS.ProcessEnv = { ...vars, PATH: process.env.PATH, HOME: root, TMPDIR: root, TMP: root, TEMP: root,
    PI_SUBAGENT_DURABLE_DIR: join(agentDir, "subagents"), PI_SANDBOX_RECOVERY_SNAPSHOT: "off",
    PI_SERVER_DAEMON_IDLE_MS: "0", PI_SERVER_SESSION_IDLE_MS: "0", PI_OFFLINE: "1",
    LAUNCH_BACKGROUND: "1", LAUNCH_WORKSPACE: cwd, LAUNCH_ENTERED: entered, LAUNCH_RELEASE: release,
    CONTINUATION_CONTEXT: JSON.stringify({ sessionId: "installer-preload-parent", sessionDir: join(root, "sessions") }),
  };
  const preload = join(cwd, ".tmp", "pi-update-use-cached-node-20261207.mjs");
  const witness = join(root, "preload-ran");
  const installer = join(packageDir, "scripts/install-local.mjs");
  const envProbe = join(cwd, "env-probe.mjs");
  const npmCredentials = {
    NPM_TOKEN: "fixture-only",
    Node_Auth_Token: "fixture-only",
    "npm_config_//mirror.example.invalid/npm/:_authToken": "fixture-only",
    NPM_CONFIG_HTTPS_PROXY: "http://fixture-user:fixture-pass@127.0.0.1:9",
  };
  const credentialNames = Object.keys(npmCredentials);
  writeFileSync(envProbe, `import {writeFileSync} from "node:fs";
    import {join} from "node:path";
    function record(role) {
      writeFileSync(join(${JSON.stringify(root)}, role + "-env.json"), JSON.stringify({
        credentials: ${JSON.stringify(credentialNames)}.filter(key => Object.hasOwn(process.env, key)),
        workspace: process.env.LAUNCH_WORKSPACE,
      }));
    }
    if (process.argv[1] === ${JSON.stringify(installer)}) record("installer");
    if (process.argv[1] === ${JSON.stringify(runtime.entrypoint)}) {
      if (process.argv[2] === "activate") record("activation");
      if (process.argv[2] === "--agent") record("daemon");
    }
  `);
  mkdirSync(dirname(preload));
  writeFileSync(preload, `import {writeFileSync} from "node:fs";
    if (process.argv[1] === ${JSON.stringify(installer)}) writeFileSync(${JSON.stringify(witness)}, String(process.pid));
  `);
  const { stdout } = await promisify(execFile)(node, [installer], {
    cwd, env: { ...env, ...npmCredentials, NODE_OPTIONS: `--import=${pathToFileURL(preload).href} --import=${pathToFileURL(envProbe).href}` },
    timeout: 25_000, signal: t.signal,
  });
  assert.ok(existsSync(witness), "the explicit installer loaded the temporary module");
  const installed = JSON.parse(stdout) as ActivationResult;
  assert.equal(installed.status, "ready", `${stdout}\n${readBoundedTail(join(serverDir, "activation.log"), 4096).text}`);
  assert.equal(installed.readiness.hello.build?.contentId, runtime.build.contentId);
  const initialOwner = inspectDaemonOwner(serverDir);
  assert.equal(initialOwner.status, "live");
  assert.equal(initialOwner.owner.token, installed.readiness.hello.instanceId);
  const observedEnv = (role: string) => JSON.parse(readFileSync(join(root, `${role}-env.json`), "utf8"));
  assert.deepEqual(observedEnv("installer"), { credentials: credentialNames, workspace: cwd });
  for (const role of ["activation", "daemon"]) {
    assert.deepEqual(observedEnv(role), { credentials: [], workspace: cwd }, `${role} environment`);
  }
  unlinkSync(preload);

  const foreground = fork(new URL("./support/subagent-launch-sdk.mjs", import.meta.url), [], {
    execPath: node, execArgv: ["--import", "tsx"], env, stdio: ["ignore", "ignore", "pipe", "ipc"],
  });
  parent = foreground;
  const parentExit = observeFixtureChild(foreground);
  const replies = new Map();
  foreground.on("message", (message: any) => {
    if (message.ready) replies.set("ready", message);
    else if (message.id !== undefined) replies.set(message.id, message);
  });
  const receive = (id: string) => waitFor(`SDK foreground reply ${id}`, () => {
    assert.equal(foreground.exitCode, null, parentExit.stderr);
    assert.equal(foreground.signalCode, null, parentExit.stderr);
    return replies.get(id);
  });
  const { sessionId, sessionFile } = await receive("ready");
  assert.equal(sessionId, "installer-preload-parent");
  assert.ok(sessionFile.startsWith(join(root, "sessions") + "/"), "callback recipient is a saved fixture session");

  let firstId: string | undefined;
  for (const key of ["initial-launch", "delayed-retry"]) {
    await t.test(key, async () => {
      assert.ok(!existsSync(preload));
      if (key === "delayed-retry") {
        const fired = join(cwd, "retry-fired");
        foreground.send({ id: "retry-timer", key: "retry-timer", tool: "bg_task_spawn", params: {
          shell: false, callback: true, argv: [node, "-e",
            `setTimeout(() => require('node:fs').writeFileSync(process.argv[1], 'ready'), 100)`, fired],
        } });
        const timer = await receive("retry-timer");
        assert.equal(timer.error, undefined, timer.stack);
        assert.ok(timer.result.details.operationId, JSON.stringify(timer.result));
        const eventId = `background-terminal:${timer.result.details.operationId}`;
        const receipt = await waitFor("retry timer callback in the original session", () => {
          if (!existsSync(sessionFile)) return;
          const lines = readFileSync(sessionFile, "utf8").split("\n");
          return lines.slice(0, -1).filter(line => line.includes(eventId)).map(line => JSON.parse(line)).find(entry =>
            entry.type === "custom_message" && entry.customType === "background-completion-batch"
              && entry.details?.completionEventIds?.includes(eventId));
        });
        assert.match(receipt.content, /status=succeeded/);
        assert.equal(readFileSync(fired, "utf8"), "ready");
      }
      foreground.send({ id: key, key, params: { prompt: "Execute the installer preload fixture", model: "openai/gpt-4.1",
        callback: true, tools: "read", skills: [] } });
      const reply = await receive(key);
      assert.equal(reply.error, undefined, reply.stack ?? parentExit.stderr);
      assert.equal(reply.result.details.launched, true, JSON.stringify(reply.result));
      const id = reply.result.details.runId;
      if (key === "initial-launch") firstId = id;
      else assert.notEqual(id, firstId, "the retry must launch a new worker");
      const runDir = join(root, "pi-better-subagents", "runs", id);
      const metaPath = join(runDir, "meta.json");
      const meta = await waitFor(`terminal state for ${id}`, () => {
        if (!existsSync(metaPath)) return;
        const current = JSON.parse(readFileSync(metaPath, "utf8"));
        return !["running", "orphaned"].includes(current.status) && current;
      });
      const output = readBoundedTail(join(runDir, "output.log"), 4096);
      assert.equal(meta.status, "completed", `Managed worker ${id} after preload removal:\n${output.error ?? output.text}`);
      assert.ok(existsSync(`${entered}.${meta.pid}`), `worker ${id} reached the offline provider`);
      const callback = await waitFor(`completion callback for ${id} in session ${sessionId}`, () => {
        if (!existsSync(sessionFile)) return;
        const lines = readFileSync(sessionFile, "utf8").split("\n");
        return lines.slice(0, -1).filter(line => line.includes(id)).map(line => JSON.parse(line)).find(entry =>
          entry.type === "custom_message" && entry.customType === "background-completion-batch"
            && entry.content.includes(`subagent_result id=${JSON.stringify(id)}`));
      });
      assert.match(callback.content, /status=succeeded/);
      assert.deepEqual(inspectDaemonOwner(serverDir), initialOwner, "the server started by the installer handled the launch and callback");
    });
  }
});
