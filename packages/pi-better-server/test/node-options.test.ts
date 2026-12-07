import assert from "node:assert/strict";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { managedNodeLaunch } from "../src/runtime/node-options.ts";

test("managed Node launch removes only the designated preload from the environment and argv", () => {
  const specifier = "file:///tmp/install%20hook.mjs";
  const inherited = {
    PI_SERVER_INSTALLER_PRELOAD: specifier,
    NODE_OPTIONS: `--max-old-space-size=512 --import "${specifier}" --require=./audit.cjs --title="Pi Worker" --import=${specifier} --import=./user.mjs`,
    CUSTOM_OPTION: "keep",
  };
  const args = ["--import", "tsx", "--import", specifier, "-r", "./audit.cjs", `--require=${specifier}`, "--conditions=custom"];
  const result = managedNodeLaunch(inherited, args);
  assert.deepEqual(result.env, {
    NODE_OPTIONS: '--max-old-space-size=512 --require=./audit.cjs --title="Pi Worker" --import=./user.mjs',
    CUSTOM_OPTION: "keep",
  });
  assert.deepEqual(result.execArgv, ["--import", "tsx", "-r", "./audit.cjs", "--conditions=custom"]);
  assert.equal(inherited.PI_SERVER_INSTALLER_PRELOAD, specifier);
  assert.ok(inherited.NODE_OPTIONS.includes(specifier));
  assert.ok(args.includes(specifier));
});

test("managed Node launch recognizes only the reserved cached-Node filename within .tmp", () => {
  const dir = resolve("installer scratch");
  const filename = "pi-update-use-cached-node-20261207.mjs";
  const reserved = join(dir, ".tmp", filename);
  const deliberate = `--import=${pathToFileURL(join(dir, filename)).href} --import=./.tmp/user.mjs --import=./.tmp/${filename}`;
  const inherited = { NODE_OPTIONS: `--import "${reserved.replaceAll("\\", "\\\\")}" ${deliberate} --import=${pathToFileURL(reserved).href}` };
  assert.equal(managedNodeLaunch(inherited).env.NODE_OPTIONS, deliberate);
  assert.equal(managedNodeLaunch({ NODE_OPTIONS: `--import=${pathToFileURL(reserved).href}` }).env.NODE_OPTIONS, "");
});

test("managed Node launch preserves unrelated options and their quoting", () => {
  const NODE_OPTIONS = '  --title="a\\\"b --import=./user.mjs" --import ./user.mjs  -r ./user.cjs ';
  assert.equal(managedNodeLaunch({ NODE_OPTIONS }).env.NODE_OPTIONS, NODE_OPTIONS);
  assert.equal(managedNodeLaunch({ NODE_OPTIONS, PI_SERVER_INSTALLER_PRELOAD: "./other.mjs" }).env.NODE_OPTIONS, NODE_OPTIONS);
  const malformed = '--import=/marked.mjs --title="unterminated';
  assert.equal(managedNodeLaunch({ NODE_OPTIONS: malformed, PI_SERVER_INSTALLER_PRELOAD: "/marked.mjs" }).env.NODE_OPTIONS, malformed);
  assert.equal(managedNodeLaunch({ NODE_OPTIONS: '-r "./installer hook.cjs" --no-warnings', PI_SERVER_INSTALLER_PRELOAD: "./installer hook.cjs" }).env.NODE_OPTIONS, "--no-warnings");
});

test("managed Node launch respects Windows environment key matching", { skip: process.platform !== "win32" }, () => {
  const result = managedNodeLaunch({ Node_Options: "--import=./installer.mjs --no-warnings", Pi_Server_Installer_Preload: "./installer.mjs" });
  assert.deepEqual(result.env, { Node_Options: "--no-warnings" });
});
