import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { closeSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { openEmbeddedPreflight, type RequiredCheck, type UpgradeObservation } from "../extensions/runtime-generation/embedded-preflight.ts";
import { retainInstalledGeneration } from "../extensions/runtime-generation/generation.ts";

const supported = process.platform === "darwin" || process.platform === "linux";
const ids = ["policy", "abi", "sdk", "capabilities", "ownership", "durable"] as const;
const pass = (): RequiredCheck[] => ids.map(id => ({ id, status: "pass" }));

function fixture(agent: string) {
  const npm = join(agent, "npm"), modules = join(npm, "node_modules");
  const harness = join(modules, "pi-better-harness"), server = join(modules, "pi-better-server");
  mkdirSync(join(server, "src/runtime"), { recursive: true, mode: 0o700 });
  mkdirSync(harness, { mode: 0o700 });
  const json = (path: string, value: unknown) => writeFileSync(path, JSON.stringify(value));
  let packages: object;
  return { harness, unpack(version: string, advisory = false) {
    const dependencies = { "pi-better-server": version };
    json(join(harness, "package.json"), { version, dependencies });
    json(join(server, "package.json"), { version, engines: { node: ">=22.19.0" }, peerDependencies: { "@earendil-works/pi-coding-agent": ">=1.0.0" } });
    json(join(server, "src/runtime/embedded-preflight.json"), { transport: 1, protocol: 2, schemas: [4], record: 1,
      capabilities: advisory ? [] : ["runtime-supervisor-review-recipient-v1"], policy: 1 });
    packages = { "node_modules/pi-better-harness": { version, dependencies }, "node_modules/pi-better-server": { version } };
  }, commit() {
    json(join(npm, "package-lock.json"), { lockfileVersion: 3, packages: { "": {}, ...packages } });
    json(join(modules, ".package-lock.json"), { lockfileVersion: 3, packages });
  } };
}

if (process.argv[2] === "foreground") {
  const [agent, buildId] = process.argv.slice(3) as [string, string];
  let answer: ((value: boolean) => void) | undefined;
  let checks = 0;
  const observer = await openEmbeddedPreflight({ agentDir: agent, servingBuild: () => buildId, checkLocal() { checks++; return pass(); },
    ask: () => new Promise(resolve => { answer = resolve; process.send!("prompt"); }),
    changed: state => process.send!({ state, checks }) });
  process.on("message", (message: string) => {
    if (message === "approve") answer?.(true);
    if (message === "decline") answer?.(false);
    if (message === "stop") { observer.close(); process.disconnect(); }
  });
  await observer.resume();
} else {
  test("two live foregrounds receive one committed candidate, share a prompt, and decline together", { skip: !supported, timeout: 12000 }, async t => {
    const agent = realpathSync(mkdtempSync(join(tmpdir(), "embedded-preflight-ipc-")));
    const install = fixture(agent);
    install.unpack("1.0.0"); install.commit();
    const serving = retainInstalledGeneration(agent, install.harness);
    t.after(() => { closeSync(serving.leaseFd); rmSync(agent, { recursive: true, force: true }); });
    const panes = Array.from({ length: 2 }, () => {
      const child = fork(fileURLToPath(import.meta.url), ["foreground", agent, serving.buildId], { execArgv: ["--import", "tsx"] });
      t.after(() => { if (child.connected) child.send("stop"); });
      type Message = "prompt" | { state: UpgradeObservation; checks: number };
      const messages: Message[] = [];
      let changed: () => void;
      child.on("message", (message: Message) => { messages.push(message); changed?.(); });
      async function until<T extends Message>(predicate: (message: Message) => message is T): Promise<T> {
        for (;;) {
          const match = messages.find(predicate);
          if (match) return match;
          await new Promise<void>(resolve => { changed = resolve; });
        }
      }
      return { child, messages, until, state: (state: UpgradeObservation["status"]) => until((m): m is Exclude<Message, string> => m !== "prompt" && m.state.status === state) };
    });
    await Promise.all(panes.map(pane => pane.state("current")));
    install.unpack("2.0.0", true); install.commit();
    const published = await Promise.all(panes.map(pane => pane.state("awaiting-answer")));
    assert.equal(published[0]!.state.installedBuild, published[1]!.state.installedBuild);
    assert.notEqual(published[0]!.state.installedBuild, serving.buildId);
    assert.deepEqual(published.map(item => item.checks), [1, 1]);
    const claimant = await Promise.race(panes.map(async pane => { await pane.until((m): m is "prompt" => m === "prompt"); return pane; }));
    claimant.child.send("decline");
    const declined = await Promise.all(panes.map(pane => pane.state("declined")));
    assert.equal(panes.flatMap(pane => pane.messages).filter(m => m === "prompt").length, 1);
    assert.deepEqual(declined.map(item => item.checks), [1, 1]);
    assert.ok(declined.every(item => item.state.servingBuild === serving.buildId));
    t.diagnostic(JSON.stringify({ foregrounds: 2, committedCandidates: new Set(published.map(item => item.state.installedBuild)).size, localChecksAtFirstObservation: published.map(item => item.checks), prompts: 1 }));
  });

  test("approval is bound to the reviewed installation and silence retains serving", { skip: !supported, timeout: 5000 }, async t => {
    const agent = realpathSync(mkdtempSync(join(tmpdir(), "embedded-preflight-decision-")));
    const install = fixture(agent);
    install.unpack("1.0.0"); install.commit();
    const serving = retainInstalledGeneration(agent, install.harness);
    let prompts = 0;
    let expectState = "ready";
    let reached: () => void;
    let observed = new Promise<void>(resolve => { reached = resolve; });
    const observer = await openEmbeddedPreflight({ agentDir: agent, servingBuild: () => serving.buildId, checkLocal: pass,
      async ask() { return ++prompts === 1 ? true : undefined; },
      changed: state => { if (state.status === expectState) reached(); } });
    t.after(() => { observer.close(); closeSync(serving.leaseFd); rmSync(agent, { recursive: true, force: true }); });
    install.unpack("2.0.0", true); install.commit();
    await observer.resume();
    await observed;
    const reviewed = observer.candidate()!;
    const authorized = await observer.revalidate(reviewed);
    assert.ok(authorized);
    closeSync(authorized.leaseFd);
    assert.equal(await observer.revalidate({ ...reviewed, contract: { ...reviewed.contract!,
      capabilities: ["runtime-supervisor-review-recipient-v1"] } }), undefined, "Approval cannot authorize different evidence for the same build");
    expectState = "unanswered";
    observed = new Promise<void>(resolve => { reached = resolve; });
    install.unpack("2.0.1", true); install.commit();
    await observed;
    assert.equal(prompts, 2);
    assert.equal(observer.observation().servingBuild, serving.buildId);
    assert.equal(await observer.revalidate(reviewed), undefined);
    assert.equal(await observer.revalidate(observer.candidate()!), undefined);
  });

  test("missed updates reconcile on resume, required unknown blocks, and an older approval cannot authorize the new commit", { skip: !supported }, async t => {
    const agent = realpathSync(mkdtempSync(join(tmpdir(), "embedded-preflight-resume-")));
    const install = fixture(agent);
    install.unpack("1.0.0"); install.commit();
    const serving = retainInstalledGeneration(agent, install.harness);
    t.after(() => { closeSync(serving.leaseFd); rmSync(agent, { recursive: true, force: true }); });
    let mandatory = true;
    let resolvePrompt: ((answer: boolean) => void) | undefined;
    let capturedSignal: AbortSignal | undefined;
    const observer = await openEmbeddedPreflight({ agentDir: agent, servingBuild: () => serving.buildId,
      checkLocal: () => mandatory ? pass() : pass().filter(check => check.id !== "ownership"),
      ask: (_candidate, _detail, signal) => new Promise(resolve => { resolvePrompt = resolve; capturedSignal = signal; }) });
    t.after(() => observer.close());
    install.unpack("2.0.0", true);
    await observer.resume();
    assert.equal(observer.observation().status, "install-unverified");
    assert.equal(observer.candidate(), undefined);
    install.commit();
    await observer.resume();
    const old = observer.candidate()!;
    assert.equal(observer.observation().status, "awaiting-answer");
    assert.ok(resolvePrompt);
    install.unpack("3.0.0"); install.commit();
    resolvePrompt(true);
    mandatory = false;
    await observer.resume();
    assert.equal(capturedSignal?.aborted, true);
    assert.equal(observer.observation().status, "blocked");
    assert.equal(observer.observation().required.find(check => check.id === "ownership")?.status, "unknown");
    assert.equal(await observer.revalidate(old), undefined);
    assert.equal(await observer.revalidate(observer.candidate()!), undefined);
    mandatory = true;
    await observer.resume();
    assert.equal(observer.observation().status, "ready");
    const generation = await observer.revalidate(observer.candidate()!);
    assert.ok(generation);
    closeSync(generation.leaseFd);
    assert.equal(JSON.parse(readFileSync(join(generation.root, "package.json"), "utf8")).version, "3.0.0");
    assert.equal(JSON.parse(readFileSync(join(serving.root, "package.json"), "utf8")).version, "1.0.0");
  });
}
