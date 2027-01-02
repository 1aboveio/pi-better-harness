import { globSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DefaultPackageManager } from "@earendil-works/pi-coding-agent";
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

function discoverExtensions(root, manager, path, manifest, declaredSources) {
  // An object-valued pi manifest disables directory conventions, including
  // when extensions is omitted or explicitly empty.
  const explicit = manifest.pi && typeof manifest.pi === "object" && !Array.isArray(manifest.pi);
  const extensions = manifest.pi?.extensions;
  const base = dirname(join(root, path));
  if (explicit && (!Array.isArray(extensions) || !extensions.every(entry => typeof entry === "string"))) return;
  if (!explicit) checkExtensionSource(root, join(base, "extensions"), posix.join(dirname(path), "extensions"), true);
  let unstagedOllama = false;
  for (const declaration of explicit ? extensions : []) {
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

function discoverLaunchTargets(root, sources, entries) {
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
        if (url.search || url.hash || outsideCheckout(targetRelative) || !inTreeFile(checkedFile)) {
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
  const sourceGlobs = ["packages", ...workspace.workspaces.filter(path => !path.startsWith("packages/"))]
    .map(path => `${path}/**/*.{ts,js,mjs,cts,cjs,mts}`);
  for (const [path, { kind, canonical }] of declaredSources) {
    if (kind === "extension") entries.add(`extension:${path}`);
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
  if (sources.size) discoverLaunchTargets(root, sources, entries);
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
