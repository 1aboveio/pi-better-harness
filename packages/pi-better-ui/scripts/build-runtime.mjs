import { build } from "esbuild";
import { createRequire } from "node:module";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const require = createRequire(import.meta.url);
const out = new URL("../runtime/", import.meta.url);
const common = { absWorkingDir: root, bundle: true, legalComments: "none", minify: true, format: "esm" };
const [guest] = (await build({ ...common, entryPoints: ["src/jsx/guest.ts"], platform: "neutral",
  mainFields: ["module", "main"], define: { "process.env.NODE_ENV": '"production"' }, write: false })).outputFiles;
const exportsOf = name => Object.keys(require(name)).map(key => `export const ${key} = lib.${key};`).join("\n");
const shim = (name, binding) => `import { ${binding} as lib } from "runtime"; export default lib;\n${exportsOf(name)}`;
const engine = await readFile(require.resolve("quickjs-wasi/quickjs.wasm"));

await mkdir(out, { recursive: true });
await Promise.all([
  build({ ...common, entryPoints: ["src/jsx/compile-worker.ts"], platform: "node", target: "node22", packages: "external",
    outfile: fileURLToPath(new URL("compiler.mjs", out)) }),
  build({ ...common, entryPoints: { host: "src/jsx/host.ts", worker: "src/jsx/worker.ts" }, target: "es2022", platform: "browser",
    outdir: fileURLToPath(out), define: {
      GUEST_RUNTIME: JSON.stringify(guest.text), REACT_MODULE: JSON.stringify(shim("react", "react")),
      JSX_MODULE: JSON.stringify(shim("react/jsx-runtime", "jsxRuntime")), WASM_BASE64: JSON.stringify(engine.toString("base64")),
    } }),
  writeFile(new URL("THIRD-PARTY.txt", out), (await Promise.all(["quickjs-wasi", "react", "react-reconciler", "scheduler"].map(async name => {
    return `${name}\n${await readFile(new URL("./LICENSE", import.meta.resolve(`${name}/package.json`)), "utf8")}`;
  }))).join("\n\n")),
  copyFile(new URL("../src/jsx/runtime-api.d.ts", import.meta.url), new URL("host.d.ts", out)),
]);
