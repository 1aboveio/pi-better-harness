import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { retainInstalledGeneration } from "../extensions/runtime-generation/generation.ts";

test("Pi workspace state beside installed packages is excluded from the retained generation", { skip: process.platform === "win32" }, t => {
  const agent = realpathSync(mkdtempSync(join(tmpdir(), "generation-pi-state-")));
  t.after(() => rmSync(agent, { recursive: true, force: true }));
  const npm = join(agent, "npm"), modules = join(npm, "node_modules");
  const installed = join(modules, "pi-better-harness");
  mkdirSync(installed, { recursive: true });
  const entry = { version: "1.0.0" };
  const lock = JSON.stringify({ lockfileVersion: 3, packages: { "node_modules/pi-better-harness": entry } });
  writeFileSync(join(installed, "package.json"), JSON.stringify(entry));
  writeFileSync(join(npm, "package-lock.json"), lock);
  writeFileSync(join(modules, ".package-lock.json"), lock);
  mkdirSync(join(modules, ".pi", "loops"), { recursive: true });
  const generation = retainInstalledGeneration(agent, installed);
  assert.equal(existsSync(join(generation.root, "..", ".pi")), false);
  writeFileSync(join(installed, "package.json"), JSON.stringify({ version: "2.0.0" }));
  assert.equal(retainInstalledGeneration(agent, installed), generation);
  assert.deepEqual(JSON.parse(readFileSync(join(generation.root, "package.json"), "utf8")), entry);
});