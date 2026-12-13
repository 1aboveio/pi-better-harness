import assert from "node:assert/strict";
import test, { after } from "node:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { componentPackages, run as runCli } from "../lib/cli.mjs";

const agentDir = mkdtempSync(join(tmpdir(), "harness-cli-"));
after(() => rmSync(agentDir, { recursive: true, force: true }));
const run = (args, options) => runCli(args, { agentDir, ...options });

function output() {
  let value = "";
  return {
    stream: { write: (chunk) => { value += chunk; } },
    read: () => value,
  };
}

const pi = process.platform === "win32" ? "pi.cmd" : "pi";
const noHarness = () => ({ harnessRegistered: false });

test("the CLI exposes web commands only with explicit opt-in", t => {
  const previous = process.env.PI_HARNESS_WEB_UI;
  t.after(() => {
    if (previous === undefined) delete process.env.PI_HARNESS_WEB_UI;
    else process.env.PI_HARNESS_WEB_UI = previous;
  });
  delete process.env.PI_HARNESS_WEB_UI;
  for (const value of [undefined, "", "0", "true", "1"]) {
    if (value !== undefined) process.env.PI_HARNESS_WEB_UI = value;
    const stdout = output();
    assert.equal(run(["--help"], { stdout: stdout.stream }), 0);
    assert.equal(stdout.read().includes("pi-better-harness web"), value === "1");
    assert.equal(stdout.read().includes("|web>"), value === "1");
    if (value === "1") continue;
    for (const args of [["web"], ["instructions", "web"]]) {
      const stderr = output();
      assert.equal(run(args, { stderr: stderr.stream }), 1);
      assert.match(stderr.read(), /PI_HARNESS_WEB_UI=1/);
    }
  }
});

test("install configures every component as a standalone Pi package", () => {
  const calls = [];
  const status = run(["install"], {
    preflight: noHarness,
    configure: () => {},
    spawn: (command, args, options) => {
      calls.push({ command, args, options });
      return { status: 0 };
    },
  });

  assert.equal(status, 0);
  const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  const expected = componentPackages.map((name) => {
    const pinned = ["pi-better-server", "pi-better-subagents", "pi-better-background-tasks", "pi-better-goal", "pi-better-ssh"].includes(name);
    return ["install", pinned ? `npm:${name}@${manifest.dependencies[name]}` : `npm:${name}`];
  });
  assert.ok(componentPackages.includes("pi-better-server"));
  assert.deepEqual(calls.map((call) => call.args), [...expected, ["install", `npm:pi-better-harness@${manifest.version}`]]);
  assert.ok(calls.every((call) => call.command === pi));
  assert.ok(calls.every((call) => call.options.stdio === "inherit"));
});

test("install leaves consent prompts and scope selection to Pi", () => {
  const calls = [];
  const configured = [];
  const status = run(["install", "--local"], {
    preflight: (local) => {
      assert.equal(local, true);
      return { harnessRegistered: false };
    },
    configure: (local) => configured.push(local),
    spawn: (_command, args) => {
      calls.push(args);
      return { status: 0 };
    },
  });

  assert.equal(status, 0);
  assert.deepEqual(configured, [true]);
  for (const args of calls) {
    assert.deepEqual(args.slice(2), ["--local"]);
    assert.ok(!args.includes("--approve"));
    assert.ok(!args.includes("--no-approve"));
  }
});

for (const includeServer of [false, true]) test(`uninstall removes registered components with project-local scope (server: ${includeServer})`, () => {
  const packages = [...componentPackages, "pi-better-harness"].filter(name => includeServer || name !== "pi-better-server");
  if (!includeServer) packages.splice(-1, 0, "pi-better-model-router");
  const path = join(agentDir, "local-settings.json");
  writeFileSync(path, JSON.stringify({ packages: packages.map(name => ({ source: `npm:${name}@1.0.0` })) }));
  const calls = [];
  const status = run(["uninstall", "--local"], {
    settings: { path },
    spawn: (_command, args) => {
      calls.push(args);
      return { status: 0 };
    },
  });

  assert.equal(status, 0);
  assert.deepEqual(calls, packages.map((name) => ["remove", `npm:${name}`, "--local"]));
});

test("stops at the first failed Pi command and returns its status", () => {
  const calls = [];
  const status = run(["install"], {
    preflight: noHarness,
    configure: () => assert.fail("configure should not run"),
    spawn: (_command, args) => {
      calls.push(args);
      return { status: calls.length === 2 ? 7 : 0 };
    },
  });

  assert.equal(status, 7);
  assert.equal(calls.length, 2);
});

