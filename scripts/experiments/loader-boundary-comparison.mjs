import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

assert.equal(process.versions.node, "24.14.1", "Run with the managed Node pin");
const root = mkdtempSync(join(realpathSync.native(tmpdir()), "pi-loader-boundary-"));
const inside = join(root, "runtime");
try {
  for (const [directory, name, source] of [[root, "outside-1066", "outside"], [inside, "inside-1066", "inside"]]) {
    const pkg = join(directory, "node_modules", name);
    mkdirSync(pkg, { recursive: true });
    writeFileSync(join(pkg, "package.json"), JSON.stringify({ name, exports: "./data.json" }));
    writeFileSync(join(pkg, "data.json"), JSON.stringify({ source }));
  }
  const entry = join(inside, "probe.mjs");
  writeFileSync(entry, `
    import { readFileSync } from "node:fs";
    import { createRequire, findPackageJSON, registerHooks } from "node:module";
    const [mode, outsideFile] = process.argv.slice(2);
    const require = createRequire(import.meta.url);
    if (mode === "explicit-map") {
      registerHooks({ resolve(name, context, next) {
        if (name === "inside-1066") return { url: new URL("./node_modules/inside-1066/data.json", import.meta.url).href, shortCircuit: true };
        if (name === "outside-1066") throw Object.assign(new Error("Unlisted fixture package"), { code: "PI_UNLISTED_FIXTURE" });
        // The probe intentionally covers these two package names only.
        return next(name, context);
      } });
    }
    async function result(action) {
      try { return await action(); } catch (error) { return error.code ?? error.name; }
    }
    const outside = "outside-1066", inside = "inside-1066";
    const check = async name => ({
      cjsResolve: await result(() => require.resolve(name)),
      cjsData: await result(() => require(name).source),
      esmResolve: await result(() => import.meta.resolve(name)),
      esmData: await result(async () => (await import(name, { with: { type: "json" } })).default.source),
      metadata: await result(() => findPackageJSON(name, import.meta.url)),
    });
    console.log(JSON.stringify({ mode, inside: await check(inside), outside: await check(outside),
      directRead: await result(() => JSON.parse(readFileSync(outsideFile, "utf8")).source) }));
  `);
  for (const mode of ["stock", "node-permission", "explicit-map"]) {
    const flags = ["--no-global-search-paths"];
    if (mode === "node-permission") flags.push("--permission", `--allow-fs-read=${inside}`);
    const run = spawnSync(process.execPath, [...flags, entry, mode, join(root, "node_modules/outside-1066/data.json")], {
      cwd: inside, env: process.platform === "win32" ? { SystemRoot: process.env.SystemRoot } : {}, encoding: "utf8", timeout: 15_000,
    });
    if (run.error) throw run.error;
    assert.equal(run.status, 0, run.stderr);
    const observed = JSON.parse(run.stdout);
    console.log(JSON.stringify(observed));
    assert.equal(observed.inside.cjsData, "inside");
    assert.equal(observed.inside.esmData, "inside");
    if (mode === "stock") assert.equal(observed.outside.cjsData, "outside");
    if (mode === "node-permission") {
      assert.equal(observed.directRead, "ERR_ACCESS_DENIED");
      for (const key of ["cjsResolve", "cjsData", "esmResolve", "esmData"]) assert.equal(observed.outside[key], "ERR_ACCESS_DENIED");
      assert.match(observed.outside.metadata, /outside-1066/);
    }
    if (mode === "explicit-map") {
      // Require the real module loads to be denied, and record the separate metadata APIs.
      for (const key of ["cjsData", "esmResolve", "esmData"]) assert.equal(observed.outside[key], "PI_UNLISTED_FIXTURE");
      assert.match(observed.outside.cjsResolve, /outside-1066/);
      assert.match(observed.outside.metadata, /outside-1066/);
    }
  }
} finally {
  rmSync(root, { recursive: true, force: true, maxRetries: 3 });
}
