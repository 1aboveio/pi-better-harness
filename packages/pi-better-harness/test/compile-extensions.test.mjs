import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { compileExtension } from "../lib/compile-extensions.mjs";

test("prepack and local install reuse verified JS, rebuild changed inputs and disable a failed rebuild", async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-extension-build-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const entry = "src/index.ts";
  const out = join(root, "dist/extensions", entry);
  const file = join(root, "src/lib/value.ts");
  mkdirSync(join(root, "src/lib"), { recursive: true });
  writeFileSync(file, "export const location: string = import.meta.url;");
  writeFileSync(join(root, entry), `
    import { location } from "./lib/value.js";
    import { VERSION } from "@earendil-works/pi-coding-agent";
    export default () => [location, VERSION];
  `);
  assert.equal(await compileExtension(root, entry, true), true);
  const code = readFileSync(out + ".cjs", "utf8");
  const load = createRequire(import.meta.url)(out + ".cjs");
  assert.deepEqual(load(root, { "@earendil-works/pi-coding-agent": { VERSION: "host" } }).default(),
    [pathToFileURL(file).href, "host"]);
  const before = statSync(out + ".json", { bigint: true });
  assert.equal(await compileExtension(root, entry), false);
  assert.equal(statSync(out + ".json", { bigint: true }).mtimeNs, before.mtimeNs);
  writeFileSync(out + ".cjs", "partial");
  assert.equal(await compileExtension(root, entry), true);
  assert.equal(readFileSync(out + ".cjs", "utf8"), code);
  writeFileSync(file, "export const location = 'updated';");
  assert.equal(await compileExtension(root, entry), true);
  assert.match(readFileSync(out + ".cjs", "utf8"), /updated/);
  rmSync(out + ".cjs");
  assert.equal(await compileExtension(root, entry), true);
  rmSync(file);
  await assert.rejects(compileExtension(root, entry), /Could not resolve/);
  assert.equal(existsSync(out + ".json"), false);
  await assert.rejects(compileExtension(root, "../outside.ts"), /Invalid extension entry/);
});
