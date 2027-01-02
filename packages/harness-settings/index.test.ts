import assert from "node:assert/strict";
import { test } from "node:test";
import { closeSync, lstatSync, mkdtempSync, openSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { SettingsManager } from "@earendil-works/pi-coding-agent";
import { harnessSettingsPath, readHarnessSetting, updateHarnessSetting } from "./index.ts";

function fixture(t: { after(fn: () => void): void }) {
  const root = mkdtempSync(join(tmpdir(), "harness-settings-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const seams = { agentDir: () => root };
  return { root, seams, path: harnessSettingsPath(seams) };
}

test("settings updates preserve Pi fields, sibling defaults and atomic readers", async t => {
  const f = fixture(t);
  writeFileSync(f.path, JSON.stringify({ theme: "dark", packages: ["npm:example"], piBetterHarness: { goal: { autoContinue: false } } }));
  const reader = openSync(f.path, "r");
  try {
    updateHarnessSetting("toolOutput", () => ({ version: 1, enabled: true }), f.seams);
    assert.equal(JSON.parse(readFileSync(reader, "utf8")).piBetterHarness.toolOutput, undefined);
  } finally { closeSync(reader); }
  const pi = SettingsManager.create(f.root, f.root);
  pi.setTheme("light");
  await pi.flush();
  assert.deepEqual(JSON.parse(readFileSync(f.path, "utf8")), {
    theme: "light", packages: ["npm:example"],
    piBetterHarness: { goal: { autoContinue: false }, toolOutput: { version: 1, enabled: true } },
  });
});

test("validated legacy settings migrate once and existing global choices take precedence", t => {
  const f = fixture(t);
  const path = join(f.root, "legacy.json");
  writeFileSync(path, '{"enabled":true}');
  const legacy = { path, parse(value: unknown) {
    assert.equal(typeof (value as { enabled?: unknown }).enabled, "boolean");
    return value;
  } };
  assert.deepEqual(readHarnessSetting("toolOutput", f.seams, legacy), { enabled: true });
  updateHarnessSetting("toolOutput", () => ({ enabled: false }), f.seams);
  writeFileSync(path, "{broken");
  assert.deepEqual(readHarnessSetting("toolOutput", f.seams, legacy), { enabled: false });
  assert.equal(readFileSync(path, "utf8"), "{broken", "legacy artifacts are not deleted or rewritten");
});

test("saves and migration preserve dotfiles symlinks and update their target", async t => {
  const f = fixture(t);
  const target = join(f.root, "managed-settings.json");
  const legacy = join(f.root, "legacy.json");
  writeFileSync(target, '{"theme":"dark"}');
  symlinkSync(target, f.path);
  writeFileSync(legacy, '{"version":1,"enabled":true}');
  readHarnessSetting("toolOutput", f.seams, { path: legacy, parse: value => value });
  updateHarnessSetting("toolOutput", () => ({ version: 1, enabled: false }), f.seams);
  const pi = SettingsManager.create(f.root, f.root);
  pi.setTheme("light");
  await pi.flush();
  assert.equal(lstatSync(f.path).isSymbolicLink(), true);
  assert.deepEqual(JSON.parse(readFileSync(target, "utf8")), {
    theme: "light", piBetterHarness: { toolOutput: { version: 1, enabled: false } },
  });
  rmSync(target);
  assert.throws(() => updateHarnessSetting("toolOutput", () => true, f.seams), { code: "ENOENT" });
  assert.equal(lstatSync(f.path).isSymbolicLink(), true, "a dangling dotfiles link is not replaced either");
});

test("malformed global settings cannot be discarded by a preference save", t => {
  const f = fixture(t);
  for (const raw of ["{broken", "null", "[]", '{"theme":"dark","piBetterHarness":null}']) {
    writeFileSync(f.path, raw);
    assert.throws(() => updateHarnessSetting("toolOutput", () => true, f.seams));
    assert.equal(readFileSync(f.path, "utf8"), raw);
  }
});

test("independent Pi and Harness processes update settings without losing sibling values", async t => {
  const f = fixture(t);
  writeFileSync(f.path, '{"theme":"dark"}');
  const module = new URL("./index.ts", import.meta.url).href;
  const keys = ["goal", "callbacks", "sandbox", "subagents"];
  const rounds = 10;
  const deadline = AbortSignal.timeout(30_000);
  const children = [...keys, "pi"].map(key => {
    const initialize = key === "pi"
      ? `import {SettingsManager} from '@earendil-works/pi-coding-agent';
        const pi = SettingsManager.create(root, root);
        assert.deepEqual(pi.drainErrors(), []);`
      : `import {updateHarnessSetting} from ${JSON.stringify(module)};`;
    const write = key === "pi"
      ? `pi.setTheme(round % 2 ? 'light' : 'dark');
        await pi.flush();
        assert.deepEqual(pi.drainErrors(), []);`
      : `updateHarnessSetting(${JSON.stringify(key)}, () => ({ saved: true, round }), { agentDir: () => root });`;
    const code = `import assert from 'node:assert/strict';
      import {once} from 'node:events';
      const root = ${JSON.stringify(f.root)};
      ${initialize}
      process.send('ready');
      for (let round = 1; round <= ${rounds}; round++) {
        const [command] = await once(process, 'message');
        assert.equal(command, round);
        ${write}
        process.send(round);
      }
      process.disconnect();`;
    const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e",
      code], { stdio: ["ignore", "ignore", "pipe", "ipc"] });
    let stderr = "";
    child.stderr!.on("data", data => { stderr += data; });
    const closed = new Promise<void>(resolve => child.once("close", () => resolve()));
    const exited = new Promise<void>((resolve, reject) => {
      child.on("error", error => reject(new Error(`${key}: ${error.message}`, { cause: error })));
      child.once("close", (code, signal) => code === 0 ? resolve() : reject(new Error(`${key}: ${stderr || `exit ${signal ?? code}`}`)));
      deadline.addEventListener("abort", () => reject(new Error(`${key}: timed out waiting for the writer`)), { once: true });
    });
    async function expectMessage(expected: "ready" | number) {
      const [message] = await Promise.race([
        once(child, "message"),
        exited.then(() => { throw new Error(`${key} exited before acknowledging ${expected}`); }),
      ]);
      assert.equal(message, expected, `${key} acknowledgement`);
    }
    return { child, ready: expectMessage("ready"), expectMessage, exited, closed };
  });
  try {
    // Pi retains an initial read error and silently skips later saves. Exercise
    // concurrent writes only after every independent manager has loaded safely.
    await Promise.all(children.map(value => value.ready));
    // Keep each writer to one lock acquisition per round so Pi's retry budget
    // only has to cover writers from the current round.
    for (let round = 1; round <= rounds; round++) {
      const written = Promise.all(children.map(writer => writer.expectMessage(round)));
      for (const { child } of children) if (child.connected) child.send(round);
      await written;
      assert.deepEqual(JSON.parse(readFileSync(f.path, "utf8")), {
        theme: round % 2 ? "light" : "dark",
        piBetterHarness: Object.fromEntries(keys.map(key => [key, { saved: true, round }])),
      }, `settings after round ${round}`);
    }
    await Promise.all(children.map(value => value.exited));
  } finally {
    for (const { child } of children) {
      if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }
    await Promise.all(children.map(value => value.closed));
  }
});

test("a Harness writer waits for a briefly delayed settings lock holder and preserves its update", async t => {
  const f = fixture(t);
  writeFileSync(f.path, '{"theme":"dark"}');
  const child = spawn(process.execPath, ["--input-type=module", "-e", `
    import lockfile from 'proper-lockfile';
    import {readFileSync, writeFileSync} from 'node:fs';
    const path = ${JSON.stringify(f.path)};
    const release = lockfile.lockSync(path, {realpath:false});
    process.send('locked');
    setTimeout(() => {
      const settings = JSON.parse(readFileSync(path, 'utf8'));
      settings.theme = 'light';
      writeFileSync(path, JSON.stringify(settings));
      release();
      process.disconnect();
    }, 350);
  `], { stdio: ["ignore", "ignore", "pipe", "ipc"] });
  let stderr = "";
  child.stderr!.on("data", data => { stderr += data; });
  const exited = once(child, "close");
  try {
    await Promise.race([
      once(child, "message"),
      exited.then(() => { throw new Error(stderr || "lock holder exited before ready"); }),
    ]);
    updateHarnessSetting("goal", () => ({ saved: true }), f.seams);
    assert.deepEqual(JSON.parse(readFileSync(f.path, "utf8")), {
      theme: "light", piBetterHarness: { goal: { saved: true } },
    });
  } finally {
    const [code] = await exited;
    assert.equal(code, 0, stderr);
  }
});