import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { appendFileSync, closeSync, cpSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import { basename, dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";

const run = promisify(execFile);
const root = resolve(import.meta.dirname, "..");
const consumers = ["pi-better-subagents", "pi-better-background-tasks"];
const digest = bytes => createHash("sha256").update(bytes).digest("hex");
const inventory = dirs => dirs.map(dir => Object.fromEntries(
  readdirSync(dir, { recursive: true }).sort().filter(f => statSync(join(dir, f)).isFile())
    .map(f => [f, digest(readFileSync(join(dir, f)))])
));

test("a failed durability barrier never acknowledges an unsafe publication", async t => {
  const parent = join(root, ".work");
  mkdirSync(parent, { recursive: true });
  const cwd = mkdtempSync(join(parent, "failed-flush-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true, maxRetries: 5 }));
  for (const file of ["runtime-publication.mjs", "runtime-sync-lock.mjs"]) {
    cpSync(join(root, "scripts", file), join(cwd, "scripts", file));
  }
  const target = join(cwd, "packages/pi-better-harness/extensions/runtime-generation/installed-build.ts");
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, "old");
  const marker = join(cwd, ".work/runtime-build.lock");
  const inject = `
    import fs from 'node:fs';
    import {syncBuiltinESMExports} from 'node:module';
    const [target, phase] = process.argv.slice(1);
    const flush = fs.fsyncSync;
    fs.fsyncSync = fd => {
      const installed = fs.readFileSync(target, 'utf8') === 'new';
      if (installed === (phase === 'after')) throw Object.assign(Error('injected flush failure'), { code: 'EIO' });
      flush(fd);
    };
    syncBuiltinESMExports();
    const {lockRuntimeBuild} = await import('./scripts/runtime-sync-lock.mjs');
    const {publishRuntime} = await import('./scripts/runtime-publication.mjs');
    const release = await lockRuntimeBuild(process.cwd());
    try { await publishRuntime(dir => fs.writeFileSync(dir + '/installed-build.ts', 'new')); }
    finally { release(); }
  `;
  for (const phase of ["before", "after"]) {
    await assert.rejects(run(process.execPath, ["--input-type=module", "-e", inject, target, phase], { cwd }), /injected flush failure/);
    assert.equal(readFileSync(target, "utf8"), phase === "before" ? "old" : "new");
    assert.equal(existsSync(marker), phase === "after");
  }
  await run(process.execPath, ["--input-type=module", "-e", `
    const {recoverRuntimeBuild} = await import('./scripts/runtime-sync-lock.mjs');
    await recoverRuntimeBuild(process.cwd());
  `], { cwd });
  assert.equal(readFileSync(target, "utf8"), "new");
  assert.equal(existsSync(marker), false);
  assert.equal(existsSync(join(cwd, ".work/runtime-sync-pending")), false);
});

test("concurrent runtime syncs keep both installed clients readable and recover from a failed build", async t => {
  // Use the real generators without mutating the checkout used by other test files.
  const parent = join(root, ".work");
  mkdirSync(parent, { recursive: true });
  const cwd = mkdtempSync(join(parent, "runtime-sync-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true, maxRetries: 5 }));
  for (const path of ["scripts", "package.json", ...[...consumers, "pi-better-server", "pi-better-sandbox", "operation-coordinator"].map(name => `packages/${name}`)]) {
    cpSync(join(root, path), join(cwd, path), {
      recursive: true,
      filter: file => !["node_modules", ".work", "runtime-client", "runtime-artifacts", "docs", "tests", "test"].includes(basename(file)),
    });
  }
  const server = join(cwd, "packages/pi-better-server");
  mkdirSync(join(cwd, "node_modules"));
  symlinkSync(server, join(cwd, "node_modules/pi-better-server"), "junction");
  const options = { cwd, env: { ...process.env, PI_RUNTIME_SERVER_PACKAGE_DIR: server }, timeout: 120_000 };
  const generate = (script, ...args) => run(process.execPath, [`scripts/${script}.mjs`, ...args], options);
  const sync = (...args) => generate("sync-runtime-client", ...args);
  await sync();
  const clients = consumers.map(name => join(cwd, "packages", name, "runtime-client"));
  const files = clients.flatMap(dir => ["src/runtime/client.mjs", "artifacts/darwin-arm64.json"].map(name => join(dir, name)));
  const snapshot = () => files.map(file => readFileSync(file, "utf8"));
  const expected = snapshot();
  assert.deepEqual(expected.slice(0, 2), expected.slice(2));
  const stale = join(clients[1], "obsolete.mjs");
  writeFileSync(stale, "obsolete");
  for (const file of files) utimesSync(file, 1, 1);
  const timestamps = files.map(file => statSync(file).mtimeMs);

  let readFailure;
  const reader = setInterval(() => {
    try { assert.deepEqual(snapshot(), expected); }
    catch (error) { readFailure ??= error; }
  }, 10);
  try {
    // Server pretest also writes the domain that the client builds archive.
    const results = await Promise.allSettled([sync(), sync(), generate("sync-runtime-domain")]);
    assert.ifError(readFailure);
    for (const result of results) if (result.status === "rejected") throw result.reason;
  } finally {
    clearInterval(reader);
  }
  assert.deepEqual(snapshot(), expected);
  assert.deepEqual(files.map(file => statSync(file).mtimeMs), timestamps, "unchanged files stay in place");
  assert.equal(existsSync(stale), false);

  const worker = join(server, "src/runtime/startup-worker.mjs");
  const original = readFileSync(worker);
  rmSync(worker);
  await assert.rejects(sync(consumers[0]), /startup-worker\.mjs/);
  assert.deepEqual(snapshot(), expected, "failed transpilation or copying must leave the live client intact");
  writeFileSync(worker, original);
  await t.test("a reader can keep its old handle across file replacement", async () => {
    writeFileSync(files[0], "prior revision");
    const reader = openSync(files[0], "r");
    try {
      await sync(consumers[0]);
      assert.equal(readFileSync(reader, "utf8"), "prior revision");
      assert.deepEqual(snapshot(), expected, "new opens see the repaired client");
    } finally { closeSync(reader); }
  });

  // Intercept the OS error at the real CLI boundary, including on non-Windows CI.
  const hook = join(cwd, "rename-fault.mjs");
  const trace = join(cwd, "attempts");
  writeFileSync(hook, `import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import { dirname, resolve } from 'node:path';
const rename = fs.renameSync;
const reader = process.env.START_READER === 'yes' && await import('./packages/pi-better-subagents/runtime-client/src/runtime/client.mjs');
function killAt(target) {
  if (!fs.existsSync('.work/runtime-build.lock')) throw new Error('publication outside lock');
  fs.writeFileSync('crash-rename-target', target);
  process.kill(process.pid, 'SIGKILL');
  process.exit(97);
}
let attempts = 0;
fs.renameSync = (from, to) => {
  if (to === process.env.LOCKED_TARGET) {
    if (!fs.existsSync('.work/runtime-build.lock')) throw new Error('publication outside lock');
    fs.appendFileSync('attempts', from + '\\n');
    if (reader && !attempts) {
      const dir = resolve('packages/pi-better-subagents/runtime-client/artifacts');
      const {build} = JSON.parse(fs.readFileSync(dir + '/darwin-arm64.json', 'utf8'));
      reader.readClientArtifact(dir, build.platform, build.nodeVersion)
        .then(pin => fs.writeFileSync('reader-result', pin.sha256));
    }
    if (++attempts <= Number(process.env.DENIALS)) {
      throw Object.assign(new Error('fixture rename denial'), {code: process.env.FAULT});
    }
  }
  if (typeof to === 'string' && process.env.KILL_BEFORE_RENAME_IN && dirname(to) === process.env.KILL_BEFORE_RENAME_IN) {
    killAt(to);
  }
  const result = rename(from, to);
  if (to === process.env.KILL_AFTER_RENAME) killAt(to);
  return result;
};
syncBuiltinESMExports();`);
  const withFault = (target, code, count, consumer = consumers[0], read = false) => {
    writeFileSync(trace, "");
    return run(process.execPath, ["--import", pathToFileURL(hook).href, "scripts/sync-runtime-client.mjs", ...(consumer ? [consumer] : [])], {
      ...options, env: { ...options.env, LOCKED_TARGET: target, FAULT: code, DENIALS: String(count), START_READER: read ? "yes" : "no" },
    });
  };
  const attempts = () => readFileSync(trace, "utf8").trim().split("\n");
  await t.test("a transient directory lock retries the same complete candidate", async () => {
    rmSync(clients[1], { recursive: true, maxRetries: 5 });
    await withFault(clients[1], "EPERM", 2, consumers[1]);
    assert.ok(attempts().length >= 3);
    assert.equal(new Set(attempts()).size, 1);
    assert.deepEqual(snapshot(), expected);
  });
  await t.test("file retries stop on persistent or unrelated errors and keep the last good file", async () => {
    writeFileSync(files[0], "prior revision");
    for (const code of ["EBUSY", "EIO"]) {
      await assert.rejects(withFault(files[0], code, Infinity), /fixture rename denial/);
      const count = attempts().length;
      if (code === "EIO") assert.equal(count, 1);
      else assert.ok(count > 1 && count <= 8, `attempts: ${count}`);
      assert.equal(readFileSync(files[0], "utf8"), "prior revision");
      assert.equal(existsSync(join(cwd, ".work/runtime-build.lock")), false);
      assert.deepEqual(readdirSync(join(cwd, "packages", consumers[0])).filter(name => name.startsWith("runtime-client-")), []);
    }
    await withFault(files[0], "EBUSY", 1);
    assert.equal(readFileSync(files[0], "utf8"), expected[0]);
  });
  await t.test("case aliases survive cleanup and genuinely separate obsolete directories are removed", async () => {
    const canonical = join(clients[0], "artifacts"), alias = join(clients[0], "Artifacts");
    renameSync(canonical, canonical + "-tmp");
    renameSync(canonical + "-tmp", alias);
    const insensitive = existsSync(canonical);
    if (!insensitive) cpSync(alias, canonical, { recursive: true });
    writeFileSync(join(alias, "obsolete.json"), "stale");
    await sync(consumers[0]);
    assert.equal(existsSync(join(alias, "obsolete.json")), false);
    assert.equal(existsSync(alias), insensitive);
    assert.ok(readdirSync(clients[0]).includes("artifacts"));
    assert.deepEqual(snapshot(), expected);
    t.diagnostic(`case-insensitive filesystem: ${insensitive}`);
  });

  await t.test("a late module failure restores both clients and the shared Server archives", async () => {
    const archive = join(server, "runtime-artifacts");
    const snapshotTrees = () => inventory([archive, ...clients]);
    const verify = () => {
      for (const file of readdirSync(archive).filter(f => f.endsWith(".build.gz"))) {
        const bytes = Buffer.concat([readFileSync(join(archive, file)), readFileSync(join(archive, "source.gz"))]);
        for (const client of clients) {
          const manifest = join(client, "artifacts", file.replace(/\.build\.gz$/, ".json"));
          assert.equal(JSON.parse(readFileSync(manifest, "utf8")).sha256, digest(bytes), manifest);
        }
      }
    };
    verify();
    const before = snapshotTrees();
    for (const file of [worker, join(server, "src/runtime/work-client.mjs")]) appendFileSync(file, "\n// next generation\n");
    writeFileSync(join(clients[0], "obsolete.mjs"), "last generation");
    const previous = snapshotTrees();
    await assert.rejects(withFault(join(clients[1], "src/runtime/work-client.mjs"), "EIO", Infinity, null), /fixture rename denial/);
    assert.deepEqual(snapshotTrees(), previous, "all old bytes, including obsolete entries, must survive failure");
    verify();
    // Fail after the clients and part of the archive have been published.
    await assert.rejects(withFault(join(archive, "source.gz"), "EIO", Infinity, null), /fixture rename denial/);
    assert.deepEqual(snapshotTrees(), previous);
    verify();
    // Hold the mixed state open briefly while a real generated reader starts.
    await withFault(join(archive, "source.gz"), "EBUSY", 2, null, true);
    verify();
    const currentPin = JSON.parse(readFileSync(join(clients[0], "artifacts/darwin-arm64.json"), "utf8"));
    assert.equal(readFileSync(join(cwd, "reader-result"), "utf8"), currentPin.sha256);
    const after = snapshotTrees();
    assert.notDeepEqual(after[0], before[0]);
    assert.deepEqual(after[1], after[2]);
    assert.equal(existsSync(join(clients[0], "obsolete.mjs")), false);
  });
  await t.test("a Background Tasks prepack rebuilding missing local archives updates both clients", async () => {
    const archive = join(server, "runtime-artifacts");
    rmSync(join(archive, "source.gz"));
    appendFileSync(worker, "\n// local prepack\n");
    const env = { ...process.env };
    delete env.PI_RUNTIME_SERVER_PACKAGE_DIR;
    await run(process.execPath, ["scripts/sync-runtime-client.mjs", consumers[1]], { ...options, env });
    const bytes = Buffer.concat([readFileSync(join(archive, "darwin-arm64.build.gz")), readFileSync(join(archive, "source.gz"))]);
    const sha = createHash("sha256").update(bytes).digest("hex");
    for (const client of clients) assert.equal(JSON.parse(readFileSync(join(client, "artifacts/darwin-arm64.json"), "utf8")).sha256, sha);
  });

  for (const { reader, loss } of [
    { reader: true },
    { reader: false },
    { reader: true, loss: "truncated marker and candidate source" },
    { reader: false, loss: "missing marker" },
  ]) {
    const entryPoint = reader ? "a fresh artifact reader" : "a single-package sync";
    const scenario = loss ? `repairs runtime publication after power loss (${loss})` : "rolls forward an interrupted runtime publication";
    await t.test(`${entryPoint} ${scenario}`, async t => {
      // Give each recovery path the same complete baseline, even when the other test fails.
      const crashCwd = mkdtempSync(join(parent, "runtime-crash-"));
      t.after(() => rmSync(crashCwd, { recursive: true, force: true, maxRetries: 5 }));
      cpSync(cwd, crashCwd, { recursive: true, filter: file => ![".work", "node_modules"].includes(basename(file)) });
      const crashServer = join(crashCwd, "packages/pi-better-server");
      mkdirSync(join(crashCwd, "node_modules"));
      symlinkSync(crashServer, join(crashCwd, "node_modules/pi-better-server"), "junction");
      const crashClients = consumers.map(name => join(crashCwd, "packages", name, "runtime-client"));
      const archive = join(crashServer, "runtime-artifacts");
      const source = join(archive, "source.gz");
      const originalSource = readFileSync(source);
      const work = join(crashCwd, ".work");
      const stages = () => readdirSync(work).filter(name => name.startsWith("runtime-sync-"));
      const pending = join(work, "runtime-sync-pending");
      const lock = join(work, "runtime-build.lock");
      const pins = client => {
        const artifacts = join(client, "artifacts");
        return Object.fromEntries(readdirSync(artifacts).filter(name => name.endsWith(".json")).map(name => [
          name, JSON.parse(readFileSync(join(artifacts, name), "utf8")).sha256,
        ]));
      };
      const archivePins = bytes => Object.fromEntries(readdirSync(archive).filter(name => name.endsWith(".build.gz")).map(name => [
        name.replace(/\.build\.gz$/, ".json"), digest(Buffer.concat([readFileSync(join(archive, name)), bytes])),
      ]));
      const previousPins = pins(crashClients[0]);
      // The new client requires an export that the previous module lacks.
      // Linking that graph before recovery would fail even before the first read.
      appendFileSync(join(crashServer, "src/runtime/client.ts"), '\nimport { revisionB } from "./work-client.mjs"; void revisionB;\n');
      appendFileSync(join(crashServer, "src/runtime/work-client.mjs"), "\nexport const revisionB = true;\n");
      appendFileSync(join(crashServer, "src/runtime/startup-worker.mjs"), "\n// generation B\n");
      const env = { ...process.env };
      delete env.PI_RUNTIME_SERVER_PACKAGE_DIR;
      const recoveryOptions = { cwd: crashCwd, env, timeout: 30_000 };
      async function killDuringRename(args, { after, beforeIn }) {
        const trace = join(crashCwd, "crash-rename-target");
        rmSync(trace, { force: true });
        await assert.rejects(run(process.execPath, ["--import", pathToFileURL(hook).href, ...args], {
          ...recoveryOptions, timeout: 120_000,
          env: { ...env, KILL_AFTER_RENAME: after ?? "", KILL_BEFORE_RENAME_IN: beforeIn ?? "", START_READER: "no" },
        }), error => {
          // Windows reports TerminateProcess as an exit code.
          if (process.platform === "win32") assert.equal(error.code, 1, error.message);
          else assert.equal(error.signal, "SIGKILL", error.message);
          return true;
        });
        const target = readFileSync(trace, "utf8");
        if (beforeIn) assert.equal(dirname(target), beforeIn);
        else assert.equal(target, after);
        assert.equal(existsSync(lock), true);
        assert.ok(stages().length > 0, "the interrupted writer left a stage to recover");
      }
      const script = "scripts/sync-runtime-client.mjs";
      if (loss) await killDuringRename([script], { beforeIn: archive });
      else {
        const after = reader ? join(crashClients[0], "src/runtime/startup-worker.mjs")
          : join(crashClients[1], "src/runtime/work-client.mjs");
        await killDuringRename([script], { after });
        assert.ok(readFileSync(source).equals(originalSource), "Server still has the previous generation");
      }
      const nextPins = pins(crashClients[0]);
      assert.deepEqual(Object.keys(nextPins).sort(), Object.keys(previousPins).sort());
      for (const [name, sha] of Object.entries(previousPins)) assert.notEqual(nextPins[name], sha, name);

      let publishedClients;
      if (loss) {
        publishedClients = inventory(crashClients);
        assert.deepEqual(publishedClients[0], publishedClients[1], "both clients were published before the crash");
        const startupWorker = join("src", "runtime", "startup-worker.mjs");
        assert.deepEqual(readFileSync(join(crashClients[0], startupWorker)), readFileSync(join(crashServer, startupWorker)),
          "both clients have the generation B worker");
        assert.deepEqual(archivePins(readFileSync(source)), previousPins, "all Server archives still have generation A");

        const candidateSource = join(pending, "candidate", "runtime-artifacts", "source.gz");
        assert.ok(statSync(candidateSource).size > 0, "the candidate source was nonempty before write loss");
        if (loss === "missing marker") rmSync(lock);
        else {
          truncateSync(lock, 0);
          truncateSync(candidateSource, 0);
        }
      }

      if (reader) {
        const readArgs = client => ["--input-type=module", "--eval", `
          const [url, artifacts] = process.argv.slice(1);
          const { readClientArtifact } = await import(url);
          const { build } = JSON.parse((await import("node:fs")).readFileSync(artifacts + "/darwin-arm64.json"));
          const artifact = await readClientArtifact(artifacts, build.platform, build.nodeVersion);
          process.stdout.write(artifact.sha256);
        `, pathToFileURL(join(client, "src/runtime/client.mjs")).href, join(client, "artifacts")];
        if (!loss) {
          assert.deepEqual(pins(crashClients[1]), previousPins);
          // Interrupt recovery itself, after the reader's own variant is usable
          // but before the Windows headers have been replaced.
          await killDuringRename(readArgs(crashClients[0]), { after: source });
          const livePin = platform => digest(Buffer.concat([readFileSync(join(archive, platform + ".build.gz")), readFileSync(source)]));
          assert.equal(livePin("darwin-arm64"), nextPins["darwin-arm64.json"]);
          assert.notEqual(livePin("win32-x64"), nextPins["win32-x64.json"]);
        }
        const readers = loss ? [crashClients[0]] : crashClients;
        await Promise.all(readers.map(async client => {
          const { stdout } = await run(process.execPath, readArgs(client), recoveryOptions);
          assert.equal(stdout, nextPins["darwin-arm64.json"]);
        }));
      } else {
        if (!loss) assert.deepEqual(pins(crashClients[1]), nextPins);
        await run(process.execPath, [script, consumers[1]], recoveryOptions);
      }

      const recoveredClients = inventory(crashClients);
      if (loss) assert.deepEqual(recoveredClients, publishedClients, "both clients retain generation B");
      else {
        assert.deepEqual(recoveredClients[0], recoveredClients[1]);
        assert.deepEqual(pins(crashClients[0]), nextPins);
        for (const shared of ["pi-better-subagents", "pi-better-background-tasks/src"]) {
          assert.match(readFileSync(join(crashCwd, "packages", shared, "shared-work-client.mjs"), "utf8"), /revisionB/);
        }
      }
      const recoveredSource = readFileSync(source);
      assert.ok(!recoveredSource.equals(originalSource), "Server source.gz rolls forward");
      assert.deepEqual(archivePins(recoveredSource), nextPins, "every published manifest matches the recovered Server archive");
      if (loss) assert.equal(existsSync(pending), false, "recovery clears the pending publication");
      else assert.deepEqual(stages(), []);
      assert.equal(existsSync(lock), false);
    });
  }
});
