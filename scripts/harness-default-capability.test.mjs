/**
 * Check that the development manifest, installer and published bundle agree.
 * Packaging assertions inspect npm's output so source formatting and workflow
 * wording cannot stand in for a loadable extension in the tarball.
 */

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import test from "node:test";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { DefaultResourceLoader } from "@earendil-works/pi-coding-agent";

import { NODE_DISTRIBUTIONS } from "../packages/pi-better-server/scripts/private-runtime/format.ts";
import { createServerArtifact, decodeServerArtifact, readPackagedServerArchive } from "../packages/pi-better-server/src/startup/artifact.ts";
import { componentPackages } from "../packages/pi-better-harness/lib/cli.mjs";
import {
  selectPackedResult,
  stageHarnessDependencies,
  stagedPackageNames,
} from "./stage-harness-dependencies.mjs";

const repoRoot = resolve(import.meta.dirname, "..");
const harnessDir = join(repoRoot, "packages/pi-better-harness");

const readJson = (path) => JSON.parse(readFileSync(join(repoRoot, path), "utf8"));
const rootManifest = readJson("package.json");
const harnessManifest = readJson("packages/pi-better-harness/package.json");
const sandboxManifest = readJson("packages/pi-better-sandbox/package.json");


// @covers harness.default-capability
// @level integration
test("the root development manifest loads the sandbox extension", () => {
  const entry = "./packages/pi-better-sandbox/index.ts";
  assert.ok(
    rootManifest.pi.extensions.includes(entry),
    `pi install . must load the sandbox; got ${JSON.stringify(rootManifest.pi.extensions)}`,
  );
  for (const extension of rootManifest.pi.extensions) {
    assert.ok(existsSync(join(repoRoot, extension)), `${extension} does not exist`);
  }
  assert.ok(
    rootManifest.pi.extensions.includes("./packages/pi-better-ssh/src/index.ts"),
    "pi install . must load synchronous SSH tools",
  );
});

// @covers harness.default-capability
// @level integration
test("the installer and bundle declare the same managed components", () => {
  assert.ok(
    componentPackages.includes("pi-better-sandbox"),
    `the installer must manage the sandbox; got ${JSON.stringify(componentPackages)}`,
  );

  assert.deepEqual(
    [...componentPackages].sort(),
    [...harnessManifest.bundledDependencies, "pi-better-server"].sort(),
    "the installer manages the bundled extensions and the shared server dependency",
  );
  assert.ok(componentPackages.includes("pi-better-server"));
  for (const consumer of ["pi-better-subagents", "pi-better-background-tasks"]) {
    assert.equal(readJson(`packages/${consumer}/package.json`).dependencies["pi-better-server"], harnessManifest.dependencies["pi-better-server"]);
  }
  assert.ok(!componentPackages.includes("pi-better-model-router"));
});

// @covers harness.default-capability
// @level integration
test("Outcome & Todo belongs to Harness and Plan is retired", () => {
  assert.ok(rootManifest.pi.extensions.includes("./packages/pi-better-harness/extensions/task-context/index.ts"));
  assert.ok(harnessManifest.pi.extensions.includes("extensions/task-context/index.ts"));
  assert.ok(!componentPackages.includes("pi-better-plan"));
  assert.equal(harnessManifest.dependencies["pi-better-plan"], undefined);
  assert.ok(!harnessManifest.bundledDependencies.includes("pi-better-plan"));
  const retired = readJson("packages/pi-better-plan/package.json");
  assert.equal(retired.private, true);
  assert.equal(retired.pi, undefined);
  assert.ok(!retired.keywords.includes("pi-package"));
});

// @covers harness.default-capability
// @level integration
test("every managed component is pinned at its workspace version", () => {

  for (const packageName of componentPackages) {
    const workspaceVersion = readJson(`packages/${packageName}/package.json`).version;
    assert.equal(
      harnessManifest.dependencies[packageName],
      workspaceVersion,
      `${packageName} is pinned at ${harnessManifest.dependencies[packageName]} but the workspace is at ${workspaceVersion}`,
    );
    if (!harnessManifest.bundledDependencies.includes(packageName)) continue;
    const component = readJson(`packages/${packageName}/package.json`);
    for (const [dependency, version] of Object.entries(component.dependencies ?? {})) {
      if (componentPackages.includes(dependency)) continue;
      assert.equal(
        harnessManifest.dependencies[dependency],
        version,
        `${packageName} needs ${dependency}@${version} at install time`,
      );
    }
  }
});

