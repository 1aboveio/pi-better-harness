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

test("managed Node launch drops npm credentials and retains non-secret runtime settings", () => {
  const credentials = {
    NPM_TOKEN: "fixture-only",
    Node_Auth_Token: "fixture-only",
    Npm_Auth_Token: "fixture-only",
    NPM_CONFIG__AUTH: "fixture-only",
    NPM_CONFIG_KEY: "fixture-only",
    "npm_config_//mirror.example.invalid:8443/npm/:_authToken": "fixture-only",
    "NPM_CONFIG_//mirror.example.invalid/npm/:_AUTH": "fixture-only",
    "NPM_CONFIG_//mirror.example.invalid/npm/:USERNAME": "fixture-only",
    "npm_config_//mirror.example.invalid/npm/:_password": "fixture-only",
    ProXy: "http://fixture-user:fixture-pass@proxy.example.invalid:8080",
    http_proxy: "http://fixture-user@proxy.example.invalid:8080",
    HTTPS_PROXY: "http://:fixture-pass@proxy.example.invalid:8080",
    ALL_PROXY: "socks5://fixture-user:fixture-pass@proxy.example.invalid:1080",
    "NPM_CONFIG_HTTPS-PROXY": "http://fixture-user:fixture-pass@proxy.example.invalid:8080",
    npm_config_https_proxy: "fixture-user:fixture-pass@proxy.example.invalid:8080",
    npm_config_registry: "https://fixture-user:fixture-pass@mirror.example.invalid/npm/",
  };
  const retained = {
    PATH: "/fixture/bin",
    HOME: "/fixture/home",
    OPENAI_API_KEY: "fixture-only",
    npm_config_proxy: "http://proxy.example.invalid:8080/route@name",
    NO_PROXY: "localhost,.example.invalid",
    npm_config_noproxy: "localhost",
    npm_config_cafile: "/fixture/ca.pem",
    "npm_config_@scope:registry": "https://mirror.example.invalid/npm/",
  };
  const inherited = { ...credentials, ...retained };
  assert.deepEqual(managedNodeLaunch(inherited).env, retained);
  assert.deepEqual(inherited, { ...credentials, ...retained });
});

test("managed Node launch respects Windows environment key matching", { skip: process.platform !== "win32" }, () => {
  const result = managedNodeLaunch({ Node_Options: "--import=./installer.mjs --no-warnings", Pi_Server_Installer_Preload: "./installer.mjs" });
  assert.deepEqual(result.env, { Node_Options: "--no-warnings" });
});
