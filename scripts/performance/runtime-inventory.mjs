import { execFileSync } from "node:child_process";
import { existsSync, globSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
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
const generatedRuntimeClient = /^packages\/pi-better-(?:subagents|background-tasks)\/runtime-client\//;

function declaredPathError(path) {
  return new Error(`Declared runtime entry is missing or not a file inside the checkout: ${path}`);
}

function checkedPath(root, path, label, { directory = false, optional = false } = {}) {
  if (outsideCheckout(relative(root, path))) throw declaredPathError(label);
  const stat = statSync(path, { throwIfNoEntry: false });
  if (!stat && optional) {
    // A missing ordinary path can be optional. A dangling link on the way to
    // it cannot silently remove a declared or convention-discovered entry.
    for (let part = path; part !== root; part = dirname(part)) {
      if (lstatSync(part, { throwIfNoEntry: false })?.isSymbolicLink()) {
        const target = statSync(part, { throwIfNoEntry: false });
        if (!target || outsideCheckout(relative(root, realpathSync(part)))) throw declaredPathError(label);
      }
    }
    return;
  }
  const canonical = stat?.isFile() || (directory && stat?.isDirectory()) ? realpathSync(path) : undefined;
  if (!canonical || outsideCheckout(relative(root, canonical))) throw declaredPathError(label);
  return canonical;
}

function checkExtensionSource(root, target, label, optional) {
  const canonical = checkedPath(root, target, label, { directory: true, optional });
  if (!canonical || !statSync(canonical).isDirectory()) return canonical;
  // Pi reads manifest and ignore files while discovering directory entries.
  // Check those inputs and the subdirectories Pi may enter before discovery.
  if (checkDirectoryExtensionEntries(root, target)) return canonical;
  for (const name of [".gitignore", ".ignore", ".fdignore"]) {
    checkedPath(root, join(target, name), relative(root, join(target, name)), { optional: true });
  }
  for (const entry of readdirSync(target, { withFileTypes: true })) {
    if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
    const child = join(target, entry.name);
    if (entry.isSymbolicLink()) checkedPath(root, child, relative(root, child), { directory: true });
    if (entry.isDirectory() || (entry.isSymbolicLink() && statSync(child).isDirectory())) checkDirectoryExtensionEntries(root, child);
  }
  return canonical;
}

function checkDirectoryExtensionEntries(root, dir) {
  const check = path => checkedPath(root, path, relative(root, path), { optional: true, directory: true });
  const manifest = check(join(dir, "package.json"));
  if (manifest && statSync(manifest).isFile()) {
    let entries;
    try { entries = JSON.parse(readFileSync(manifest, "utf8").replace(/^\uFEFF/, ""))?.pi?.extensions; }
    catch (error) { if (!(error instanceof SyntaxError)) throw error; }
    if (Array.isArray(entries) && entries.every(entry => typeof entry === "string")) {
      // Check every manifest entry before reporting whether it supplies an entry.
      if (entries.map(entry => check(resolve(dir, entry))).some(Boolean)) return true;
    }
  }
  return Boolean(check(join(dir, "index.ts")) || check(join(dir, "index.js")));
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

function trackedProjectView(root, staging, tracked) {
  const view = join(staging, "checkout");
  const directories = new Set([""]);
  const links = new Map();
  for (const [path, { mode, object }] of tracked) {
    if (process.platform === "win32" && /[\\:]/.test(path)) throw declaredPathError(path);
    for (let dir = posix.dirname(path); dir !== "." && !directories.has(dir); dir = posix.dirname(dir)) directories.add(dir);
    if (mode === "120000") links.set(path, execFileSync("git", ["cat-file", "blob", object], { cwd: root, encoding: "utf8" }));
  }
  // Resolve only through indexed files and directories. In particular, a link
  // cannot reach an untracked intermediate path or escape by following '..'.
  const resolveTracked = path => {
    let current = "", hops = 0;
    const remaining = path.split("/");
    while (remaining.length) {
      const part = remaining.shift();
      if (part === "." || !part) continue;
      if (part === "..") {
        if (!current) return;
        current = posix.dirname(current);
        if (current === ".") current = "";
        continue;
      }
      const next = current ? `${current}/${part}` : part;
      if (links.has(next)) {
        const target = links.get(next);
        if (++hops > 40 || !target || /[\\\0]|^(?:\/|[a-z]:)/i.test(target)) return;
        remaining.unshift(...target.split("/"));
      } else {
        if (!directories.has(next) && (remaining.length || !/^100/.test(tracked.get(next)?.mode ?? ""))) return;
        current = next;
      }
    }
    return current;
  };
  const ownedFile = path => {
    const entry = resolveTracked(path);
    if (!entry || directories.has(entry)) throw declaredPathError(path);
    const file = join(root, entry);
    const canonical = checkedPath(root, file, path);
    if (canonical !== file) throw declaredPathError(path);
    return canonical;
  };
  const metadata = new Set();
  for (const path of [".pi/settings.json", ...tracked.keys()]) {
    if (path === ".pi/settings.json" || /(?:^|\/)(?:package\.json|\.gitignore|\.ignore|\.fdignore)$/.test(path)) {
      const entry = resolveTracked(path);
      if (entry) metadata.add(entry);
    }
  }
  for (const dir of directories) mkdirSync(join(view, dir), { recursive: true });
  for (const [path, { mode }] of tracked) {
    if (/^100/.test(mode)) writeFileSync(join(view, path), metadata.has(path) ? readFileSync(ownedFile(path)) : "", { flag: "wx" });
  }
  // Stage aliases only after all writes. Invalid links point at a nonexistent
  // private location and fail when discovery reaches them, not elsewhere.
  for (const path of links.keys()) {
    const entry = resolveTracked(path);
    const target = entry === undefined ? join(staging, "invalid-link") : join(view, entry);
    const alias = join(view, path);
    if (process.platform === "win32" && entry !== undefined && !directories.has(entry)) linkSync(target, alias);
    else symlinkSync(target, alias, process.platform === "win32" ? "junction" : undefined);
  }
  return { view, ownedFile };
}

function discoverProjectExtensions(root, declaredSources) {
  if (!existsSync(join(root, ".git"))) {
    for (const entry of collectProjectExtensions(root)) {
      declaredSources.set(entry, { kind: "extension", canonical: checkedPath(root, join(root, entry), entry) });
    }
    return;
  }
  const tracked = new Map();
  for (const row of execFileSync("git", ["ls-files", "--stage", "-z"], {
    cwd: root, encoding: "utf8", maxBuffer: 16 * 1024 * 1024,
  }).split("\0").filter(Boolean)) {
    const tab = row.indexOf("\t");
    const [mode, object, stage] = row.slice(0, tab).split(" ");
    if (stage !== "0") throw new Error(`Unmerged runtime inventory input: ${row.slice(tab + 1)}`);
    tracked.set(row.slice(tab + 1), { mode, object });
  }
  if (![...tracked.keys()].some(path => path === ".pi" || path === ".pi/settings.json" ||
      path === ".pi/extensions" || path.startsWith(".pi/extensions/"))) return;
  const staging = realpathSync(mkdtempSync(join(tmpdir(), "pi-project-inventory-")));
  try {
    const { view, ownedFile } = trackedProjectView(root, staging, tracked);
    for (const entry of collectProjectExtensions(view)) {
      declaredSources.set(entry, { kind: "extension", canonical: ownedFile(entry), ownedFile });
    }
  } finally {
    rmSync(staging, { recursive: true, force: true });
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

const launcherModules = new Map([["worker_threads", "Worker"], ["child_process", "fork"], ["url", "fileURLToPath"]]);

function makeLauncherResolver(checker, builtins) {
  const absent = Symbol("absent property");
  const undefinedValue = Symbol("known undefined");
  const restSource = Symbol("object rest source");
  const primitives = new Map([...launcherModules.values()].map(name => [name, Symbol(name)]));
  const requireNamespaces = new Map([...launcherModules].map(([module, binding]) => [module, new Map([[binding, primitives.get(binding)]])]));
  // Bound recursively composed keys even when many consts refer to the same value.
  let remaining;
  function keyOf(value) {
    if (value === undefinedValue) return "undefined";
    if (value === null) return "null";
    switch (typeof value) {
      case "string":
      case "number":
      case "bigint":
      case "boolean": return String(value);
    }
  }
  function literalValue(node) {
    if (ts.isStringLiteralLike(node)) return node.text;
    if (ts.isNumericLiteral(node)) return Number(node.text);
    if (ts.isBigIntLiteral(node) && node.text.length <= 16_384) {
      try { return BigInt(node.text.slice(0, -1)); } catch { return; }
    }
  }
  function staticName(name, active) {
    if (ts.isComputedPropertyName(name)) return keyOf(fromNode(name.expression, active));
    if (ts.isIdentifier(name)) return name.text;
    return keyOf(literalValue(name));
  }
  function fromSymbol(symbol, active) {
    if (!symbol || active.has(symbol) || active.size >= 128 || --remaining < 0) return;
    active.add(symbol);
    try {
      if (symbol.flags & ts.SymbolFlags.Alias) return fromSymbol(checker.getAliasedSymbol(symbol), active);
      return fromDeclaration(symbol, active);
    } finally { active.delete(symbol); }
  }
  function fromDeclaration(symbol, active) {
    const declaration = symbol.valueDeclaration ?? symbol.declarations?.[0];
    if (!declaration) return;
    if (ts.isSourceFile(declaration)) return declaration;
    const builtin = builtins.get(declaration.getSourceFile().fileName);
    if (builtin && symbol.name === builtin) return primitives.get(builtin);
    if (ts.isExportAssignment(declaration)) return fromNode(declaration.expression, active);
    if (ts.isVariableDeclaration(declaration) && declaration.parent.flags & ts.NodeFlags.Const && declaration.initializer) {
      return fromNode(declaration.initializer, active);
    }
    if (ts.isBindingElement(declaration)) return fromBinding(declaration, active);
  }
  function fromBinding(binding, active) {
    if (!ts.isObjectBindingPattern(binding.parent) || active.has(binding) || active.size >= 128 || --remaining < 0) return;
    const parent = binding.parent.parent;
    let receiver;
    active.add(binding);
    try {
      if (ts.isBindingElement(parent)) receiver = fromBinding(parent, active);
      else if (ts.isVariableDeclaration(parent) && parent.parent.flags & ts.NodeFlags.Const && parent.initializer) {
        receiver = fromNode(parent.initializer, active);
      }
      if (binding.dotDotDotToken) {
        const excluded = new Set();
        for (const sibling of binding.parent.elements) {
          if (sibling === binding) break;
          excluded.add(staticName(sibling.propertyName ?? sibling.name, active));
        }
        return { [restSource]: receiver, excluded };
      }
      const name = staticName(binding.propertyName ?? binding.name, active);
      if (name === undefined) return;
      const value = property(receiver, name, active);
      if ((value === absent || value === undefinedValue) && binding.initializer) return fromNode(binding.initializer, active);
      return value === absent ? undefinedValue : value;
    } finally { active.delete(binding); }
  }
  function missingOwn(name, enumerableOnly, prototype = Object.prototype) {
    // Inherited built-ins can suppress a default, but cannot prove launcher provenance.
    return enumerableOnly || !(name in prototype) ? absent : undefined;
  }
  function property(receiver, name, active, enumerableOnly = false) {
    if (--remaining < 0) return;
    if (typeof receiver === "string") {
      // A boxed string owns enumerable UTF-16 indices and a non-enumerable length.
      const descriptor = Object.getOwnPropertyDescriptor(receiver, name);
      if (descriptor && (!enumerableOnly || descriptor.enumerable)) return descriptor.value;
      return missingOwn(name, enumerableOnly, String.prototype);
    }
    if (receiver === null || receiver === undefinedValue) return enumerableOnly ? absent : undefined;
    if (typeof receiver === "boolean" || typeof receiver === "number" || typeof receiver === "bigint") {
      return missingOwn(name, enumerableOnly, Object.getPrototypeOf(receiver));
    }
    if (receiver instanceof Map) return receiver.get(name) ?? absent;
    if (!receiver || typeof receiver !== "object") return;
    if (restSource in receiver) {
      const value = receiver.excluded.has(name) ? absent : property(receiver[restSource], name, active, true);
      return value === absent ? missingOwn(name, enumerableOnly) : receiver.excluded.has(undefined) ? undefined : value;
    }
    if (ts.isSourceFile(receiver)) {
      const module = checker.getSymbolAtLocation(receiver);
      if (!module) return;
      const entry = checker.getExportsOfModule(module).find(symbol => symbol.name === name);
      return entry ? fromSymbol(entry, active) : absent;
    }
    if (!ts.isObjectLiteralExpression(receiver) || active.has(receiver)) return;
    active.add(receiver);
    try {
      let prototype;
      // Later own properties win. An unknown spread or computed key may
      // replace the requested property, so only continue past proven absence.
      for (let index = receiver.properties.length - 1; index >= 0; index--) {
        const field = receiver.properties[index];
        if (ts.isSpreadAssignment(field)) {
          const spread = property(fromNode(field.expression, active), name, active, true);
          if (spread !== absent) return spread;
          continue;
        }
        const key = staticName(field.name, active);
        if (key === undefined) return;
        // An uncomputed __proto__ initializer sets the prototype, not an own field.
        if (key === "__proto__" && ts.isPropertyAssignment(field) && !ts.isComputedPropertyName(field.name)) {
          prototype = field.initializer;
          continue;
        }
        if (key !== name) continue;
        if (ts.isPropertyAssignment(field)) return fromNode(field.initializer, active);
        if (ts.isShorthandPropertyAssignment(field)) return fromSymbol(checker.getShorthandAssignmentValueSymbol(field), active);
        return;
      }
      if (prototype && !enumerableOnly) {
        const value = fromNode(prototype, active);
        if (value === null) return absent;
        if (value === undefined || (value !== undefinedValue && (typeof value === "object" || typeof value === "symbol"))) {
          return property(value, name, active);
        }
      }
      return missingOwn(name, enumerableOnly);
    } finally { active.delete(receiver); }
  }
  function fromNode(node, active) {
    node = ts.skipOuterExpressions(node);
    if (active.has(node) || active.size >= 128 || --remaining < 0) return;
    if (ts.isObjectLiteralExpression(node)) return node;
    const literal = literalValue(node);
    if (literal !== undefined) return literal;
    if (node.kind === ts.SyntaxKind.NullKeyword) return null;
    if (node.kind === ts.SyntaxKind.TrueKeyword) return true;
    if (node.kind === ts.SyntaxKind.FalseKeyword) return false;
    if (ts.isVoidExpression(node)) return undefinedValue;
    active.add(node);
    try {
      if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
        const member = ts.isPropertyAccessExpression(node) ? staticName(node.name, active) : keyOf(fromNode(node.argumentExpression, active));
        if (member === undefined) return;
        const value = property(fromNode(node.expression, active), member, active);
        return value === absent ? undefinedValue : value;
      }
      if (ts.isIdentifier(node)) {
        const symbol = checker.getSymbolAtLocation(node);
        if (node.text === "undefined" && !symbol?.declarations?.length) return undefinedValue;
        return symbol ? fromSymbol(symbol, active) : primitives.get(node.text);
      }
      if (ts.isPrefixUnaryExpression(node)) {
        const value = fromNode(node.operand, active);
        if (node.operator === ts.SyntaxKind.PlusToken && typeof value === "number") return +value;
        if (typeof value === "number" || typeof value === "bigint") {
          if (node.operator === ts.SyntaxKind.MinusToken) return -value;
          if (node.operator === ts.SyntaxKind.TildeToken) return ~value;
        }
      }
      if (ts.isBinaryExpression(node) && [ts.SyntaxKind.PlusToken, ts.SyntaxKind.MinusToken].includes(node.operatorToken.kind)) {
        const left = fromNode(node.left, active);
        const right = fromNode(node.right, active);
        if (node.operatorToken.kind === ts.SyntaxKind.MinusToken) {
          if (typeof left === "number" && typeof right === "number") return left - right;
          if (typeof left === "bigint" && typeof right === "bigint") return left - right;
          return;
        }
        if (typeof left === "number" && typeof right === "number") return left + right;
        if (typeof left === "bigint" && typeof right === "bigint") return left + right;
        if (typeof left === "string" || typeof right === "string") {
          const first = keyOf(left);
          const last = keyOf(right);
          if (first !== undefined && last !== undefined) return joinKey(first, last);
        }
      }
      if (ts.isTemplateExpression(node)) {
        let text = node.head.text;
        for (const span of node.templateSpans) {
          const value = keyOf(fromNode(span.expression, active));
          if (value === undefined) return;
          text = joinKey(text, value, span.literal.text);
          if (text === undefined) return;
        }
        return text;
      }
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "require" &&
          !checker.getSymbolAtLocation(node.expression) && ts.isStringLiteralLike(node.arguments[0] ?? node)) {
        return requireNamespaces.get(node.arguments[0].text.replace(/^node:/, ""));
      }
    } finally { active.delete(node); }
  }
  function joinKey(...parts) {
    // Longer composed strings are outside the static key analysis.
    if (parts.reduce((length, part) => length + part.length, 0) <= 16_384) return parts.join("");
  }
  return node => {
    remaining = 1024;
    const value = fromNode(node, new Set());
    if (typeof value === "symbol" && primitives.get(value.description) === value) return value.description;
  };
}

function workerTarget(checker, launcherName, node, path) {
  if (!node) return;
  node = ts.skipOuterExpressions(node);
  const initializer = ts.isIdentifier(node) ? constInitializer(checker, node) : undefined;
  if (initializer) return workerTarget(checker, launcherName, initializer, path);
  let args;
  if (ts.isCallExpression(node) && launcherName(node.expression) === "fileURLToPath" && node.arguments.length === 1) {
    return workerTarget(checker, launcherName, node.arguments[0], path);
  }
  // This existing override is supplied only by Server's test fixtures. Inventory its production default.
  if (path === "packages/pi-better-server/src/runtime/query-executor.ts" && ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken && node.left.getText() === "this.options.workerUrl") {
    return workerTarget(checker, launcherName, node.right, path);
  }
  if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "URL") args = node.arguments;
  if (args?.length !== 2 || !ts.isStringLiteralLike(args[0])) return;
  const base = ts.skipOuterExpressions(args[1]);
  if (ts.isPropertyAccessExpression(base) && base.name.text === "url" && ts.isMetaProperty(base.expression) &&
      base.expression.keywordToken === ts.SyntaxKind.ImportKeyword && base.expression.name.text === "meta") return args[0].text;
}

function discoverLaunchTargets(root, sources, entries, projectSources, declared) {
  // Declared entry points can be Node scripts with arbitrary filenames.
  const options = { allowJs: true, allowNonTsExtensions: true, noLib: true, types: [], module: ts.ModuleKind.ESNext };
  const host = ts.createCompilerHost(options);
  const builtinSources = new Map([...launcherModules].map(([name, binding]) => [join(root, `.inventory-${name}.d.ts`), binding]));
  const withinTree = path => !outsideCheckout(relative(root, path));
  const extensions = new Map([["ts", ts.Extension.Ts], ["mts", ts.Extension.Mts], ["cts", ts.Extension.Cts],
    ["js", ts.Extension.Js], ["mjs", ts.Extension.Mjs], ["cjs", ts.Extension.Cjs], ["tsx", ts.Extension.Tsx], ["jsx", ts.Extension.Jsx]]);
  function resolveModule(specifier, from) {
    const builtin = specifier.replace(/^node:/, "");
    if (launcherModules.has(builtin)) return { resolvedFileName: join(root, `.inventory-${builtin}.d.ts`), extension: ts.Extension.Dts };
    if (!/^\.\.?\//.test(specifier)) return undefined;
    const ownedFile = projectSources.get(from);
    function fileExists(path) {
      if (!withinTree(path) || !extensions.has(path.split(".").at(-1)) || /\.d\.[cm]?ts$/.test(path)) return false;
      const entry = relative(root, path).split(sep).join("/");
      // Generated copies of the Server runtime keep its canonical inventory.
      if (generatedRuntimeClient.test(entry) && !declared.has(path)) return false;
      if (ownedFile) {
        try { ownedFile(entry); } catch { return false; }
      }
      return sources.has(path) || statSync(path, { throwIfNoEntry: false })?.isFile();
    }
    const exact = resolve(dirname(from), specifier);
    const target = fileExists(exact) ? { resolvedFileName: exact, extension: extensions.get(exact.split(".").at(-1)) }
      : ts.resolveModuleName(specifier, from, options, {
      fileExists,
      readFile: () => undefined, // Resolve from source paths only, without package configuration.
    }).resolvedModule;
    if (!target) return;
    const file = target.resolvedFileName;
    const entry = relative(root, file).split(sep).join("/");
    const canonical = ownedFile ? ownedFile(entry) : checkedPath(root, file, entry);
    if (!sources.has(canonical)) sources.set(canonical, readFileSync(canonical, "utf8"));
    if (ownedFile) projectSources.set(canonical, ownedFile);
    return { ...target, resolvedFileName: canonical };
  }
  // Find callers of launch-relevant modules before creating the full ASTs.
  // This includes a caller whose only visible identifier is a renamed import.
  const dependents = new Map();
  const imports = new Map();
  const relevant = new Set();
  for (const [path, source] of sources) {
    if (/\b(?:Worker|fork)\b/.test(source)) relevant.add(path);
    const resolvedImports = new Map();
    for (const { fileName: specifier } of ts.preProcessFile(source, true, true).importedFiles) {
      if (resolvedImports.has(specifier)) continue;
      const target = resolveModule(specifier, path);
      resolvedImports.set(specifier, target);
      if (!target) continue;
      if (["Worker", "fork"].includes(builtinSources.get(target.resolvedFileName))) relevant.add(path);
      const parents = dependents.get(target.resolvedFileName) ?? new Set();
      parents.add(path);
      dependents.set(target.resolvedFileName, parents);
    }
    imports.set(path, resolvedImports);
  }
  for (const path of relevant) {
    for (const caller of dependents.get(path) ?? []) relevant.add(caller);
  }
  for (const path of declared) relevant.add(path);
  // Keep value imports available for keys exported by modules which do not
  // mention a launcher. Type-only, dynamic and side-effect edges introduce no
  // static bindings for the key resolver.
  host.resolveModuleNameLiterals = (literals, from) => literals.map(literal => {
    const target = imports.get(from)?.get(literal.text);
    if (!target) return {};
    const declaration = literal.parent;
    const importsValue = ts.isImportDeclaration(declaration) && declaration.importClause && !declaration.importClause.isTypeOnly;
    const exportsValue = ts.isExportDeclaration(declaration) && !declaration.isTypeOnly;
    return relevant.has(target.resolvedFileName) || builtinSources.has(target.resolvedFileName) || importsValue || exportsValue
      ? { resolvedModule: target } : {};
  });
  host.readFile = path => {
    const builtin = builtinSources.get(path);
    if (builtin) return `export const ${builtin}: unknown; export default { ${builtin} };`;
    // The generated domain puts its provenance comment before the copied shebang.
    return sources.get(resolve(path))?.replace(/^(\/\/ Generated fixed launch domain [^\r\n]+\r?\n)#!/, "$1//");
  };
  const program = ts.createProgram([...relevant], options, host);
  for (const source of relevant) {
    if (!program.getSourceFile(source)) throw new Error(`Runtime launch source could not be loaded by the parser: ${source}`);
  }
  const syntaxError = [...relevant].flatMap(path => program.getSyntacticDiagnostics(program.getSourceFile(path)))[0];
  if (syntaxError) throw new Error(`Could not parse runtime launch source ${syntaxError.file?.fileName}: ${ts.flattenDiagnosticMessageText(syntaxError.messageText, " ")}`);
  const checker = program.getTypeChecker();
  const launcherName = makeLauncherResolver(checker, builtinSources);
  const rootRealPath = realpathSync(root);
  const inTreeFile = path => statSync(path, { throwIfNoEntry: false })?.isFile() && !outsideCheckout(relative(rootRealPath, realpathSync(path)));
  for (const file of program.getSourceFiles()) {
    if (file.isDeclarationFile || !relevant.has(file.fileName)) continue;
    const path = relative(root, file.fileName).split(sep).join("/");
    function visit(node) {
      const kind = ts.isNewExpression(node) ? "Worker" : ts.isCallExpression(node) ? "fork" : undefined;
      if (kind && launcherName(node.expression) === kind) {
        const line = file.getLineAndCharacterOfPosition(node.getStart()).line + 1;
        const label = `${path}:${line}: ${kind}`;
        const value = workerTarget(checker, launcherName, node.arguments?.[0], path);
        if (!value || !/^\.\.?\//.test(value)) throw new Error(`${label} entry must be a static relative URL based on import.meta.url`);
        const url = new URL(value, pathToFileURL(file.fileName));
        const target = fileURLToPath(url);
        const targetRelative = relative(root, target);
        const entry = targetRelative.split(sep).join("/");
        const [generated, source] = generatedWorkerSources.get(path) ?? [];
        // A present target must itself be a file within the checkout, even for build outputs.
        const checkedFile = entry === generated && !statSync(target, { throwIfNoEntry: false }) ? join(root, source) : target;
        const ownedFile = projectSources.get(file.fileName);
        let valid = false;
        if (!url.search && !url.hash && !outsideCheckout(targetRelative)) {
          try { valid = ownedFile ? Boolean(ownedFile(entry)) : inTreeFile(checkedFile); }
          catch (error) { if (!ownedFile) throw error; }
        }
        if (!valid) {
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
  for (const [path, { kind, canonical, ownedFile }] of declaredSources) {
    if (kind === "extension") entries.add(`extension:${path}`);
    if (ownedFile) projectSources.set(canonical, ownedFile);
    if (path === bundledOllama || sources.has(canonical)) continue;
    const source = readFileSync(canonical, "utf8");
    if (kind === "bin" && shellShebang.test(source)) continue;
    sources.set(canonical, source);
  }
  const declared = new Set(sources.keys());
  for (const path of globSync(sourceGlobs, options)) {
    if (declaredSources.has(path) || /(?:^|\/)(?:scripts|fixtures|generated)\/|\.(?:test|spec)\./.test(path)) continue;
    const canonical = checkedPath(root, join(root, path), path);
    if (sources.has(canonical)) continue;
    const source = readFileSync(canonical, "utf8");
    sources.set(canonical, source);
  }
  if (sources.size) discoverLaunchTargets(root, sources, entries, projectSources, declared);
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