// @covers sandbox.no-launcher
// @level unit
test("the sandbox package ships no launcher executable", () => {
  assert.equal(sandboxManifest.bin, undefined, "users invoke ordinary `pi`; there is no launcher");
  assert.ok(!existsSync(join(repoRoot, "packages/pi-better-sandbox/bin")));
});

// @covers harness.default-capability
// @level integration
test("the bundled tarball loads the default extensions and shares one verified server archive per platform", async t => {
  // The staging scope and the declared bundle must be the same packages, so a
  // retired component (Plan) cannot linger in either list.
  assert.deepEqual(
    [...stagedPackageNames].sort(),
    [...harnessManifest.bundledDependencies].sort(),
    "the staging helper must pack exactly the bundled dependencies",
  );

  // A fresh checkout has no Harness node_modules, and npm only runs `prepack`
  // when lifecycle scripts are enabled. Stage explicitly so the artifact below
  // does not depend on leftovers or on the caller's npm configuration.
  stageHarnessDependencies({ ignoreScripts: true });
  assert.ok(
    !existsSync(join(harnessDir, "node_modules", "pi-better-plan")),
    "pi-better-plan is retired and must not stay staged in the bundle",
  );

  const workDir = mkdtempSync(join(tmpdir(), "pi-better-harness-tarball-"));
  try {
    const stdout = execFileSync(
      "npm",
      [
        "pack",
        "--json",
        "--pack-destination",
        workDir,
        // Staging above already produced the bundled tree; running the Harness
        // prepack here would only re-stage (and re-sync other packages) mid-test.
        "--ignore-scripts",
        "-w",
        "packages/pi-better-harness",
      ],
      { cwd: repoRoot, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    );
    const pack = selectPackedResult(stdout);
    assert.ok(pack?.filename, `npm pack reported no tarball: ${stdout.slice(0, 500)}`);

    // Unpack the real tarball: these assertions describe what a user installs,
    // not what happens to sit in the working tree.
    const modulesDir = join(workDir, "project", "node_modules");
    const unpackedDir = join(modulesDir, "pi-better-harness");
    mkdirSync(unpackedDir, { recursive: true });
    execFileSync(
      "tar",
      ["-xzf", join(workDir, pack.filename), "--strip-components=1", "-C", unpackedDir],
      { stdio: "inherit" },
    );

    const packed = pack.files.map((file) => file.path);
    const packedManifest = JSON.parse(readFileSync(join(unpackedDir, "package.json"), "utf8"));
    for (const dependency of ["pi-better-model-router", "pi-ollama-cloud"]) {
      assert.equal(packedManifest.dependencies[dependency], undefined);
      assert.ok(!packed.some((path) => path.startsWith(`node_modules/${dependency}/`)));
    }
    assert.ok(!packed.some((path) => path.startsWith("extensions/model-router/")));

    const carries = (path) => {
      assert.ok(packed.includes(path), `bundled tarball is missing ${path}:\n${packed.join("\n")}`);
      assert.ok(existsSync(join(unpackedDir, path)), `${path} is listed but absent from the unpacked tarball`);
    };

    // The server is an ordinary exact dependency. npm can use the same installed
    // package when Pi also registers the standalone remote extensions.
    assert.ok(!packed.some(path => path.startsWith("node_modules/pi-better-server/")));
    assert.ok(!packed.some(path => path.includes("/runtime-client/artifacts/") && path.endsWith(".gz")));
    const server = selectPackedResult(execFileSync("npm", ["pack", "--ignore-scripts", "--json", "--pack-destination", workDir, "-w", "pi-better-server"], { cwd: repoRoot, encoding: "utf8" }));
    const serverDir = join(modulesDir, "pi-better-server");
    mkdirSync(serverDir);
    execFileSync("tar", ["-xzf", join(workDir, server.filename), "--strip-components=1", "-C", serverDir]);
    assert.equal(server.version, packedManifest.dependencies["pi-better-server"]);
    for (const platform of Object.keys(NODE_DISTRIBUTIONS)) {
      assert.ok(!existsSync(join(serverDir, "runtime-artifacts", `${platform}.gz`)), `duplicated source for ${platform}`);
      const bytes = readPackagedServerArchive(serverDir, platform);
      if (platform === "linux-x64") {
        const remote = createServerArtifact({ platform, packageDir: serverDir });
        assert.ok(remote.bytes.equals(bytes), "remote setup builds the same artifact from the published server sources");
      }
      for (const consumer of ["pi-better-subagents", "pi-better-background-tasks"]) {
        const client = join(unpackedDir, "node_modules", consumer, "runtime-client");
        const manifest = JSON.parse(readFileSync(join(client, "artifacts", `${platform}.json`), "utf8"));
        const { build } = decodeServerArtifact({ ...manifest, bytes });
        assert.equal(build.platform, platform);
        assert.equal(build.serverVersion, packedManifest.dependencies["pi-better-server"]);
        assert.equal(createRequire(join(client, "src/runtime/client.mjs")).resolve("pi-better-server/package.json"), realpathSync(join(serverDir, "package.json")));
      }
    }

    // Pi installs packages without their host-provided SDK peers.
    const serverManifest = readJson("packages/pi-better-server/package.json");
    for (const dependency of Object.keys(serverManifest.dependencies)) {
      symlinkSync(join(repoRoot, "node_modules", dependency), join(modulesDir, dependency), "junction");
    }
    const cliPath = join(repoRoot, "node_modules", ".bin") + delimiter + process.env.PATH;
    const serverEntries = packedManifest.pi.extensions.filter(entry => entry.startsWith("extensions/server/"));
    assert.equal(serverEntries.length, 2);
    const agentDir = join(workDir, "agent");
    mkdirSync(agentDir);
    const previousFlag = process.env.PI_BETTER_SERVER_ENABLE_REMOTE;
    t.after(() => {
      if (previousFlag === undefined) delete process.env.PI_BETTER_SERVER_ENABLE_REMOTE;
      else process.env.PI_BETTER_SERVER_ENABLE_REMOTE = previousFlag;
    });
    const standaloneEntries = serverManifest.pi.extensions.map(entry => join(serverDir, entry));
    const bundledEntries = serverEntries.map(entry => join(unpackedDir, entry));
    for (const flag of [undefined, "0", "1"]) {
      if (flag === undefined) delete process.env.PI_BETTER_SERVER_ENABLE_REMOTE;
      else process.env.PI_BETTER_SERVER_ENABLE_REMOTE = flag;
      const enabled = flag === "1";
      for (const paths of [bundledEntries, standaloneEntries, [...standaloneEntries, ...bundledEntries], [...bundledEntries, ...standaloneEntries]]) {
        const loader = new DefaultResourceLoader({ cwd: workDir, agentDir, additionalExtensionPaths: paths });
        await loader.reload();
        const { errors, extensions } = loader.getExtensions();
        assert.deepEqual(errors, []);
        assert.deepEqual(extensions.flatMap(extension => [...extension.commands.keys()]).sort(), enabled ? ["better-harness-settings", "harness-settings"] : []);
        assert.equal(extensions.filter(extension => extension.handlers.has("tool_call")).length, 1, "one ownership guard per session");
      }

      const result = spawnSync(process.execPath, [join(unpackedDir, packedManifest.bin["pi-remote"]), "--help"], { encoding: "utf8", env: { ...process.env, PATH: cliPath } });
      assert.equal(result.status, enabled ? 0 : 2, result.stderr);
      assert.match(enabled ? result.stdout : result.stderr, enabled ? /pi-remote attach/ : /PI_BETTER_SERVER_ENABLE_REMOTE=1/);
    }

    for (const packageName of harnessManifest.bundledDependencies) {
      const component = readJson(`packages/${packageName}/package.json`);
      for (const entry of component.pi.extensions) {
        carries(`node_modules/${packageName}/${entry.replace(/^\.\//, "")}`);
      }
    }

    for (const dir of ["pi-better-subagents", "pi-better-background-tasks/src"]) {
      carries(`node_modules/${dir}/foreground-entry.ts`);
      carries(`node_modules/${dir}/foreground.bundle.mjs`);
    }
    // Every extension the bundle declares must load from the tarball, including
    // the Outcome & Todo helpers the Harness now owns itself.
    for (const entry of harnessManifest.pi.extensions) {
      carries(entry.replace(/^\.\//, ""));
    }

    for (const path of [
      "extensions/sandbox/index.ts",
      "extensions/ssh/index.ts",
      "extensions/task-context/index.ts",
      "extensions/task-context/outcome-state.ts",
      "extensions/task-context/plan-state.ts",
      "extensions/task-context/plan-render.ts",
      "extensions/task-context/plan-widget.ts",
      "extensions/task-context/plan-presentation.ts",
      "extensions/task-context/workflow-plan.ts",
      "extensions/task-context/workflow-plan-update.ts",
      "extensions/task-context/cancelled-rows.ts",
      "extensions/task-context/types.ts",
      "node_modules/pi-better-sandbox/index.ts",
      "node_modules/pi-better-sandbox/shared-sandbox-core.ts",
      "node_modules/pi-better-subagents/shared-sandbox-core.ts",
      "node_modules/pi-better-background-tasks/src/shared-sandbox-core.ts",
      "node_modules/pi-better-ssh/src/index.ts",
      "node_modules/pi-better-ssh/src/shared-ssh-core/index.ts",
    ]) {
      carries(path);
    }

    // Plan is retired: no staged package and no extension shim may come back.
    for (const path of packed) {
      assert.ok(
        !path.startsWith("node_modules/pi-better-plan/") && !path.startsWith("extensions/plan/"),
        `retired Plan artifact in the bundled tarball: ${path}`,
      );
    }

    // Every bundled copy of the shared mechanism is the one the private package
    // owns; a drifted copy would confine differently in the tarball than in tests.
    const canonical = readFileSync(join(repoRoot, "packages/sandbox-core/index.ts"), "utf8");
    for (const staged of [
      "node_modules/pi-better-sandbox/shared-sandbox-core.ts",
      "node_modules/pi-better-subagents/shared-sandbox-core.ts",
      "node_modules/pi-better-background-tasks/src/shared-sandbox-core.ts",
    ]) {
      const contents = readFileSync(join(unpackedDir, staged), "utf8");
      assert.ok(
        contents.endsWith(canonical),
        `${staged} in the packed tarball is not the canonical sandbox-core source`,
      );
    }

    assert.ok(
      !packed.some((path) => path.startsWith("node_modules/pi-better-sandbox/bin/")),
      "the bundled sandbox must ship no launcher executable",
    );

    await t.test("managed runtime clients distinguish an unsupported host from a broken installation before startup", () => {
      const agentDir = join(workDir, "runtime-agent");
      const consumers = join(unpackedDir, "node_modules");
      function startupError(consumer, os, arch = "x64") {
        const cli = join(consumers, consumer, "runtime-client/src/runtime/status-cli.mjs");
        const probe = `
          Object.defineProperty(process, "platform", { value: process.argv[1] });
          Object.defineProperty(process, "arch", { value: process.argv[3] });
          const target = process.argv[2];
          process.argv.splice(2, Infinity, "--start");
          await import(target);
        `;
        const result = spawnSync(process.execPath, ["--input-type=module", "-e", probe, os, pathToFileURL(cli).href, arch], {
          encoding: "utf8", env: { ...process.env, PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: "1" },
        });
        assert.equal(result.status, 1, result.stderr);
        assert.equal(existsSync(agentDir), false, "failure must precede runtime registration");
        return result.stderr;
      }
      function checkUnsupportedWindows(consumer) {
        const error = startupError(consumer, "win32", "arm64");
        assert.match(error, /managed Subagents and Background Tasks on win32-arm64/);
        assert.ok(error.includes("https://github.com/1aboveio/pi-better-harness/issues/917"));
        assert.doesNotMatch(error, /reinstall/i);
      }
      // Windows ARM64 remains unsupported, irrespective of the installed x64 artifact.
      checkUnsupportedWindows("pi-better-background-tasks");

      const consumer = "pi-better-subagents";
      const manifests = join(consumers, consumer, "runtime-client/artifacts");
      const archives = join(serverDir, "runtime-artifacts");
      rmSync(join(manifests, "win32-x64.json"));
      rmSync(join(archives, "win32-x64.build.gz"));
      assert.match(startupError(consumer, "win32"), /invalid managed runtime installation for win32-x64/i);
      checkUnsupportedWindows(consumer);

      const manifest = join(manifests, "linux-x64.json");
      const archive = join(archives, "linux-x64.build.gz");
      function checkBrokenInstallation(reason) {
        const error = startupError(consumer, "linux");
        assert.match(error, /invalid managed runtime installation for linux-x64/i);
        assert.match(error, /reinstall.*pi-better-server/i);
        assert.match(error, reason);
      }
      rmSync(archive);
      checkBrokenInstallation(/linux-x64\.gz/);
      writeFileSync(archive, "damaged archive");
      checkBrokenInstallation(/compressed integrity mismatch/);
      copyFileSync(join(archives, "linux-arm64.build.gz"), archive);
      copyFileSync(join(manifests, "linux-arm64.json"), manifest);
      checkBrokenInstallation(/targets linux-arm64, expected linux-x64/);
      rmSync(manifest);
      checkBrokenInstallation(/linux-x64\.json/);
    });
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});
