import { execFileSync } from "node:child_process";
import { existsSync, globSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DefaultPackageManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import ts from "typescript";

// These two source registrations resolve to generated files in the packed UI.
// Keep their inventory IDs and check the corresponding build inputs in a checkout.
const generatedWorkerSources = new Map([
  ["packages/pi-better-ui/src/jsx/compiler.ts", ["packages/pi-better-ui/runtime/compiler.mjs", "packages/pi-better-ui/src/jsx/compile-worker.ts"]],
  ["packages/pi-better-ui/src/jsx/host.ts", ["packages/pi-better-ui/src/jsx/worker.js", "packages/pi-better-ui/src/jsx/worker.ts"]],
]);

const outsideCheckout = path => path === ".." || path.startsWith(`..${sep}`) || isAbsolute(path);
const shellShebang = /^#![ \t]*(?:(?:\/[^/\s]+)*\/env[ \t]+(?:-S[ \t]+)?|(?:\/[^/\s]+)*\/)(?:sh|bash|dash|zsh|ksh|fish|csh|tcsh|pwsh)(?=[ \t\r\n]|$)/;
// Model Router stages this bundled dependency in its package during prepack.
const bundledOllama = "packages/pi-better-model-router/node_modules/pi-ollama-cloud/index.ts";

function declaredPathError(path) {
  return new Error(`Declared runtime entry is missing or not a file inside the checkout: ${path}`);
}

function checkedPath(root, path, label, { directory = false, optional = false } = {}) {
  if (outsideCheckout(relative(root, path))) throw declaredPathError(label);
  const stat = statSync(path, { throwIfNoEntry: false });
  if (!stat && optional) return;
  const canonical = stat?.isFile() || (directory && stat?.isDirectory()) ? realpathSync(path) : undefined;
  if (!canonical || outsideCheckout(relative(root, canonical))) throw declaredPathError(label);
  return canonical;
}

function checkExtensionSource(root, target, label, optional) {
  const canonical = checkedPath(root, target, label, { directory: true, optional });
  if (!canonical || !statSync(canonical).isDirectory()) return canonical;
  // Pi reads manifest and ignore files while discovering directory entries.
  // Check those inputs and the subdirectories Pi may enter before discovery.
  for (const name of ["package.json", ".gitignore", ".ignore", ".fdignore"]) {
    checkedPath(root, join(target, name), relative(root, join(target, name)), { optional: true });
  }
  for (const entry of readdirSync(target, { withFileTypes: true })) {
    if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
    const child = join(target, entry.name);
    if (entry.isDirectory() || (entry.isSymbolicLink() && statSync(child, { throwIfNoEntry: false })?.isDirectory())) {
      checkedPath(root, child, relative(root, child), { directory: true });
      const manifest = join(child, "package.json");
      checkedPath(root, manifest, relative(root, manifest), { optional: true });
    }
  }
  return canonical;
}

function collectProjectExtensions(root) {
  const base = join(root, ".pi");
  const config = checkedPath(root, join(base, "settings.json"), ".pi/settings.json", { optional: true });
  const settings = config ? JSON.parse(readFileSync(config, "utf8").replace(/^\uFEFF/, "")) : {};
  const manager = new DefaultPackageManager({ cwd: root, agentDir: root, settingsManager: SettingsManager.inMemory() });
  const entries = new Map();
  const metadata = { scope: "project", origin: "top-level", baseDir: base };
  const declarations = settings.extensions ?? [];
  if (!Array.isArray(declarations) || declarations.some(entry => typeof entry !== "string")) {
    throw new Error("Invalid project extensions in .pi/settings.json");
  }
  const resolved = path => manager.resolvePathFromBase(path, base);
  const check = (path, optional = false) => checkExtensionSource(root, resolved(path), path, optional);
  const packages = manager.dedupePackages((settings.packages ?? []).map(pkg => ({ pkg, scope: "project" })));
  for (const { pkg } of packages) {
    const source = typeof pkg === "string" ? pkg : pkg.source;
    const parsed = manager.parseSource(source);
    // Only the checkout's local packages belong to this inventory.
    if (parsed.type !== "local") continue;
    const target = checkedPath(root, resolved(parsed.path), source, { directory: true, optional: true });
    if (!target) continue;
    const packageRoot = resolved(parsed.path);
    if (statSync(target).isFile()) {
      manager.addResource(entries, packageRoot, metadata, true);
      continue;
    }
    const packageJson = checkedPath(root, join(packageRoot, "package.json"), source, { optional: true });
    const manifest = packageJson ? JSON.parse(readFileSync(packageJson, "utf8").replace(/^\uFEFF/, "")) : {};
    const path = relative(root, join(packageRoot, "package.json")).split(sep).join("/");
    const extensions = manifest.pi?.extensions;
    checkPackageExtensionInputs(root, path, manifest, Array.isArray(extensions) ? extensions : []);
    checkExtensionSource(root, join(packageRoot, "extensions"), source, true);
    const filter = typeof pkg === "object" ? pkg : undefined;
    if (filter?.autoload === false) manager.applyPackageDeltaFilter(packageRoot, filter.extensions ?? [], "extensions", entries, metadata);
    else if (filter?.extensions !== undefined) manager.applyPackageFilter(packageRoot, filter.extensions, "extensions", entries, metadata);
    else if (filter || (manifest.pi && typeof manifest.pi === "object" && !Array.isArray(manifest.pi))) {
      if (filter) manager.collectDefaultResources(packageRoot, "extensions", entries, metadata);
      else if (Array.isArray(extensions)) manager.addManifestEntries(extensions, packageRoot, "extensions", entries, metadata);
    } else if (["extensions", "skills", "prompts", "themes"].some(name => existsSync(join(packageRoot, name)))) {
      manager.collectDefaultResources(packageRoot, "extensions", entries, metadata);
    } else {
      // A local package with no resource inventory is handed to Pi as one extension.
      checkExtensionSource(root, packageRoot, source);
      const [entry] = manager.collectFilesFromPaths([packageRoot], "extensions");
      if (!entry) throw declaredPathError(source);
      manager.addResource(entries, entry, metadata, true);
    }
  }
  for (const path of declarations) {
    // Pi treats wildcards in settings as filters over explicit paths, not globs.
    if (!/^[!+-]|[*?]/.test(path)) check(path, true);
  }
  manager.resolveLocalEntries(declarations, "extensions", entries, metadata, base);
  check("./extensions", true);
  const overrides = declarations.filter(path => /^[!+-]/.test(path));
  manager.addManifestEntries(["./extensions", ...overrides], base, "extensions", entries, metadata);
  return [...entries].filter(([, resource]) => resource.enabled).map(([path]) => relative(root, path).split(sep).join("/"));
}

function discoverProjectExtensions(root, declaredSources) {
  const tracked = existsSync(join(root, ".git")) ? new Set(execFileSync("git", ["ls-files", "--cached", "-z"], {
    cwd: root, encoding: "utf8", maxBuffer: 16 * 1024 * 1024,
  }).split("\0").filter(Boolean)) : undefined;
  if (tracked && ![...tracked].some(path => path === ".pi" || path === ".pi/settings.json" ||
      path === ".pi/extensions" || path.startsWith(".pi/extensions/"))) return;
  let view = root;
  const ownedFile = path => {
    const canonical = checkedPath(root, join(root, path), path);
    if (tracked && !tracked.has(relative(root, canonical).split(sep).join("/"))) throw declaredPathError(path);
    return canonical;
  };
  try {
    if (tracked) {
      // Project conventions can be shadowed by an untracked index or ignore
      // file. Give Pi the tracked names and only the metadata its resolver reads.
      view = realpathSync(mkdtempSync(join(tmpdir(), "pi-project-inventory-")));
      for (const path of [".pi", ".pi/extensions"]) {
        if (tracked.has(path)) throw declaredPathError(path);
      }
      for (const path of tracked) {
        const target = join(view, path);
        mkdirSync(dirname(target), { recursive: true });
        const metadata = path === ".pi/settings.json" || /(?:^|\/)(?:package\.json|\.gitignore|\.ignore|\.fdignore)$/.test(path);
        writeFileSync(target, metadata ? readFileSync(ownedFile(path)) : "");
      }
    }
    for (const entry of collectProjectExtensions(view)) {
      declaredSources.set(entry, { kind: "extension", canonical: ownedFile(entry), tracked });
    }
  } finally {
    if (view !== root) rmSync(view, { recursive: true, force: true });
  }
}

function checkPackageExtensionInputs(root, path, manifest, extensions) {
  const base = dirname(join(root, path));
  let unstagedOllama = false;
  for (const declaration of extensions) {
    if (/^[!+-]/.test(declaration)) continue;
    const label = posix.join(dirname(path), declaration);
    const target = resolve(base, declaration);
    const wildcard = declaration.search(/[*?]/);
    if (wildcard !== -1) {
      // Check the fixed prefix before Pi traverses it. A parent segment after
      // a wildcard has no single directory boundary to validate up front.
      const segments = declaration.split(sep === "\\" ? /[/\\]/ : "/");
      const firstPattern = segments.findIndex(segment => /[*?]/.test(segment));
      if (segments.slice(firstPattern + 1).includes("..")) throw declaredPathError(label);
      const prefix = declaration.slice(0, wildcard);
      const separator = Math.max(prefix.lastIndexOf("/"), prefix.lastIndexOf(sep));
      const anchor = resolve(base, prefix.slice(0, separator + 1));
      checkedPath(root, anchor, label, { directory: true, optional: true });
      for (const match of globSync(declaration, { cwd: base, withFileTypes: true, exclude(entry) {
        const target = resolve(base, entry.parentPath, entry.name);
        // Absolute globs can start at a lexical ancestor of the checkout.
        if (outsideCheckout(relative(target, root))) checkedPath(root, target, label, { directory: true });
        return false;
      } })) {
        const file = resolve(base, match.parentPath, match.name);
        if (relative(base, file).split(sep).some(segment => segment !== ".." && segment.startsWith("."))) continue;
        checkExtensionSource(root, file, label);
      }
    } else if (label === bundledOllama && manifest.bundledDependencies?.includes("pi-ollama-cloud") &&
        !checkedPath(root, target, label, { optional: true })) {
      checkedPath(root, join(root, "node_modules/pi-ollama-cloud/index.ts"), label);
      unstagedOllama = true;
    } else {
      checkExtensionSource(root, target, label);
    }
  }
  return unstagedOllama;
}

function discoverExtensions(root, manager, path, manifest, declaredSources) {
  // An object-valued pi manifest disables directory conventions, including
  // when extensions is omitted or explicitly empty.
  const explicit = manifest.pi && typeof manifest.pi === "object" && !Array.isArray(manifest.pi);
  const extensions = manifest.pi?.extensions;
  const base = dirname(join(root, path));
  if (explicit && (!Array.isArray(extensions) || !extensions.every(entry => typeof entry === "string"))) return;
  if (!explicit) checkExtensionSource(root, join(base, "extensions"), posix.join(dirname(path), "extensions"), true);
  const unstagedOllama = checkPackageExtensionInputs(root, path, manifest, explicit ? extensions : []);
  // Use the extension branch of Pi's package collection. This avoids reading
  // other resource types and never evaluates an extension.
  const selected = new Map();
  if (explicit) manager.addManifestEntries(extensions, base, "extensions", selected, {});
  else manager.collectDefaultResources(base, "extensions", selected, {});
  for (const file of selected.keys()) {
    const entry = relative(root, file).split(sep).join("/");
    const canonical = checkedPath(root, file, entry);
    declaredSources.set(entry, { kind: "extension", canonical });
  }
  if (unstagedOllama) declaredSources.set(bundledOllama, { kind: "extension" });
}

function constInitializer(checker, node) {
  const declaration = checker.getSymbolAtLocation(node)?.valueDeclaration;
  if (declaration && ts.isVariableDeclaration(declaration) && declaration.parent.flags & ts.NodeFlags.Const &&
      declaration.getStart() < node.getStart()) return declaration.initializer;
}

function launcherName(checker, node) {
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  if (ts.isElementAccessExpression(node) && ts.isStringLiteral(node.argumentExpression)) return node.argumentExpression.text;
  if (!ts.isIdentifier(node)) return;
  const declaration = checker.getSymbolAtLocation(node)?.declarations?.[0];
  if (declaration && ts.isImportSpecifier(declaration)) return (declaration.propertyName ?? declaration.name).text;
  if (declaration && ts.isBindingElement(declaration) && ts.isIdentifier(declaration.propertyName ?? declaration.name)) {
    return (declaration.propertyName ?? declaration.name).text;
  }
  const initializer = constInitializer(checker, node);
  return initializer ? launcherName(checker, ts.skipOuterExpressions(initializer)) : node.text;
}

function workerTarget(checker, node, path) {
  if (!node) return;
  node = ts.skipOuterExpressions(node);
  const initializer = ts.isIdentifier(node) ? constInitializer(checker, node) : undefined;
  if (initializer) return workerTarget(checker, initializer, path);
  let args;
  if (ts.isCallExpression(node) && launcherName(checker, node.expression) === "fileURLToPath" && node.arguments.length === 1) {
    return workerTarget(checker, node.arguments[0], path);
  }
  // This existing override is supplied only by Server's test fixtures. Inventory its production default.
  if (path === "packages/pi-better-server/src/runtime/query-executor.ts" && ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken && node.left.getText() === "this.options.workerUrl") {
    return workerTarget(checker, node.right, path);
  }
  if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "URL") args = node.arguments;
  if (args?.length !== 2 || !ts.isStringLiteralLike(args[0])) return;
  const base = ts.skipOuterExpressions(args[1]);
  if (ts.isPropertyAccessExpression(base) && base.name.text === "url" && ts.isMetaProperty(base.expression) &&
      base.expression.keywordToken === ts.SyntaxKind.ImportKeyword && base.expression.name.text === "meta") return args[0].text;
}

