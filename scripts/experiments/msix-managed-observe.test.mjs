import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";

test("daemon observer reports the real loader paths and leaves unrelated children alone", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pi msix loader ")));
  function put(base, path, text) {
    const target = join(root, base, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, text);
    return target;
  }
  try {
    const preload = put("pkg", "msix-managed-observe.mjs", "");
    copyFileSync(new URL("./msix-managed-observe.mjs", import.meta.url), preload);
    put("pkg", "runtime/package.json", '{"type":"module"}');
    const cli = put("pkg", "runtime/src/cli.ts", 'import { answer } from "./server.ts"; console.log(answer);');
    const server = put("pkg", "runtime/src/server.ts", 'export { answer } from "@earendil-works/pi-coding-agent";');
    const sdk = "runtime/node_modules/@earendil-works/pi-coding-agent";
    put("pkg", sdk + "/package.json", '{"type":"module","exports":"./dist/index.js"}');
    const sdkEntry = put("pkg", sdk + "/dist/index.js", 'export const answer = "stock result";');
    const marker = put("state", "node_modules/pi-msix-marker/index.json", '{"fixture":"outside-data"}');
    put("state", "node_modules/pi-msix-marker/package.json", '{"main":"index.json"}');
    const other = put("pkg", "worker.mjs", 'console.log("separate worker");');
    const logs = join(root, "trace");
    const run = (path, versionProbe = "0") => execFileSync(process.execPath, ["--import", pathToFileURL(preload).href, path], {
      cwd: join(root, "state"), encoding: "utf8", timeout: 5000,
      env: { ...process.env, PI_SERVER_GUARDED_CHILD: "1", PI_MSIX_MANAGED_LOG: logs, PI_MSIX_ANCESTOR_MARKER: "pi-msix-marker",
        PI_MSIX_MANAGED_VERSION_PROBE: versionProbe },
    }).trim();
    const readLoads = () => readFileSync(logs + ".loads.log", "utf8").trim().split(/\r?\n/).map(JSON.parse);

    assert.equal(run(other, "1"), "separate worker");
    assert.equal(existsSync(logs + ".loads.log"), false);
    assert.equal(run(cli), "stock result");
    const [control, ...loads] = readLoads();
    assert.deepEqual(control, { pid: control.pid, cwdResolution: marker, codeResolution: { code: "MODULE_NOT_FOUND" } });
    assert.ok(loads.every(entry => entry.pid === control.pid));
    assert.deepEqual(loads.map(entry => entry.loaded).sort(), [cli, server, sdkEntry].sort());

    put("state", "msix-managed-version.mjs", 'throw new Error("Loaded the writable decoy");');
    for (const version of ["1.0.0.0", "2.0.0.0", "1.0.0.0"]) {
      rmSync(logs + ".loads.log");
      const versionModule = put("pkg", "msix-managed-version.mjs", `export default '${version}';`);
      assert.equal(run(cli, "1"), "stock result");
      const [witness, control, ...loads] = readLoads();
      assert.deepEqual(witness, { pid: control.pid, packageVersion: version, versionModule });
      assert.deepEqual(loads.map(entry => entry.loaded).sort(), [cli, server, sdkEntry].sort());
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