test("reports process launch errors", () => {
  const stderr = output();
  const status = run(["install"], {
    preflight: noHarness,
    spawn: () => ({ error: new Error("pi not found"), status: null }),
    stderr: stderr.stream,
  });

  assert.equal(status, 1);
  assert.match(stderr.read(), /pi not found/);
});

test("rejects unknown arguments without running Pi", () => {
  const stderr = output();
  const status = run(["update"], {
    spawn: () => assert.fail("spawn should not run"),
    stderr: stderr.stream,
  });

  assert.equal(status, 2);
  assert.match(stderr.read(), /Usage:/);
});

test("a preflight failure aborts before Pi installs anything", () => {
  const stderr = output();
  const status = run(["install"], {
    preflight: () => {
      throw new Error("unexpected settings shape");
    },
    spawn: () => assert.fail("spawn should not run"),
    stderr: stderr.stream,
  });

  assert.equal(status, 1);
  assert.match(stderr.read(), /Refusing to install: unexpected settings shape/);
});

test("a failed filter write removes the Harness registration this run added", () => {
  const calls = [];
  const stderr = output();
  const status = run(["install", "--local"], {
    preflight: noHarness,
    configure: () => {
      throw new Error("settings are read-only");
    },
    spawn: (_command, args) => {
      calls.push(args);
      return { status: 0 };
    },
    stderr: stderr.stream,
  });

  assert.equal(status, 1);
  assert.deepEqual(calls.at(-1), ["remove", "npm:pi-better-harness", "--local"]);
  assert.equal(calls.filter((args) => args[0] === "remove").length, 1);
  assert.match(stderr.read(), /Failed to configure Harness resources: settings are read-only/);
  assert.match(stderr.read(), /Removed the unfiltered Harness registration/);
});

test("a failed filter write keeps a Harness registration that predates this run", () => {
  const calls = [];
  const stderr = output();
  const status = run(["install"], {
    preflight: () => ({ harnessRegistered: true }),
    configure: () => {
      throw new Error("lock unavailable");
    },
    spawn: (_command, args) => {
      calls.push(args);
      return { status: 0 };
    },
    stderr: stderr.stream,
  });

  assert.equal(status, 1);
  assert.ok(calls.every((args) => args[0] === "install"));
  assert.match(stderr.read(), /Kept the existing Harness registration unchanged/);
});

test("a failed recovery tells the user how to remove the Harness registration", () => {
  const stderr = output();
  const status = run(["install"], {
    preflight: noHarness,
    configure: () => {
      throw new Error("write failed");
    },
    spawn: (_command, args) => (args[0] === "remove" ? { status: 4 } : { status: 0 }),
    stderr: stderr.stream,
  });

  assert.equal(status, 1);
  assert.match(stderr.read(), /Could not remove the unfiltered Harness registration \(exit 4\)/);
  assert.match(stderr.read(), /Run `pi remove npm:pi-better-harness` before starting Pi/);
});

test("only explicit opt-in creates a block, and global uninstall removes it", () => {
  const options = { spawn: () => ({ status: 0 }), configure: () => {}, preflight: noHarness, stdout: output().stream };
  const target = join(agentDir, "APPEND_SYSTEM.md");
  writeFileSync(target, "User instructions");
  assert.equal(run(["install"], options), 0);
  assert.equal(readFileSync(target, "utf8"), "User instructions");
  assert.equal(run(["instructions", "enable"], options), 0);
  assert.match(readFileSync(target, "utf8"), /# Harness defaults/);
  assert.equal(run(["uninstall", "--local"], options), 0);
  assert.match(readFileSync(target, "utf8"), /# Harness defaults/);
  assert.equal(run(["uninstall"], options), 0);
  assert.equal(readFileSync(target, "utf8"), "User instructions");
});

test("instructions enable expands a literal home-relative Pi agent directory", t => {
  const cwd = mkdtempSync(join(tmpdir(), "instructions-cwd-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const cli = fileURLToPath(new URL("../bin/pi-better-harness.mjs", import.meta.url));
  const result = spawnSync(process.execPath, [cli, "instructions", "enable"], {
    cwd, env: { ...process.env, HOME: cwd, USERPROFILE: cwd, PI_CODING_AGENT_DIR: "~/custom-agent" }, encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(readFileSync(join(cwd, "custom-agent", "APPEND_SYSTEM.md"), "utf8"), /pi-better-harness/i);
  assert.equal(existsSync(join(cwd, "~")), false);
});
