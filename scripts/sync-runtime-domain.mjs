import { lstatSync, mkdirSync, rmSync, readFileSync, writeFileSync, readdirSync, cpSync, existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join, resolve } from "node:path";
import ts from "typescript";
import { build } from "esbuild";
import { lockRuntimeBuild } from "./runtime-sync-lock.mjs";
import { publishRuntime } from "./runtime-publication.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
// Server pretest runs this file directly. During client sync the caller holds
// the same lock until both the domain and its archives have been published.
// A repair started by this CLI imports the staging module under the same lock.
const standalone = process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;

export async function stageRuntimeDomain(work) {
  // Embed and publish the same bytes. Generating a Server candidate must not
  // change either live client before the candidate is recoverable.
  const windowsSource = readFileSync(join(root, "packages/pi-better-server/src/runtime/windows-native.ts"), "utf8");
  const windowsModule = ts.transpileModule(windowsSource, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
  }).outputText;
  const shared = new Map([
    ["shared-work-client.mjs", readFileSync(join(root, "packages/pi-better-server/src/runtime/work-client.mjs"), "utf8").replace("./windows-native.ts", "./shared-windows-native.mjs")],
    ["shared-windows-native.mjs", windowsModule],
    ["shared-windows-native.d.mts", ts.transpileDeclaration(windowsSource, {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
    }).outputText],
  ]);
  for (const [name, content] of shared) writeFileSync(join(work, name), content);
  const directorySource = readFileSync(join(root, "packages/pi-better-server/src/runtime/windows-directory.ts"), "utf8");
  const subagentShared = new Map(shared);
  const windowsDirectory = '// Generated from packages/pi-better-server/src/runtime/windows-directory.ts. Do not edit directly.\n'
    + directorySource.replace('"./windows-native.ts"', '"./shared-windows-native.mjs"');
  writeFileSync(join(work, "shared-windows-directory.ts"), windowsDirectory);
  // The Server already emits the same verifier for its coordinator.
  subagentShared.set("shared-windows-directory.ts", 'export { assertWindowsExtensionSource } from "../coordinator/src/windows-shared-state.mjs";\n');
  const runtime = join(root, "packages/pi-better-server/src/runtime");
  const generated = join(dirname(work), "domain-build");
  rmSync(generated, { recursive: true, force: true, maxRetries: 5 });
  const target = join(generated, "domain");
  mkdirSync(target, { recursive: true });
  // The launch adapter is fixed build content, never a client-selected import.
  const subagents = join(target, "subagents");
  const backgroundSource = join(root, "packages/pi-better-background-tasks/src");
  const backgroundService = join(target, "background-service");
  mkdirSync(subagents, { recursive: true });
  // These Subagents modules are loaded through their emitted .domain.mjs files.
  // Keep the other TypeScript copies, including the worker extension entrypoints.
  const emittedOnlySubagents = new Set([
    "continuation-authority.ts",
    "managed-launch-host.ts",
    "managed-launch-ownership.ts",
    "managed-launch-recovery.ts",
    "sandbox.ts",
  ]);
  // These TypeScript paths are used by worker extensions. Keep the paths and
  // reuse the Server copy only when the two implementations are identical.
  const sharedSettingsSources = new Set([
    "shared-harness-commands.ts",
    "shared-harness-menu.ts",
    "shared-harness-page.ts",
    "shared-harness-registry.ts",
  ]);
  function copyLaunchDomain(source, destination, { copyTypeScript = true } = {}) {
    mkdirSync(destination, { recursive: true });
    const overlay = destination === subagents ? subagentShared : destination === backgroundService ? shared : undefined;
    const entries = readdirSync(source, { withFileTypes: true }).filter(entry => !overlay?.has(entry.name));
    if (overlay) for (const name of overlay.keys()) entries.push({ name, isDirectory: () => false });
    for (const entry of entries) {
      const from = join(source, entry.name), to = join(destination, entry.name);
      if ((destination.includes("background-service") || destination.includes("sandbox-policy")) && /\.test\./.test(entry.name)) continue;
      if (entry.isDirectory()) {
        if (to === join(backgroundService, "supervisor", "generated")) continue;
        if (["roles", "shared-operation-coordinator", "src", "supervisor", "shared-ssh-core", "generated"].includes(entry.name)) copyLaunchDomain(from, to, { copyTypeScript });
        continue;
      }
      if (destination === join(backgroundService, "supervisor") && entry.name === "emit-runner.mjs") continue;
      if (!/\.(ts|mjs|md)$/.test(entry.name) && !["config.json", "package.json", "LICENSE"].includes(entry.name)) continue;
      const emittedOnly = destination === subagents && emittedOnlySubagents.has(entry.name);
      if (!emittedOnly && (copyTypeScript || !entry.name.endsWith(".ts"))) {
        const canonical = join(runtime, "..", entry.name);
        if (destination === subagents && sharedSettingsSources.has(entry.name) &&
            existsSync(canonical) && readFileSync(from).equals(readFileSync(canonical))) {
          writeFileSync(to, `export * from "../../../${entry.name}";\n`);
        } else if (overlay?.has(entry.name)) {
          writeFileSync(to, overlay.get(entry.name));
        } else {
          cpSync(from, to);
        }
      }
      if (!/\.(ts|mjs)$/.test(entry.name)) continue;
      const output = ts.transpileModule(overlay?.get(entry.name) ?? readFileSync(from, "utf8"), {
        // TypeScript source remains beside its generated JavaScript. Keep comments
        // in the source copy, and keep hand-written MJS comments in place.
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, removeComments: entry.name.endsWith(".ts") },
        transformers: { before: [context => node => {
          const path = value => {
            if (!ts.isStringLiteral(value) || !value.text.startsWith(".")) return value;
            if (value.text.endsWith(".ts")) return ts.factory.createStringLiteral(value.text.replace(/\.ts$/, ".domain.mjs"));
            if (value.text.endsWith(".js") && existsSync(join(source, value.text.replace(/\.js$/, ".ts")))) return ts.factory.createStringLiteral(value.text.replace(/\.js$/, ".domain.mjs"));
            return value;
          };
          const visit = child => {
            if (ts.isImportDeclaration(child)) return ts.factory.updateImportDeclaration(child, child.modifiers, child.importClause, path(child.moduleSpecifier), child.attributes);
            if (ts.isExportDeclaration(child) && child.moduleSpecifier) return ts.factory.updateExportDeclaration(child, child.modifiers, child.isTypeOnly, child.exportClause, path(child.moduleSpecifier), child.attributes);
            if (ts.isCallExpression(child) && child.expression.kind === ts.SyntaxKind.ImportKeyword) return ts.factory.updateCallExpression(child, child.expression, child.typeArguments, child.arguments.map(path));
            return ts.visitEachChild(child, visit, context);
          };
          return ts.visitNode(node, visit);
        }] },
      }).outputText;
      writeFileSync(entry.name.endsWith(".ts") ? to.replace(/\.ts$/, ".domain.mjs") : to,
        `// Generated fixed launch domain from ${from.slice(root.length)}. Do not edit directly.\n${output}`);
    }
  }
  copyLaunchDomain(join(root, "packages/pi-better-subagents"), subagents);
  const scopeSource = readFileSync(join(subagents,"workspace-scope.ts"),"utf8");
  writeFileSync(join(subagents,"workspace-scope.domain.d.mts"), ts.transpileDeclaration(scopeSource, {
    compilerOptions: {target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext},
  }).outputText);
  copyLaunchDomain(backgroundSource, backgroundService, { copyTypeScript: false });
  // Build the Server's copy without rewriting the checked-in Background closure.
  execFileSync(process.execPath, [join(backgroundSource, "supervisor/emit-runner.mjs"), join(backgroundService, "supervisor/generated")]);
  // The Server consumes the emitted Sandbox policy modules. The editable
  // TypeScript sources stay in pi-better-sandbox.
  copyLaunchDomain(join(root, "packages/pi-better-sandbox"), join(target, "sandbox-policy"), { copyTypeScript: false });
  const catalog = join(target, "catalog");
  mkdirSync(catalog, { recursive: true });
  cpSync(join(root, "packages/pi-better-subagents/roles"), join(catalog, "roles"), { recursive: true });
  for (const name of ["catalog-store", "catalog-schema", "catalog-preferences", "catalog-skill-edits", "catalog-overlay", "agent-session-settings", "thinking", "supervisor-tool-policy"]) {
    const source = readFileSync(join(root, "packages/pi-better-subagents", `${name}.ts`), "utf8");
    writeFileSync(join(catalog, `${name}.mjs`), `// Generated from packages/pi-better-subagents/${name}.ts. Do not edit directly.\n` + ts.transpileModule(source.replaceAll(/(from\s+["'][^"']+)\.ts(["'])/g, "$1.mjs$2"), {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
    }).outputText);
    writeFileSync(join(catalog, `${name}.d.mts`), ts.transpileDeclaration(source.replaceAll(/(from\s+["'][^"']+)\.ts(["'])/g, "$1.mjs$2"), {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
    }).outputText);
  }
  const background = join(target, "background");
  mkdirSync(join(background, "supervisor"), { recursive: true });
  writeFileSync(join(background, "shared-windows-native.mjs"), windowsModule);
  cpSync(join(backgroundSource, "direct-windows-job.mjs"), join(background, "direct-windows-job.mjs"));
  mkdirSync(join(background, "shared-operation-coordinator/src"), { recursive: true });
  for (const name of ["shared-operation-coordinator/src/task-lifetime.ts", "conditions.ts", "registry.ts", "types.ts", "process.ts", "process-identity.ts", "supervisor/store.ts", "supervisor/types.ts", "supervisor/supervisor.ts", "supervisor/identity.ts", "supervisor/invocation.ts"]) {
    const source = readFileSync(join(root, "packages/pi-better-background-tasks/src", name), "utf8");
    writeFileSync(join(background, name.replace(/\.ts$/, ".mjs")), ts.transpileModule(source.replaceAll(/(from\s+["'][^"']+)\.(ts|js)(["'])/g, "$1.mjs$3"), {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
    }).outputText);
  }
  mkdirSync(join(target, "coordinator/src"), { recursive: true });
  for (const name of ["index.ts", ...readdirSync(join(root, "packages/operation-coordinator/src")).filter(name => name.endsWith(".ts")).map(name => `src/${name}`)]) {
    const source = name === "src/windows-shared-state.ts"
      ? directorySource
          .replace('"./windows-native.ts"', '"../../background/shared-windows-native.mjs"')
      : readFileSync(join(root, "packages/operation-coordinator", name), "utf8");
    writeFileSync(join(target, "coordinator", name.replace(/\.ts$/, ".mjs")), "// Generated canonical coordinator. Do not edit directly.\n" + ts.transpileModule(source.replaceAll(/(from\s+["'][^"']+)\.ts(["'])/g, "$1.mjs$2"), {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
    }).outputText);
  }
  // Carry only the canonical passive snapshot, not supervisor management methods.
  const supervisor = ts.createSourceFile("supervisor.ts", readFileSync(join(root, "packages/pi-better-background-tasks/src/supervisor/supervisor.ts"), "utf8"), ts.ScriptTarget.Latest, true);
  const snapshotPrinter = ts.createPrinter();
  const observed = ts.createSourceFile("observed-waits.ts", readFileSync(join(root, "packages/pi-better-background-tasks/src/observed-waits.ts"), "utf8"), ts.ScriptTarget.Latest, true);
  writeFileSync(join(background, "terminal-publication.mjs"), "// Generated canonical terminal publication. Do not edit directly.\n" + ts.transpileModule(
    'import { existsSync, statSync } from "node:fs";\nimport { taskDeadline } from "./shared-operation-coordinator/src/task-lifetime.mjs";\n' + observed.statements.filter(s => ts.isFunctionDeclaration(s) && ["terminalOutcome", "evidenceFor", "supervisorTerminalPublication"].includes(s.name?.text)).map(s => snapshotPrinter.printNode(ts.EmitHint.Unspecified, s, observed)).join("\n"),
    { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText);
  const summary = supervisor.statements.find(s => ts.isFunctionDeclaration(s) && s.name?.text === "launchSummary");
  const klass = supervisor.statements.find(s => ts.isClassDeclaration(s) && s.members.some(m => m.name?.getText(supervisor) === "snapshot"));
  const snapshotMethod = klass.members.find(m => m.name?.getText(supervisor) === "snapshot");
  writeFileSync(join(background, "snapshot.mjs"), ts.transpileModule(
    'import { supervisorPaths, readLaunchRecord, readTerminalRecord, readLostRecord, readClaimRecord, readCommandRecord, readStopRequest, readCleanupRecord } from "./supervisor/store.mjs";\n' +
    snapshotPrinter.printNode(ts.EmitHint.Unspecified, summary, supervisor) + '\nexport function snapshot(directory, taskId) ' + snapshotMethod.body.getText(supervisor).replaceAll("this.directory", "directory"),
    { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText);
  for (const [name, source] of [
    ["assignment-projection.mjs", "packages/pi-better-subagents/assignment-projection.mjs"],
    ["assignment-observation.mjs", "packages/operation-coordinator/assignment-observation.mjs"],
    ["assignment-inbox.mjs", "packages/operation-coordinator/assignment-inbox.mjs"],
  ]) {
    const text = readFileSync(join(root, source), "utf8").replace("./shared-operation-coordinator/assignment-observation.mjs", "./assignment-observation.mjs");
    writeFileSync(join(target, name), `// Generated from ${source}. Do not edit directly.\n${text}`);
  }
  writeFileSync(join(target, "session-store.mjs"), "// Generated from packages/pi-better-subagents/session-store.ts. Do not edit directly.\n" +
    ts.transpileModule(readFileSync(join(root, "packages/pi-better-subagents/session-store.ts"), "utf8"), {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
    }).outputText);

  const registry = ts.createSourceFile("registry.ts", readFileSync(join(root, "packages/pi-better-subagents/registry.ts"), "utf8"), ts.ScriptTarget.Latest, true);
  const printer = ts.createPrinter();
  const paths = registry.statements.filter(statement => ts.isFunctionDeclaration(statement) && ["baseDir", "runDir", "logPathFor", "evidenceLogPath"].includes(statement.name?.text));
  writeFileSync(join(target, "log-paths.mjs"), ts.transpileModule(
    'import { directStorage, sharedSubagentStorage, retainedLogPath } from "./session-store.mjs"; import { existsSync, realpathSync } from "node:fs"; import { tmpdir } from "node:os"; import { join } from "node:path";\n' +
    paths.map(statement => printer.printNode(ts.EmitHint.Unspecified, statement, registry)).join("\n"),
    { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText);
  for (const name of ["parse.ts", "log-cursor.ts", "shared-log-utils.ts", "health-observation.ts", "shared-stall-detector.ts", "shared-harness-settings.ts"]) {
    const source = readFileSync(join(root, "packages/pi-better-subagents", name), "utf8");
    const output = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
      transformers: { before: [context => node => ts.visitEachChild(node, child => {
        if (name === "health-observation.ts" && ts.isFunctionDeclaration(child) && child.name?.text === "loadHealthThresholdsFromConfig") return undefined;
        if (!ts.isImportDeclaration(child) || !ts.isStringLiteral(child.moduleSpecifier)) return child;
        if (name === "health-observation.ts" && child.moduleSpecifier.text === "./config.ts") return undefined;
        const path = child.moduleSpecifier.text === "./registry.ts" ? "./log-paths.mjs" : child.moduleSpecifier.text.replace(/\.ts$/, ".mjs");
        return ts.factory.updateImportDeclaration(child, child.modifiers, child.importClause, ts.factory.createStringLiteral(path), child.attributes);
      }, context)] } }).outputText;
    writeFileSync(join(target, name.replace(/\.ts$/, ".mjs")), `// Generated from packages/pi-better-subagents/${name}. Do not edit directly.\n${output}`);
  }
  for (const name of ["widget.mjs", "health-surface.mjs"]) writeFileSync(join(target, name), readFileSync(join(root, "packages/pi-better-subagents", name)));
  const spawn = ts.createSourceFile("spawn.ts", readFileSync(join(root, "packages/pi-better-subagents/spawn.ts"), "utf8"), ts.ScriptTarget.Latest, true);
  const processFunctions = [
    ...spawn.statements.filter(statement => ts.isFunctionDeclaration(statement) && statement.name?.text === "processExists").map(statement => printer.printNode(ts.EmitHint.Unspecified, statement, spawn)),
    ...registry.statements.filter(statement => ts.isFunctionDeclaration(statement) && statement.name?.text === "effectiveStatus").map(statement => printer.printNode(ts.EmitHint.Unspecified, statement, registry)),
  ];
  writeFileSync(join(target, "process-status.mjs"), "// Generated canonical read-only process observation.\n" + ts.transpileModule(processFunctions.join("\n"), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText);

  // Keep Embedded's first read off the installed TypeScript loader path.
  const queryBuild = await build({
    // esbuild includes source labels relative to this directory in the bundle.
    // Keep the archived build identical when pretest runs from the Server package.
    absWorkingDir: root,
    stdin: { resolveDir: runtime, sourcefile: "query-model.ts", contents: `
      export { WorkReadModel } from "./read-model.ts";
      export { createWorkBudget } from "./work-budget.ts";
      export { workerSourceWatch } from "./source-watch.ts";
      export { WorkQueries, workScope, queryEncodingMetrics, snapshotJSON } from "./queries.ts";
      export { executionPhases, inventoryPhases } from "./read-watchdog-probe.ts";
    ` },
    bundle: true, packages: "external", format: "esm", platform: "node", target: "node22", metafile: true,
    // Health settings are only loaded for a nonempty Subagent inventory. Bundling
    // that import would make the SDK and settings lock eager in every read worker.
    external: ["./domain/shared-harness-settings.mjs"],
    outfile: join(generated, "query-model.generated.mjs"),
  });
  if (Object.values(queryBuild.metafile.outputs).some(output => output.imports.some(dependency =>
    dependency.kind === "import-statement" && dependency.path === "@earendil-works/pi-coding-agent"))) {
    throw new Error("The compiled read model must not import the Pi SDK at startup");
  }

  // Stage deltas only. Checked-in declarations and other domain sources
  // that this generator doesn't own remain part of the archive.
  function collect(relative) {
    const file = join(generated, relative);
    const current = join(runtime, relative);
    const previous = lstatSync(current, { throwIfNoEntry: false });
    if (previous?.isSymbolicLink()) throw new Error("Refusing redirected domain output: " + current);
    if (lstatSync(file).isDirectory()) {
      for (const name of readdirSync(file)) collect(join(relative, name));
    } else if (!previous || !readFileSync(file).equals(readFileSync(current))) {
      const output = join(work, "generated", relative);
      mkdirSync(dirname(output), { recursive: true });
      cpSync(file, output);
    }
  }
  for (const name of readdirSync(generated)) collect(name);
}

if (standalone) {
  const release = await lockRuntimeBuild(root);
  try { await publishRuntime(stageRuntimeDomain); }
  finally { await release(); }
}
