import { execFileSync } from "node:child_process";
import { constants, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { transformSync } from "esbuild";
import ts from "typescript";
import { selectPackedResult } from "./stage-harness-dependencies.mjs";

const root = resolve(import.meta.dirname, "..");
const workspace = "pi-better-background-tasks";
const packageDir = join(root, "packages", workspace);
const modules = [
  "src/observed-waits.ts", "src/runtime.ts", "src/tools.ts",
  "src/shared-navigator.ts", "src/shared-log-utils.ts", "src/output.ts",
];

function pack(cwd, destination, args) {
  const npmArgs = ["pack", "--dry-run=false", "--json", "--pack-destination", destination, ...args];
  const npmScript = process.env.npm_execpath;
  const output = npmScript
    ? execFileSync(process.execPath, [npmScript, ...npmArgs], { cwd, encoding: "utf8" })
    : execFileSync("npm", npmArgs, { cwd, encoding: "utf8" });
  const result = selectPackedResult(output);
  if (result?.name !== workspace || !result.filename || basename(result.filename) !== result.filename) {
    throw new Error(`Expected npm pack metadata for ${workspace}`);
  }
  return result;
}

function resolveLocalImports(code, file) {
  const parsed = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const replacements = [];
  function visit(node) {
    let specifier;
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) specifier = node.moduleSpecifier;
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) specifier = node.arguments[0];
    if (specifier && ts.isStringLiteral(specifier) && /^(?:\.\/|\.\.\/).*\.js$/.test(specifier.text)) {
      const typedPath = specifier.text.replace(/\.js$/, ".ts");
      if (!existsSync(resolve(dirname(file), specifier.text)) && existsSync(resolve(dirname(file), typedPath))) {
        replacements.push({ start: specifier.getStart(parsed), end: specifier.end, value: JSON.stringify(typedPath) });
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(parsed);
  for (const { start, end, value } of replacements.reverse()) code = code.slice(0, start) + value + code.slice(end);
  return code;
}

if (process.argv.length !== 3) throw new Error("Usage: npm run pack:compact-background -- <output-directory>");
const destination = resolve(process.argv[2]);
const scratch = mkdtempSync(join(tmpdir(), "pi-pack-background-"));
try {
  const original = pack(root, scratch, ["-w", workspace]);
  const stage = join(scratch, "stage");
  const declarations = join(scratch, "declarations");
  mkdirSync(stage);
  execFileSync("tar", ["-xzf", join(scratch, original.filename), "--strip-components=1", "-C", stage]);

  const require = createRequire(import.meta.url);
  const declarationConfig = join(scratch, "tsconfig.json");
  writeFileSync(declarationConfig, JSON.stringify({
    extends: join(packageDir, "tsconfig.json"),
    compilerOptions: {
      rootDir: packageDir,
      typeRoots: [join(root, "node_modules/@types"), join(root, "node_modules")],
      declaration: true,
      emitDeclarationOnly: true,
      noEmit: false,
      outDir: declarations,
    },
    include: [],
    files: modules.map(path => join(packageDir, path)),
  }));
  execFileSync(process.execPath, [require.resolve("typescript/bin/tsc"), "-p", declarationConfig], { cwd: root, stdio: "inherit" });

  const manifestPath = join(stage, "package.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  const added = [];
  for (const path of modules) {
    const source = join(stage, path);
    const input = readFileSync(source, "utf8");
    if (input !== readFileSync(join(packageDir, path), "utf8")) throw new Error(`Packed source differs from declaration input: ${path}`);
    const { code } = transformSync(input, {
      sourcefile: path, loader: "ts", format: "esm", target: "es2022", minifyWhitespace: true,
      minifyIdentifiers: true, minifySyntax: true, keepNames: true, legalComments: "inline", charset: "utf8",
    });
    const runtime = path.replace(/\.ts$/, ".compact.mjs");
    const declaration = path.replace(/\.ts$/, ".compact.d.mts");
    const specifier = JSON.stringify(`./${basename(runtime)}`);
    const typesPath = join(declarations, path.replace(/\.ts$/, ".d.ts"));
    const types = readFileSync(typesPath, "utf8");
    // These six modules may be imported by their original paths by runtime and type consumers.
    writeFileSync(source, `export * from ${specifier};\n${/\bexport default\b/.test(types) ? `export { default } from ${specifier};\n` : ""}`);
    writeFileSync(join(stage, runtime), resolveLocalImports(code, source));
    writeFileSync(join(stage, declaration), types);
    added.push(runtime, declaration);
  }
  manifest.files.push(...added);
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n");

  const output = join(scratch, "output");
  mkdirSync(output);
  const result = pack(stage, output, ["--ignore-scripts"]);
  const expected = new Set([...original.files.map(file => file.path), ...added]);
  if (result.files.length !== expected.size || result.files.some(file => !expected.has(file.path))) {
    throw new Error("Compact tarball has an unexpected file inventory");
  }
  if (result.size >= original.size) throw new Error(`Compact tarball did not get smaller (${original.size} -> ${result.size} bytes)`);
  mkdirSync(destination, { recursive: true });
  const filename = join(destination, result.filename);
  copyFileSync(join(output, result.filename), filename, constants.COPYFILE_EXCL);
  console.log(JSON.stringify({ filename, size: result.size, originalSize: original.size }));
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
