import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const hash = bytes => createHash("sha256").update(bytes).digest("hex");
const read = file => readFileSync(file, "utf8");
const localPath = path => path && !path.split(/[\\/]/).some(part => !part || part === ".." || part === "node_modules") && !path.includes(":");
const compiler = hash(readFileSync(fileURLToPath(import.meta.url)));
// These public modules are imported by Supervisor at registration time.
const support = {
  "pi-better-server": ["src/client.ts", "src/runtime/socket.ts", ...["scenarios", "scope", "recipient", "outcome-recovery"].map(part => `src/runtime/supervisor-${part}.ts`)],
  "pi-better-subagents": ["catalog-host-admission.ts", "supervisor-client.mjs"],
  "pi-better-background-tasks": ["src/shared-callback-batcher.ts"],
  "pi-better-goal": ["src/stall.ts", "src/shared-stall-detector.ts", "src/goal-state.ts", "src/preferences.ts"],
};

function valid(root, entry, out) {
  try {
    const info = JSON.parse(read(out + ".json"));
    return info.compiler === compiler && info.entry === entry && info.code === hash(readFileSync(out + ".cjs")) &&
      Array.isArray(info.dependencies) && Object.keys(info.inputs).length > 0 &&
      Object.entries(info.inputs).every(([path, digest]) => localPath(path) && hash(readFileSync(join(root, path))) === digest);
  } catch { return false; }
}

function publish(path, data) {
  const tmp = path + "." + randomUUID();
  try {
    writeFileSync(tmp, data, { flag: "wx" });
    renameSync(tmp, path);
  } finally { rmSync(tmp, { force: true }); }
}

export async function compileExtension(root, entry, force = false, modules) {
  root = realpathSync(root);
  if (!localPath(entry)) throw new Error(`Invalid extension entry ${entry}`);
  const out = join(root, "dist/extensions", entry);
  if (!force && valid(root, entry, out)) return false;
  mkdirSync(dirname(out), { recursive: true });
  // Do not leave a stale entry enabled if the local compiler is unavailable.
  rmSync(out + ".json", { force: true });
  const { build } = await import("esbuild");
  const input = modules ? {
    stdin: { resolveDir: root, contents: modules.map((file, i) =>
      `import * as m${i} from "./${file}"; exports[${JSON.stringify(file)}] = m${i};`).join("\n") },
  } : { entryPoints: [entry] };
  const result = await build({
    ...input, absWorkingDir: root, bundle: true, write: false, metafile: true,
    logLevel: "silent", platform: "node", target: "node22", format: "cjs", packages: "external", charset: "utf8",
    plugins: [{
      name: "original-extension-locations",
      setup(builder) {
        builder.onLoad({ filter: /\.(?:ts|m?js)$/ }, ({ path }) => {
          const source = read(path);
          if (!source.includes("import.meta")) return;
          const file = relative(root, path).split(sep).join("/");
          return { contents: source.replaceAll("import.meta.", `__location(${JSON.stringify(file)}).`),
            loader: path.endsWith(".ts") ? "ts" : "js" };
        });
      },
    }],
  });
  const inputs = {};
  for (const path of Object.keys(result.metafile.inputs)) {
    if (path === "<stdin>") continue;
    if (!localPath(path)) throw new Error(`Unexpected bundled dependency ${path}`);
    inputs[path] = hash(readFileSync(join(root, path)));
  }
  const dependencies = [...new Set(Object.values(result.metafile.outputs).flatMap(output =>
    output.imports.map(item => item.path).filter(name => name.startsWith("pi-better-"))))];
  // The Pi loader supplies the host SDK. Ordinary dependencies resolve next
  // to the original package, including nested npm installs.
  const code = `"use strict";
const { createRequire } = require("node:module");
const { pathToFileURL } = require("node:url");
const { join } = require("node:path");
module.exports = function load(root, peers) {
  const __location = file => {
    const path = join(root, file);
    return { url: pathToFileURL(path).href, resolve: name => pathToFileURL(createRequire(path).resolve(name)).href };
  };
  const native = createRequire(join(root, ${JSON.stringify(entry)}));
  const require = name => Object.hasOwn(peers, name) ? peers[name] : native(name);
  const module = { exports: {} };
  const exports = module.exports;
  ${result.outputFiles[0].text}
  return module.exports;
};
`;
  publish(out + ".cjs", code);
  publish(out + ".json", JSON.stringify({ compiler, entry, code: hash(code), inputs, dependencies }));
  return true;
}

export async function preparePackage(root, force = false) {
  const manifest = JSON.parse(read(join(root, "package.json")));
  const entries = manifest.name === "pi-better-server" ? ["src/detach/extension.ts", "src/remote-client/extension.ts"] :
    manifest.name === "pi-better-harness" ? ["extensions/supervisor/index.ts"] : manifest.pi.extensions;
  if (support[manifest.name]) await compileExtension(root, "support", force, support[manifest.name]);
  for (const raw of entries) {
    await compileExtension(root, raw.replace(/^\.\//, ""), force);
  }
}

async function install(root, workspace) {
  const manifest = join(root, "package.json");
  const require = createRequire(manifest);
  for (const name of ["server", "subagents", "background-tasks", "goal", "sandbox", "ssh", "harness"]) {
    try {
      const pkg = "pi-better-" + name;
      const dir = workspace ? join(root, "packages", pkg) : name === "harness" ? root : dirname(require.resolve(pkg + "/package.json"));
      await preparePackage(dir);
    } catch (error) {
      console.warn(`Could not prepare ${name} extensions. Using TypeScript sources. ${error.message}`);
    }
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  if (process.argv.includes("--pack")) await preparePackage(process.cwd(), true);
  else if (process.argv.includes("--workspace")) await install(process.cwd(), true);
  else if (!process.env.npm_config_local_prefix || process.env.npm_config_local_prefix === process.cwd() || fileURLToPath(import.meta.url).split(sep).includes("node_modules")) await install(process.cwd(), false);
}