function discoverLaunchTargets(root, sources, entries, projectSources) {
  // Declared entry points can be Node scripts with arbitrary filenames.
  const options = { allowJs: true, allowNonTsExtensions: true, noLib: true, noResolve: true, types: [] };
  const host = ts.createCompilerHost(options);
  host.readFile = path => sources.get(resolve(path));
  const program = ts.createProgram([...sources.keys()], options, host);
  for (const source of sources.keys()) {
    if (!program.getSourceFile(source)) throw new Error(`Runtime launch source could not be loaded by the parser: ${source}`);
  }
  const [syntaxError] = program.getSyntacticDiagnostics();
  if (syntaxError) throw new Error(`Could not parse runtime launch source ${syntaxError.file?.fileName}: ${ts.flattenDiagnosticMessageText(syntaxError.messageText, " ")}`);
  const checker = program.getTypeChecker();
  const rootRealPath = realpathSync(root);
  const inTreeFile = path => statSync(path, { throwIfNoEntry: false })?.isFile() && !outsideCheckout(relative(rootRealPath, realpathSync(path)));
  for (const file of program.getSourceFiles()) {
    const path = relative(root, file.fileName).split(sep).join("/");
    function visit(node) {
      const kind = ts.isNewExpression(node) ? "Worker" : ts.isCallExpression(node) ? "fork" : undefined;
      if (kind && launcherName(checker, ts.skipOuterExpressions(node.expression)) === kind) {
        const line = file.getLineAndCharacterOfPosition(node.getStart()).line + 1;
        const label = `${path}:${line}: ${kind}`;
        const value = workerTarget(checker, node.arguments?.[0], path);
        if (!value || !/^\.\.?\//.test(value)) throw new Error(`${label} entry must be a static relative URL based on import.meta.url`);
        const url = new URL(value, pathToFileURL(file.fileName));
        const target = fileURLToPath(url);
        const targetRelative = relative(root, target);
        const entry = targetRelative.split(sep).join("/");
        const [generated, source] = generatedWorkerSources.get(path) ?? [];
        // A present target must itself be a file within the checkout, even for build outputs.
        const checkedFile = entry === generated && !statSync(target, { throwIfNoEntry: false }) ? join(root, source) : target;
        const tracked = projectSources.get(file.fileName);
        if (url.search || url.hash || outsideCheckout(targetRelative) || !inTreeFile(checkedFile) ||
            (tracked && !tracked.has(relative(root, realpathSync(checkedFile)).split(sep).join("/")))) {
          throw new Error(`${label} entry is missing or not a file inside the checkout: ${value}`);
        }
        entries.add(`worker:${entry}`);
      }
      ts.forEachChild(node, visit);
    }
    visit(file);
  }
}

export function discoverRuntimeEntries(root) {
  root = realpathSync(resolve(root));
  const read = path => readFileSync(join(root, path), "utf8");
  const workspace = JSON.parse(read("package.json"));
  const entries = new Set();
  const declaredSources = new Map();
  const manager = new DefaultPackageManager({ cwd: root, agentDir: root });
  const manifests = ["package.json", ...globSync(workspace.workspaces.map(glob => `${glob}/package.json`), { cwd: root })];
  for (const path of manifests) {
    const manifest = JSON.parse(readFileSync(checkedPath(root, join(root, path), path), "utf8"));
    discoverExtensions(root, manager, path, manifest, declaredSources);
    const bins = typeof manifest.bin === "string" ? { [manifest.name]: manifest.bin } : manifest.bin;
    for (const [name, target] of Object.entries(bins ?? {})) {
      const entry = posix.join(dirname(path), target);
      entries.add(`bin:${manifest.name}:${name}:${entry}`);
      if (!declaredSources.has(entry)) declaredSources.set(entry, { kind: "bin", canonical: checkedPath(root, resolve(root, entry), entry) });
    }
  }
  discoverProjectExtensions(root, declaredSources);
  // Include source entries even when they are selected dynamically by a launcher.
  // Generated Server domains have their own runtime entry paths in the inventory.
  const options = { cwd: root,
    exclude: ["**/node_modules/**", "**/dist/**", "**/runtime-client/**", "**/test/**", "**/tests/**", "**/test-support/**"] };
  const workerNames = "{*-worker,worker,*-bootstrap,*-runner,runner,runner.domain,guardian,embedded,task-runtime,console-resource-reader}";
  for (const path of globSync([`packages/**/${workerNames}.{ts,js,mjs,cts,cjs,mts}`, "packages/pi-better-subagents/child-*.ts"], options)) {
    entries.add(`worker:${path.split(/[/\\]/).join("/")}`);
  }
  // Parse possible launchers once, independent of the number of runtime cases.
  const sources = new Map();
  const projectSources = new Map();
  const sourceGlobs = ["packages", ...workspace.workspaces.filter(path => !path.startsWith("packages/"))]
    .map(path => `${path}/**/*.{ts,js,mjs,cts,cjs,mts}`);
  for (const [path, { kind, canonical, tracked }] of declaredSources) {
    if (kind === "extension") entries.add(`extension:${path}`);
    if (tracked) projectSources.set(canonical, tracked);
    if (path === bundledOllama || sources.has(canonical)) continue;
    const source = readFileSync(canonical, "utf8");
    if (kind === "bin" && shellShebang.test(source)) continue;
    sources.set(canonical, source);
  }
  for (const path of globSync(sourceGlobs, options)) {
    if (declaredSources.has(path) || /(?:^|\/)(?:scripts|fixtures|generated)\/|\.(?:test|spec)\./.test(path)) continue;
    const canonical = checkedPath(root, join(root, path), path);
    if (sources.has(canonical)) continue;
    const source = readFileSync(canonical, "utf8");
    if (/\b(?:Worker|fork)\b/.test(source)) sources.set(join(root, path), source);
  }
  if (sources.size) discoverLaunchTargets(root, sources, entries, projectSources);
  return [...entries].sort();
}

export function checkRuntimeInventory(root, manifest) {
  const discovered = new Set(discoverRuntimeEntries(root));
  const registered = new Map();
  const cases = new Set(manifest.cases.map(entry => entry.id));
  for (const [caseId, entries] of Object.entries(manifest.coveredEntries)) {
    if (!cases.has(caseId)) throw new Error(`Unknown covering case: ${caseId}`);
    for (const entry of entries) register(entry, caseId);
  }
  for (const { entries, rationale } of manifest.exemptions) {
    if (typeof rationale !== "string" || !rationale.trim()) throw new Error("Missing runtime exemption rationale");
    for (const entry of entries) register(entry, rationale);
  }
  function register(entry, proof) {
    if (registered.has(entry)) throw new Error(`Duplicate runtime inventory registration: ${entry}`);
    registered.set(entry, proof);
  }
  const uncovered = [...discovered].filter(entry => !registered.has(entry));
  const stale = [...registered.keys()].filter(entry => !discovered.has(entry));
  if (uncovered.length || stale.length) throw new Error([
    ...uncovered.map(entry => `Uncovered runtime entry: ${entry}`),
    ...stale.map(entry => `Stale runtime entry: ${entry}`),
  ].join("\n"));
  return { discovered: discovered.size, covered: [...Object.values(manifest.coveredEntries)].flat().length };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const root = process.argv[2] ?? process.cwd();
  const manifest = JSON.parse(readFileSync(new URL("./runtime-pr-cases.json", import.meta.url), "utf8"));
  console.log(JSON.stringify(checkRuntimeInventory(root, manifest)));
}
