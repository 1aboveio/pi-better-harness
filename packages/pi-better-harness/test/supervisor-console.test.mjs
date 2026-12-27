import assert from "node:assert/strict";
import { execFile, execFileSync, fork } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { register } from "tsx/esm/api";
import { WebSocketServer } from "ws";
import { experimentDigest, experimentStore } from "../lib/experiment-store.mjs";
import { startPromptWeb } from "../lib/prompt-web.mjs";

function setSupervisorFlag(t, value) {
  const name = "PI_BETTER_HARNESS_ENABLE_SUPERVISOR";
  const previous = process.env[name];
  const set = value => { if (value === undefined) delete process.env[name]; else process.env[name] = value; };
  set(value);
  t.after(() => set(previous));
}

async function consoleServer(t, agentDir, experimentPorts) {
  const dir = mkdtempSync(join(tmpdir(), "pbh-supervisor-console-"));
  const previous = process.env.PI_HARNESS_WEB_UI;
  process.env.PI_HARNESS_WEB_UI = "1";
  t.after(() => {
    if (previous === undefined) delete process.env.PI_HARNESS_WEB_UI;
    else process.env.PI_HARNESS_WEB_UI = previous;
    rmSync(dir, {force:true, recursive:true});
  });
  const web = await startPromptWeb(agentDir ?? dir, undefined, undefined, experimentPorts);
  t.after(() => web.close());
  return web;
}

function consoleBrowser(t, name) {
  const browserDir = mkdtempSync(join(tmpdir(), "pbh-supervisor-browser-"));
  const browserConfig = join(browserDir, "browser.json");
  writeFileSync(browserConfig, "{}");
  const session = name + process.pid.toString(36);
  const browser = async (...args) => (await promisify(execFile)("agent-browser", ["--config", browserConfig, "--session", session, ...args], {timeout:20000})).stdout.trim();
  t.after(async () => {
    try { await browser("close"); }
    finally {
      rmSync(browserDir, {force:true, recursive:true});
      if (process.env.AGENT_BROWSER_SOCKET_DIR) rmSync(join(process.env.AGENT_BROWSER_SOCKET_DIR, session + ".target"), {force:true});
    }
  });
  return browser;
}

async function experimentReviewFixture(t, agentDir = realpathSync(mkdtempSync(join(tmpdir(), "w4-review-")))) {
  const { SessionManager } = await import("@earendil-works/pi-coding-agent");
  t.after(() => rmSync(agentDir, {recursive:true, force:true}));
  const workspace = join(agentDir, "workspace"), sessions = join(agentDir, "sessions");
  mkdirSync(workspace); mkdirSync(sessions);
  const path = join(workspace, "AGENTS.md");
  writeFileSync(path, "CURRENT");
  const manager = SessionManager.create(workspace, sessions);
  manager.appendModelChange("fixture", "decision");
  manager.appendThinkingLevelChange("off");
  manager.appendMessage({role:"user", content:"Review the fixture.", timestamp:Date.now()});
  manager.appendMessage({role:"system", content:"", sections:{addendum:"Old addendum", project_context:
    `<project_instructions path="${path}">\nOLD\n</project_instructions>`}, toolsAdded:[], timestamp:Date.now()});
  const cost = {input:0, output:0, cacheRead:0, cacheWrite:0};
  manager.appendMessage({role:"assistant", api:"openai-completions", provider:"fixture", model:"decision", stopReason:"stop",
    content:[{type:"text", text:"Historical answer"}], usage:{...cost, totalTokens:0, cost:{...cost,total:0}}, timestamp:Date.now()});
  const scope = experimentDigest(agentDir), branchId = manager.getLeafId();
  const source = {scope, sessionId:manager.getSessionId(), branchId, entryId:branchId, cutoff:manager.getLeafEntry().timestamp};
  const store = experimentStore(join(agentDir, "harness-experiments"), scope);
  return {agentDir, path, source, store};
}

test("Experiments prepares the retained project AGENTS.md at the selected native entry", async t => {
  const { createConsoleExperiments } = await import("../lib/console-experiments.mjs");
  const { agentDir, source, path, store } = await experimentReviewFixture(t);
  const service = await createConsoleExperiments(agentDir);
  t.after(() => service.close());
  const args = {op:"prepare", target:"instruction", level:"request", kind:"agents-md", candidate:"draft", contextScope:"project",
    draft:"NEW", source, samples:1, budget:{wallTimeMs:1000, modelCallsPerArm:1, toolCallsPerArm:0}};
  const prepared = await service.dispatch(args);
  assert.ok(prepared.preparation, prepared.unavailable);
  assert.equal(prepared.before, "OLD");
  assert.equal(prepared.after, "NEW");
  assert.deepEqual(await store.readVersion("instruction-revisions", prepared.spec.change.candidate.revision),
    {kind:"agents-md", scope:"project", path, before:"OLD", after:"NEW"});
  assert.match((await service.dispatch({...args, contextScope:"global", contextPath:path})).unavailable, /outside the historical instruction scope/);
  assert.match((await service.dispatch({...args, contextPath:join(agentDir, "workspace", "other.txt")})).unavailable, /identity is unavailable/);
  assert.equal(readFileSync(path, "utf8"), "CURRENT");
});

test("Experiments keeps unavailable dataset pins and exposes late Supervisor observations", {
  skip:process.env.PI_CONSOLE_BROWSER_ACCEPTANCE !== "1", timeout:60000,
}, async t => {
  const {agentDir, source, store} = await experimentReviewFixture(t);
  const item = {id:"case", source, taskGroup:"fixture", split:"train"};
  const dataset = await store.saveVersion("datasets", {name:"Fixture dataset", cases:[item]});
  const rubric = await store.saveVersion("rubrics", {name:"Fixture rubric", expectations:[], review:{reviewer:"Fixture", revision:"1"}});
  const missingCollection = "f".repeat(64), missingDataset = "d".repeat(64), missingRubric = "e".repeat(64);
  const collectionWithMissingDataset = await store.saveVersion("collections", {name:"Dataset missing", dataset:missingDataset, rubric, annotations:[]});
  const collectionWithMissingRubric = await store.saveVersion("collections", {name:"Rubric missing", dataset, rubric:missingRubric, annotations:[]});
  let modelCalls = 0;
  const web = await consoleServer(t, agentDir, {createModelRuntime() { modelCalls++; throw Error("Fixture must not run models"); }});
  const origin = new URL(web.url).origin;
  const browser = consoleBrowser(t, "w4-review");
  const click = (role, name) => browser("find", "role", role, "click", "--name", name, "--exact");
  const api = async (op, args, status) => {
    const res = await fetch(`${origin}/api`, {method:"POST", headers:{origin, authorization:`Bearer ${web.token}`, "content-type":"application/json"},
      body:JSON.stringify({action:"experiments", op, ...args})});
    const result = await res.json();
    assert.equal(res.status, status, JSON.stringify(result));
    return result;
  };
  for (const [collection, label, version] of [[missingCollection, "Dataset collection", missingCollection],
    [collectionWithMissingDataset, "Dataset", missingDataset], [collectionWithMissingRubric, "Rubric", missingRubric]]) {
    const expected = `${label} version ${version} is unavailable.`;
    await browser("open", `${origin}/experiments/replay?${new URLSearchParams({...source, kind:"system-addendum", collection})}#${web.token}`);
    await browser("wait", "--text", "Evidence cutoff");
    await browser("wait", "--text", expected);
    assert.equal(await browser("get", "value", 'select[aria-describedby="experiment-collection-status"]'), collection);
    await browser("find", "label", "Candidate addendum", "fill", "NEW", "--exact");
    await click("button", "Review inputs");
    assert.equal(await browser("get", "count", 'input[type="checkbox"]'), "0");
    assert.equal(new URL(await browser("get", "url")).searchParams.get("collection"), collection);
    assert.equal((await api("prepare", {collection, source, target:"instruction", level:"request", kind:"system-addendum", candidate:"draft", draft:"NEW",
      samples:1, budget:{wallTimeMs:1000, modelCallsPerArm:1, toolCallsPerArm:0}}, 400)).error, expected);
    await click("link", "Datasets");
    await browser("wait", "--text", expected);
    assert.equal(new URL(await browser("get", "url")).searchParams.get("collection"), collection);
    assert.equal(await browser("get", "value", `select:has(option[value="${collection}"])`), collection);
    await browser("find", "label", "Dataset name", "fill", "Must not create a dataset", "--exact");
    await browser("find", "label", "Reviewer", "fill", "Fixture", "--exact");
    await click("button", "Save annotation");
    await browser("wait", "--fn", `document.getElementById('notice').textContent === ${JSON.stringify(expected)}`);
    assert.equal((await store.listVersions("collections")).length, 2);
  }
  assert.deepEqual((await api("runs", {}, 200)).result, []);
  assert.equal(modelCalls, 0);

  const at = Date.parse(source.cutoff) - 200;
  const timeline = Array.from({length:161}, (_, index) => ({at:at + index, trigger:`obs${index}`, kind:index === 160 ? "proposal" : "gate"}));
  const historical = {output:{timeline:timeline.slice(0, 160)}, evidence:[]};
  for (const [level, suffix] of [["session", "0001"], ["context", "0002"]]) {
    const id = `00000000-0000-4000-8000-00000000${suffix}`;
    const journal = await store.start({id, version:1, status:"partial", cases:[item], spec:{target:"supervisor", level, dataset,
      change:{baseline:{id:"before", revision:"1"}, candidate:{id:"after", revision:"2"}}}, adapters:{}, startedAt:source.cutoff});
    await journal.source(0, {fidelity:"reconstructed", gaps:[], evidence:[], historical});
    const arm = steps => ({status:"partial", usage:{modelCalls:0, toolCalls:0}, evidence:[], output:{timeline:steps}});
    await journal.sample(0, 1, {number:1, baseline:arm([...timeline.slice(0, 160).reverse(), {...timeline[159], reason:"Same time, second occurrence"}]), candidate:arm(timeline)});
    await browser("open", `${origin}/experiments/results?run=${id}#${web.token}`);
    await browser("wait", "--text", "Rows 1–80 of 161");
    assert.equal(await browser("get", "count", ".experiment-comparison time"), "80");
    await browser("focus", '.experiment-comparison button:last-of-type');
    await browser("press", "Enter");
    await browser("wait", "--text", "Rows 81–160 of 161");
    await browser("press", "Enter");
    await browser("wait", "--text", "obs160 · proposal");
    assert.equal(await browser("get", "count", ".experiment-comparison time"), "1");
    assert.equal(JSON.parse(await browser("eval", "document.activeElement.textContent")), "Previous timeline page");
    await browser("select", 'select:has(option[value="paired"])', "paired");
    await browser("wait", "--text", "Rows 1–80 of 162");
    await click("button", "Next timeline page");
    await click("button", "Next timeline page");
    await browser("wait", "--text", "Same time, second occurrence");
    assert.equal(await browser("get", "count", ".experiment-comparison time"), "2");
    await browser("wait", "--text", "obs160 · proposal");
    assert.equal(await browser("get", "count", 'button.primary'), "0");
  }
  await browser("set", "viewport", "390", "844");
  assert.equal(await browser("eval", "document.documentElement.scrollWidth === innerWidth"), "true");
  const screenshots = process.env.PI_SUPERVISOR_SCREENSHOTS;
  if (screenshots) {
    await browser("scrollintoview", '.experiment-comparison button:first-of-type');
    await browser("screenshot", join(screenshots, "1223-fix2-timeline.png"));
  }
});

test("Experiments opens the selected Model Template without starting replay", {
  skip:process.env.PI_CONSOLE_BROWSER_ACCEPTANCE !== "1", timeout:40000,
}, async t => {
  const web = await consoleServer(t);
  const browser = consoleBrowser(t, "w4");
  await browser("open", `${new URL(web.url).origin}/prompts/templates#${web.token}`);
  await browser("wait", "#template-result:not([hidden])");
  const candidate = await browser("get", "text", "#template-title");
  await browser("network", "requests", "--clear");
  await browser("find", "role", "link", "click", "--name", "Compare templates", "--exact");
  await browser("wait", 'nav[aria-label="Experiments pages"] [aria-current="page"]');
  assert.equal(await browser("get", "text", '.rail [aria-current="page"]'), "Experiments");
  assert.equal(await browser("get", "text", '.tabs [aria-current="page"]'), "Replay");
  await browser("wait", 'select:enabled:has(option[value$="/' + candidate + '"])');
  assert.ok(new URL(await browser("get", "url")).searchParams.get("candidate").endsWith("/" + candidate));
  await browser("find", "role", "link", "click", "--name", "History", "--exact");
  await browser("wait", "--text", "No saved runs.");
  await browser("back");
  await browser("wait", 'nav[aria-label="Experiments pages"] [aria-current="page"]');
  await browser("back");
  await browser("wait", "#template-result:not([hidden])");
  await browser("open", `${new URL(web.url).origin}/prompts/edit#${web.token}`);
  await browser("wait", '#prompt-experiment[href*="candidate="]');
  const revision = JSON.parse(await browser("eval", `new URL(document.getElementById('prompt-experiment').href).searchParams.get('candidate')`));
  await browser("find", "role", "link", "click", "--name", "Replay candidate", "--exact");
  await browser("wait", `select:enabled:has(option[value="${revision}"])`);
  assert.equal(new URL(await browser("get", "url")).searchParams.get("candidate"), revision);
});

test("Experiments revalidates owned sources and reopens a cancelled paired run", {
  skip:process.env.PI_CONSOLE_BROWSER_ACCEPTANCE !== "1", timeout:100000,
}, async t => {
  const { ModelRuntime, SessionManager } = await import("@earendil-works/pi-coding-agent");
  const { createAssistantMessageEventStream, InMemoryCredentialStore, InMemoryModelsStore } = await import("@earendil-works/pi-ai");
  const { getCurrentSystemPrompt } = await import("@earendil-works/pi-ai/utils/transcript");
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "w4-fixture-")));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  const agentDir = join(dir, "agent"), workspace = join(dir, "workspace");
  mkdirSync(workspace);
  mkdirSync(join(agentDir, "sessions"), {recursive:true});
  const git = (...args) => execFileSync("git", ["-C", workspace, ...args], {stdio:"pipe"});
  git("init", "--quiet");
  writeFileSync(join(workspace, "result.txt"), "retained artifact\n");
  git("add", "result.txt");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "Fixture start");
  const { checkpoint } = await import("../lib/prompt-task.mjs");
  const snapshot = await checkpoint(workspace, {turns:1, required:["result.txt"], checks:[{path:"result.txt", equals:"retained artifact\n"}]});
  t.after(() => snapshot.dispose());
  const manager = SessionManager.create(workspace, join(agentDir, "sessions"));
  manager.appendModelChange("fixture", "decision");
  manager.appendThinkingLevelChange("off");
  manager.appendMessage({role:"user", content:"Inspect the fixture.", timestamp:Date.now()});
  manager.appendMessage({role:"system", content:"", sections:{preamble:"You are a fixture.", addendum:"Keep the original answer."}, toolsAdded:[], timestamp:Date.now()});
  const cost = {input:0, output:0, cacheRead:0, cacheWrite:0};
  const usage = {...cost, totalTokens:0, cost:{...cost,total:0}};
  manager.appendMessage({role:"assistant", api:"openai-completions", provider:"fixture", model:"decision", stopReason:"stop",
    content:[{type:"text", text:"Historical answer"}], usage, timestamp:Date.now()});
  const point = manager.getLeafId(), sessionId = manager.getSessionId();
  const before = readFileSync(manager.getSessionFile());
  const requests = [];
  let hold = false;
  const web = await consoleServer(t, agentDir, {openCheckpoint:() => snapshot, async createModelRuntime() {
    const runtime = await ModelRuntime.create({ credentials:new InMemoryCredentialStore(), modelsStore:new InMemoryModelsStore(), modelsPath:null });
    runtime.registerProvider("fixture", {api:"openai-completions", baseUrl:"https://example.invalid", apiKey:"offline",
      models:[{id:"decision", name:"Fixture", input:["text"], reasoning:false, contextWindow:8192, maxTokens:1024, cost}],
      streamSimple(model, context, options) {
        const stream = createAssistantMessageEventStream();
        const text = getCurrentSystemPrompt(context.messages).includes("Revised candidate") ? "Candidate answer" : "Baseline answer";
        requests.push(text);
        const message = {role:"assistant", api:model.api, provider:model.provider, model:model.id, stopReason:"stop", timestamp:Date.now(),
          content:[{type:"text", text}], usage};
        stream.push({type:"start", partial:message});
        const finish = () => { stream.push({type:"done", reason:"stop", message}); stream.end(); };
        if (hold && text === "Candidate answer") options.signal.addEventListener("abort", finish, {once:true});
        else finish();
        return stream;
      },
    });
    return runtime;
  }});
  const origin = new URL(web.url).origin;
  const api = async (op, args, code = 200) => {
    const response = await fetch(`${origin}/api`, {method:"POST", headers:{origin, authorization:`Bearer ${web.token}`, "content-type":"application/json"},
      body:JSON.stringify({action:"experiments", op, ...args})});
    const data = await response.json();
    assert.equal(response.status, code, JSON.stringify(data));
    return data.result ?? data.error;
  };
  const source = {sessionId, branchId:point, entryId:point};
  assert.match(await api("source", {source:{...source, scope:"another-directory"}}, 400), /outside/);
  assert.match(await api("source", {source:{...source, entryId:"unknown"}}, 400), /outside the native branch/);
  assert.match(await api("start", {confirmed:false}, 400), /confirmation/);
  const browser = consoleBrowser(t, "w4-run");
  const url = (tab, patch) => `${origin}/experiments/${tab}?${new URLSearchParams({...source,target:"instruction",kind:"system-addendum",...patch})}#${web.token}`;
  const click = (role, name) => browser("find", "role", role, "click", "--name", name, "--exact");
  const capture = process.env.PI_SUPERVISOR_SCREENSHOTS;
  const { registerLocalSessions } = await import("../lib/local-session-terminal.mjs");
  const hooks = new Map();
  registerLocalSessions({on:(name, callback) => hooks.set(name, callback)}, agentDir);
  hooks.get("session_start")({}, {hasUI:true, mode:"tui", isIdle:() => true, cwd:workspace, sessionManager:manager});
  t.after(() => hooks.get("session_shutdown")());
  await browser("open", `${origin}/sessions#${web.token}`);
  await browser("wait", "--text", "Replay from here");
  await click("link", "Replay from here");
  await browser("wait", "--text", "Evidence cutoff");
  const replaySource = new URL(await browser("get", "url")).searchParams;
  for (const [key, value] of Object.entries(source)) assert.equal(replaySource.get(key), value);
  assert.deepEqual(requests, []);
  await browser("open", url("datasets"));
  await browser("wait", "--text", sessionId);
  await browser("find", "label", "Dataset name", "fill", "W4 owned fixture", "--exact");
  await browser("find", "label", "Reviewer", "fill", "Fixture reviewer", "--exact");
  await browser("find", "label", "Expected properties", "fill", "Baseline response expected", "--exact");
  await browser("find", "text", "Independent checks", "click", "--exact");
  await browser("find", "label", "Decision must contain", "fill", "Baseline answer", "--exact");
  await click("button", "Save annotation");
  await browser("wait", "--text", "train · unknown · Source available");
  await click("link", "Use dataset in Replay");
  await browser("wait", 'select:enabled:has(option[value="draft"])');
  assert.deepEqual(requests, []);
  assert.equal((await api("runs", {})).length, 0);
  const menu = JSON.parse(await browser("eval", "[...document.querySelectorAll('.rail nav a')].map(a=>a.textContent)"));
  assert.deepEqual(menu.slice(menu.indexOf("Agent Catalog"), menu.indexOf("Agent Catalog") + 3), ["Agent Catalog", "Experiments", "MCP"]);
  await browser("find", "label", "Candidate addendum", "fill", "Revised candidate", "--exact");
  await click("button", "Review inputs");
  await browser("wait", 'input[type="checkbox"]');
  assert.equal(await browser("is", "enabled", ".experiment-panel:has(input[type=checkbox]) button.primary"), "false");
  assert.deepEqual(requests, []);
  if (capture) await browser("screenshot", join(capture, "1223-replay.png"), "--full");
  assert.equal(JSON.parse(await browser("eval", "document.activeElement.type")), "checkbox");
  await browser("press", "Space");
  await browser("press", "Tab");
  assert.equal(JSON.parse(await browser("eval", "document.activeElement.textContent")), "Start experiment");
  await browser("press", "Enter");
  await browser("wait", "--text", "Open results");
  await click("link", "Open results");
  await browser("wait", "--text", "Historical answer");
  assert.deepEqual(requests, ["Baseline answer", "Candidate answer"]);
  await browser("wait", "--text", "1 regressed");
  await browser("select", 'select:has(option[value="paired"])', "paired");
  await browser("wait", "--text", "Baseline answer");
  await browser("set", "viewport", "390", "844");
  assert.equal(await browser("eval", "document.documentElement.scrollWidth === innerWidth"), "true");
  if (capture) await browser("screenshot", join(capture, "1223-results-narrow.png"), "--full");
  hold = true;
  await browser("open", url("replay"));
  await browser("find", "label", "Candidate addendum", "fill", "Revised candidate", "--exact");
  await click("button", "Review inputs");
  await browser("wait", 'input[type="checkbox"]');
  await browser("press", "Space");
  await click("button", "Start experiment");
  await browser("wait", "--text", "Cancel run");
  await browser("wait", "--text", "instruction · request · running");
  const [running] = await api("runs", {});
  assert.equal(running.status, "running");
  assert.ok((await api("run", {id:running.id})).cases[0].samples[0]?.baseline, "the baseline was retained before cancellation");
  await click("button", "Cancel run");
  await browser("wait", "--text", "Cancelled by operator");
  await click("button", "Refresh history");
  await browser("wait", "--text", "instruction · request · cancelled");
  await click("link", "instruction · request · cancelled");
  await browser("wait", "--text", "Cancelled by operator");
  const runs = await api("runs", {});
  assert.equal(runs.length, 2);
  assert.equal(runs[0].status, "cancelled");
  const partial = await api("run", {id:runs[0].id});
  assert.equal(partial.cases[0].samples[0].baseline.status, "completed");
  hold = false;
  for (const [level, heading] of [["context", "Aligned trace"], ["session", "Session artifacts and independent checks"]]) {
    await browser("open", url("replay", {level}));
    await browser("find", "label", "Candidate addendum", "fill", "Revised candidate", "--exact");
    await click("button", "Review inputs");
    await browser("wait", 'input[type="checkbox"]');
    await browser("press", "Space");
    await click("button", "Start experiment");
    await browser("wait", "--text", "Open results");
    await click("link", "Open results");
    await browser("wait", "--text", heading);
    await browser("wait", "--text", "Candidate answer");
    const [run] = await api("runs", {});
    assert.equal(run.status, "completed");
    assert.equal(run.spec.level, level);
  }
  assert.deepEqual(readFileSync(manager.getSessionFile()), before);
});

test("Daemon investigates an instruction-only stall and the Console delivers the edited decision", {timeout:120000}, async t => {
  setSupervisorFlag(t, "1");
  register();
  const { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } = await import("@earendil-works/pi-coding-agent");
  const { createAssistantMessageEventStream, InMemoryCredentialStore } = await import("@earendil-works/pi-ai");
  const { openSupervisorClient } = await import("pi-better-subagents/supervisor-client.mjs");
  const { installSupervisor } = await import("../extensions/supervisor/index.ts");
  const { waitFor } = await import("../../pi-better-server/test/helpers.ts");
  const root = realpathSync(mkdtempSync(join(tmpdir(), "investigation-")));
  const agentDir = join(root, "agent");
  const workspace = join(root, "workspace");
  const socketRoot = Buffer.byteLength(join(root, "s", "pi-server.sock")) <= 103 ? root : process.cwd();
  const serverDir = [..."ijklmnopqr"].map(name => join(socketRoot, name)).find(path => {
    try { mkdirSync(path); return true; }
    catch (error) { if (error.code !== "EEXIST") throw error; return false; }
  });
  assert.ok(serverDir, "a private daemon socket directory is available");
  mkdirSync(join(agentDir, "agents"), { recursive:true });
  mkdirSync(workspace);
  const previous = process.env.PI_CODING_AGENT_DIR;
  const prevStall = process.env.PI_BETTER_STALL_MS;
  const registration = {version:1, agentDir, serverDir};
  const manager = SessionManager.create(workspace, join(agentDir, "sessions"));
  const scope = {workspace, sessionId:manager.getSessionId()};
  const saveSettings = ({enabled = true, selected = true, correction = true, revision = "initial", classifier = ""} = {}) => {
    writeFileSync(join(agentDir, "settings.json"), JSON.stringify({piBetterHarness:{
      supervisorMode:{enabled, scope:"selected", sessionIds:selected ? [scope.sessionId] : [], revision,
        scenarios:["stall-diagnosis", ...(correction ? ["scope-review"] : [])],
        gate:{mode:classifier ? "Decision" : "Rule", classifier, conditions:["repeated-read"], cooldownSeconds:0}},
      subagents:{providerExtensions:{openai:new URL("../../pi-better-server/test/support/investigation-model.ts", import.meta.url).pathname}},
    }}));
  };
  saveSettings();
  writeFileSync(join(agentDir, "agents", "settings.json"), JSON.stringify({version:1, defaults:{"role.supervisor":{model:"openai/gpt-4.1", effort:"off"}}}));
  writeFileSync(join(agentDir, "server-registration-v1.json"), JSON.stringify(registration));
  writeFileSync(join(agentDir, "auth.json"), JSON.stringify({openai:{type:"api_key", key:"offline"}}));
  writeFileSync(join(workspace, "build-map.txt"), "The fixture points at the archive instead of the current build.");
  writeFileSync(join(workspace, "archive.txt"), "The archived build is idle.");
  const env = {...process.env, PI_CODING_AGENT_DIR:agentDir, PI_SERVER_DIR:serverDir};
  delete env.PI_SERVER_ACTIVATION_ID;
  delete env.PI_SERVER_RUNTIME_MANIFEST;
  delete env.PI_SERVER_GUARDIAN_REBIND;
  delete env.PI_SERVER_GUARDED_CHILD;
  let daemon, exited, session, approvedReview;
  async function startDaemon() {
    daemon = fork(new URL("../../pi-better-server/test/support/work-daemon.ts", import.meta.url), [], {
      execArgv:["--import", "tsx"], env, stdio:["ignore", "ignore", "inherit", "ipc"],
    });
    exited = once(daemon, "exit");
    await Promise.race([once(daemon, "message"), exited.then(([code]) => { throw Error(`Investigation daemon exited before ready (${code})`); })]);
  }
  async function stopDaemon() {
    if (daemon.exitCode === null && daemon.signalCode === null) daemon.send("stop");
    const timeout = setTimeout(() => daemon.kill("SIGKILL"), 4000);
    try { await exited; } finally { clearTimeout(timeout); }
  }
  t.after(async () => {
    try {
      if (session) { await session.extensionRunner.emit({type:"session_shutdown", reason:"quit"}); session.dispose(); }
      await stopDaemon();
    } finally {
      if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previous;
      if (prevStall === undefined) delete process.env.PI_BETTER_STALL_MS; else process.env.PI_BETTER_STALL_MS = prevStall;
      rmSync(serverDir, {recursive:true, force:true});
      rmSync(root, {recursive:true, force:true});
    }
  });
  await startDaemon();
  process.env.PI_CODING_AGENT_DIR = agentDir;
  process.env.PI_BETTER_STALL_MS = "1";
  const settingsManager = SettingsManager.inMemory({});
  settingsManager.setProjectTrusted(true);
  const resources = new DefaultResourceLoader({cwd:workspace, agentDir, settingsManager, noExtensions:true,
    noSkills:true, noContextFiles:true, extensionFactories:[pi => installSupervisor(pi, openSupervisorClient)]});
  await resources.reload();
  const modelRuntime = await ModelRuntime.create({credentials:new InMemoryCredentialStore(), refreshOnCreate:false,
    modelsPath:join(agentDir, "models.json"), modelsStorePath:join(agentDir, "models-store.json")});
  const cost = {input:0, output:0, cacheRead:0, cacheWrite:0};
  let rounds = 0;
  modelRuntime.registerProvider("fixture-owner", {api:"openai-completions", baseUrl:"https://example.invalid", apiKey:"offline",
    models:[{id:"owner", name:"Fixture owner", input:["text"], reasoning:false, contextWindow:128000, maxTokens:1024, cost}],
    streamSimple(model) {
      const stream = createAssistantMessageEventStream();
      const call = ++rounds <= 3;
      const stopReason = call ? "toolUse" : "stop";
      const content = call ? [{type:"toolCall", id:`read-${rounds}`, name:"read", arguments:{path:"archive.txt"}}]
        : [{type:"text", text:"The archived build is idle."}];
      const message = {role:"assistant", api:model.api, provider:model.provider, model:model.id, stopReason, timestamp:Date.now(), content,
        usage:{...cost, totalTokens:0, cost:{...cost,total:0}}};
      stream.push({type:"start", partial:message});
      stream.push({type:"done", reason:stopReason, message});
      stream.end();
      return stream;
    },
  });
  ({session} = await createAgentSession({cwd:workspace, agentDir, settingsManager, resourceLoader:resources, sessionManager:manager, modelRuntime,
    model:modelRuntime.getModel("fixture-owner", "owner")}));
  await session.bindExtensions({mode:"print", onError:error => t.diagnostic(error.stack ?? error.error)});
  const web = await consoleServer(t, agentDir);
  const origin = new URL(web.url).origin;
  const post = (op, fields = {}) => fetch(origin + "/api", {method:"POST", headers:{origin, "content-type":"application/json", authorization:`Bearer ${web.token}`},
      body:JSON.stringify({action:"supervisor_reviews", op, ...fields})});
  const api = async (op, fields = {}) => {
    const response = await post(op, fields);
    const data = await response.json();
    assert.equal(response.status, 200, JSON.stringify(data));
    return data.result;
  };
  const events = () => api("events", {...scope, trigger:"repeated-read"});
  const start = async (mode, repeated = true) => {
    const cursor = (await events()).cursor;
    rounds = repeated ? 0 : 3;
    await session.prompt(`Check the current build. Start by reading archive.txt. case=${mode}`);
    return cursor;
  };
  const after = async (cursor, predicate) => waitFor("managed investigation state", async () =>
    (await api("events", {...scope, trigger:"repeated-read", after:cursor})).events.find(predicate));
  const completed = cursor => after(cursor, row => !!row.diagnosis);
  const steer = () => SessionManager.open(manager.getSessionFile()).getEntries().filter(entry =>
    entry.type === "custom_message" && entry.customType === "pi-better-harness:supervisor-delivery");
  const eventUrl = id => `${origin}/supervisor/events?${new URLSearchParams({...scope, eventId:id})}#${web.token}`;
  const browser = process.env.PI_CONSOLE_BROWSER_ACCEPTANCE === "1" ? consoleBrowser(t, "investigation") : undefined;
  const find = await completed(await start("correction"));
  assert.equal(find.investigation?.status, "accepted", JSON.stringify(find));
  assert.equal(find.investigation.decision.disposition, "propose-steering");
  assert.match(find.investigation.decision.summary, /archive instead of the current build/);
  assert.deepEqual(find.investigation.evidence.map(({source,target}) => [source,target]), [["file", "build-map.txt"]]);
  assert.equal(find.investigation.decision.steering.expectedResult, "The current build identifier is visible.");
  assert.equal(find.investigation.decision.steering.verification, "Compare the identifier with the owner instruction.");
  assert.equal(find.work.status, "ran");
  assert.equal(find.nextCheck.status, "expired");
  assert.ok(find.reviewId);
  const replay = await api("event-review", {...scope, eventId:find.id});
  assert.equal(replay.reviewId, find.reviewId);
  assert.deepEqual(replay.investigation, find.investigation);
  const consultation = session.extensionRunner.getToolDefinition("supervisor_review");
  const consult = () => consultation.execute("consult", {scenario:"stall-diagnosis"}, undefined, undefined, session.extensionRunner.createContext());
  assert.equal((await consult()).details.investigation.runId, find.investigation.runId);
  assert.equal((await api("pending")).pendingCount, 1);
  assert.equal(steer().length, 0);

  if (browser) {
    await browser("open", eventUrl(find.id));
    await browser("wait", "--text", "Repeated read");
    await browser("wait", "--text", find.investigation.runId);
    await browser("wait", "--text", "Propose steering");
    await browser("wait", "--text", "Check falls outside the investigation expiry");
    const currentRounds = rounds;
    const clickExperimentLink = name => browser("find", "role", "link", "click", "--name", name, "--exact");
    await clickExperimentLink("Replay event");
    await browser("wait", "--text", `Supervisor event ${find.id}`);
    assert.equal(new URL(await browser("get", "url")).searchParams.get("target"), "supervisor");
    assert.equal(new URL(await browser("get", "url")).searchParams.get("entryId"), find.targetLog.entryId);
    await browser("wait", '#experiment-candidate:enabled:has(option[value="balanced"])');
    await browser("select", '#experiment-candidate', "conservative");
    await browser("select", 'select:has(option[value="session"])', "session");
    await browser("find", "label", "Model calls per arm", "fill", "0", "--exact");
    await browser("find", "role", "button", "click", "--name", "Review inputs", "--exact");
    await browser("wait", 'input[type="checkbox"]');
    assert.equal(rounds, currentRounds);
    await browser("press", "Space");
    await browser("find", "role", "button", "click", "--name", "Start experiment", "--exact");
    await browser("wait", "--text", "Open results");
    await clickExperimentLink("Open results");
    await browser("wait", "--text", "Shadow observations on common time");
    await browser("wait", "--text", "Recovery attribution is unknown.");
    if (process.env.PI_SUPERVISOR_SCREENSHOTS) await browser("screenshot", join(process.env.PI_SUPERVISOR_SCREENSHOTS, "1223-supervisor-shadow.png"));
    await browser("open", eventUrl(find.id));
    await browser("wait", "--text", "Check falls outside the investigation expiry");
    await clickExperimentLink("Add to dataset");
    await browser("wait", "--text", `Supervisor event ${find.id}`);
    assert.equal(await browser("get", "text", '.tabs [aria-current="page"]'), "Datasets");
    await browser("find", "label", "Dataset name", "fill", "Historical event fixture", "--exact");
    await browser("find", "label", "Reviewer", "fill", "Fixture reviewer", "--exact");
    await browser("find", "role", "button", "click", "--name", "Save annotation", "--exact");
    await browser("wait", "--text", "train · unknown · Source available");
    assert.equal(rounds, currentRounds);
    await browser("click", '.rail a[href="/supervisor/profiles"]');
    await browser("wait", "--text", "Balanced v0.1");
    await browser("click", 'a[href*="candidate=balanced"]');
    await browser("wait", '#experiment-candidate:enabled:has(option[value="balanced"])');
    assert.equal(await browser("get", "value", '#experiment-candidate'), "balanced");
    await browser("click", '.rail a[href="/catalog"]');
    await browser("wait", 'button[data-name="role.supervisor"]');
    await browser("click", 'button[data-name="role.supervisor"]');
    await clickExperimentLink("Evaluate role");
    await browser("wait", '.experiment-tabs [aria-current="page"]');
    assert.equal(new URL(await browser("get", "url")).searchParams.get("target"), "supervisor");
    mkdirSync(join(agentDir, "skills", "w4-skill"), {recursive:true});
    writeFileSync(join(agentDir, "skills", "w4-skill", "SKILL.md"), "---\nname: w4-skill\ndescription: Owned experiment fixture\n---\nFixture instructions.\n");
    await browser("click", '.rail a[href="/skills"]');
    await browser("wait", 'button[data-name="w4-skill"]');
    await browser("click", 'button[data-name="w4-skill"]');
    await clickExperimentLink("Evaluate skill");
    await browser("wait", 'select:enabled:has(option[value="w4-skill"])');
    assert.equal(new URL(await browser("get", "url")).searchParams.get("candidate"), "w4-skill");
    assert.equal(rounds, currentRounds);
    await browser("open", eventUrl(find.id));
    await browser("wait", "--text", "Check falls outside the investigation expiry");
    await browser("find", "text", "Investigation evidence", "click", "--exact");
    await browser("wait", "--text", "build-map.txt");
    const captures = process.env.PI_SUPERVISOR_SCREENSHOTS;
    if (captures) await browser("screenshot", join(captures, "1171-investigation.png"), "--full");
    await browser("find", "role", "link", "click", "--name", "Open steering review", "--exact");
    await browser("wait", ".supervisor-decisions button.primary:enabled");
    await browser("find", "role", "button", "click", "--name", "Edit & send", "--exact");
    const approved = "Read current-build.txt only.\nReport the build identifier.";
    await browser("fill", ".supervisor-confirmation textarea", approved);
    await browser("find", "role", "button", "click", "--name", "Send to session", "--exact");
    await browser("wait", "--text", "Confirmation recorded.");
    const confirmed = await waitFor("idle recipient receipt", async () => {
      const review = await api("open", {id:find.reviewId});
      return review.receipt && review;
    });
    const {receipt} = confirmed;
    approvedReview = confirmed;
    assert.deepEqual(steer().map(entry => [entry.id, entry.content]), [[receipt.entryId, approved]]);
    assert.ok(SessionManager.open(manager.getSessionFile()).getBranch().some(entry => entry.id === receipt.entryId));
    assert.equal(confirmed.approvedText, approved);
    assert.equal(rounds, 4, "idle delivery does not wake the owner");
    await browser("find", "role", "button", "click", "--name", "Refresh", "--exact");
    await browser("wait", "--text", "Recipient receipt");
    if (captures) await browser("screenshot", join(captures, "1171-idle-receipt.png"), "--full");
    t.diagnostic(JSON.stringify({reviewId:find.reviewId, runId:find.investigation.runId, approvedText:confirmed.approvedText, receipt}));
  }

  const consultationCursor = await start("consultation", false);
  const consulted = await consult();
  assert.match(consulted.content[0].text, /propose-steering: .*archive instead of the current build/);
  assert.equal(consulted.details.investigation.status, "accepted");
  assert.notEqual(consulted.details.investigation.runId, find.investigation.runId);
  assert.deepEqual((await api("events", {...scope, after:consultationCursor})).events, []);
  assert.deepEqual((await api("list")).reviews.map(review => review.id), [find.reviewId]);
  assert.equal(rounds, 4, "consultation does not wake the owner");

  for (const disposition of ["no-action", "insufficient-evidence", "escalate"]) {
    const cursor = await start(disposition);
    const row = await completed(cursor).catch(async error => {
      t.diagnostic(JSON.stringify({ disposition, events: (await api("events", {...scope, after:cursor})).events }));
      throw error;
    });
    assert.equal(row.investigation?.decision?.disposition, disposition, JSON.stringify(row));
    assert.equal(row.investigation.decision.followUp.question, "Has the build identifier changed?");
    assert.deepEqual(row.investigation.decision.followUp.evidence, row.investigation.decision.evidence);
    assert.equal(row.reviewId, null);
    if (disposition === "escalate") {
      assert.equal(row.nextCheck.status, "queued");
      if (browser) {
        await browser("open", eventUrl(row.id));
        await browser("wait", "--text", "Scheduled");
        await browser("wait", "--text", "Recheck when a newer fixture is available.");
      }
    }
  }
  const invalid = await completed(await start("invalid"));
  assert.equal(invalid.investigation?.status, "invalid", JSON.stringify(invalid));
  assert.equal(invalid.reviewId, null);
  assert.equal(invalid.work.status, "failed");
  if (browser) {
    await browser("open", eventUrl(invalid.id));
    await browser("wait", "--text", "Investigation returned an invalid decision or unverified evidence");
  }
  saveSettings({correction:false, revision:"no-scope-corrections"});
  const filtered = await completed(await start("correction"));
  assert.equal(filtered.investigation?.decision?.disposition, "propose-steering", JSON.stringify(filtered));
  assert.equal(filtered.reviewId, null);
  saveSettings({revision:"scope-corrections-restored"});
  const staleCursor = await start("stale");
  await waitFor("worker read evidence before revision changed", () => existsSync(join(workspace, "entered-stale")));
  saveSettings({revision:"settings-revised"});
  writeFileSync(join(workspace, "release-stale"), "complete model");
  const stale = await completed(staleCursor);
  assert.equal(stale.investigation?.status, "stale", JSON.stringify(stale));
  assert.equal(stale.reviewId, null);

  const cancelledCursor = await start("cancelled");
  await waitFor("worker read evidence before replacement input", () => existsSync(join(workspace, "entered-cancelled")));
  await start("replacement", false);
  const cancelled = await completed(cancelledCursor);
  assert.equal(cancelled.investigation?.status, "cancelled", JSON.stringify(cancelled));
  assert.equal(cancelled.reviewId, null);
  assert.equal(cancelled.work.status, "cancelled");
  if (browser) {
    await browser("open", eventUrl(cancelled.id));
    await browser("wait", "--text", "Investigation cancelled by the owner");
  }

  const disabledCursor = await start("disabled");
  await waitFor("worker read additional evidence", () => existsSync(join(workspace, "entered-disabled")));
  saveSettings({enabled:false, revision:"disabled"});
  writeFileSync(join(workspace, "release-disabled"), "complete model");
  const disabled = await completed(disabledCursor);
  assert.ok(["stale", "cancelled"].includes(disabled.investigation?.status), JSON.stringify(disabled));
  assert.equal(disabled.reviewId, null);
  saveSettings({selected:false, revision:"deselected"});
  const deselectedCursor = await start("deselected");
  assert.deepEqual((await api("events", {...scope, after:deselectedCursor})).events, []);
  assert.match((await consult()).content[0].text, /disabled for this session/);
  assert.deepEqual((await api("list")).reviews.map(review => review.id), [find.reviewId]);
  assert.equal(steer().length, process.env.PI_CONSOLE_BROWSER_ACCEPTANCE === "1" ? 1 : 0);
  assert.equal(rounds, 4, "deselection does not wake the owner");

  let manualFinding, boundaryReviewId;
  await t.test("R1: an explicit Console request investigates a classifier-skipped historical stall", async () => {
    const classifier = {provider:"fixture-classifier", id:"gate"};
    const registry = session.extensionRunner.createContext().modelRegistry;
    registry.findOfType = (type, provider, id) =>
      type === "classifier" && provider === classifier.provider && id === classifier.id ? classifier : undefined;
    registry.classify = async () => ({...classifier, model:classifier.id, stopReason:"stop", answers:{gate:{type:"choice", choice:"skip"}}});
    saveSettings({revision:"manual-history", classifier:"fixture-classifier/gate"});
    const cursor = await start("historical");
    const skipped = await after(cursor, () => true);
    assert.equal(skipped.gate.source, "fixture-classifier/gate");
    assert.equal(skipped.gate.result, "skip");
    assert.equal(skipped.investigation, undefined);
    const request = () => api("event-review", {...scope, eventId:skipped.id});
    if (browser) {
      await browser("open", eventUrl(skipped.id));
      await browser("wait", "--text", "fixture-classifier/gate Skip");
      await browser("find", "role", "button", "click", "--name", "Request review", "--exact");
      await browser("wait", "--text", "Scoped review requested.");
    } else {
      assert.equal((await request()).requested, true);
    }
    const reviewed = await completed(cursor);
    manualFinding = reviewed;
    assert.equal(reviewed.investigation?.status, "accepted", JSON.stringify(reviewed));
    assert.equal(reviewed.investigation.decision.disposition, "propose-steering");
    assert.deepEqual(reviewed.investigation.evidence.map(({source,target}) => [source,target]), [["file", "build-map.txt"]]);
    assert.equal(reviewed.requested, false);
    assert.equal(reviewed.reviewId, null);
    assert.equal(reviewed.delivery, null);
    assert.deepEqual((await request()).investigation, reviewed.investigation);
    assert.deepEqual((await api("list")).reviews.map(review => review.id), [find.reviewId]);
    assert.equal(steer().length, browser ? 1 : 0);
    assert.equal(rounds, 4, "the explicit request does not wake the owner model");
    if (browser) {
      await browser("wait", "--text", reviewed.investigation.runId);
      await browser("wait", "--text", "Propose steering");
      assert.equal(await browser("get", "count", ".supervisor-event[open] a[href*='review=']"), "0");
    }
    t.diagnostic(JSON.stringify({finding:"R1", eventId:reviewed.id, runId:reviewed.investigation.runId, gate:skipped.gate.result,
      status:reviewed.investigation.status, reviewId:reviewed.reviewId, delivery:reviewed.delivery, ownerRounds:rounds}));
  });

  await t.test("R2: the managed verification method fits the review journal boundary", async () => {
    saveSettings({revision:"verification-boundary"});
    const accepted = await completed(await start("verification-limit"));
    const rejected = await completed(await start("verification-over-limit"));
    assert.equal(accepted.investigation?.status, "accepted", JSON.stringify(accepted));
    assert.ok(accepted.reviewId);
    boundaryReviewId = accepted.reviewId;
    assert.equal((await api("open", {id:accepted.reviewId})).expected, "v".repeat(2048));
    assert.equal(rejected.investigation?.status, "invalid", JSON.stringify(rejected));
    assert.equal(rejected.reviewId, null);
    assert.equal(rejected.delivery, null);
    assert.deepEqual((await api("list")).reviews.map(review => review.id), [accepted.reviewId, find.reviewId]);
    assert.equal(steer().length, browser ? 1 : 0);
    assert.equal(rounds, 4);
    t.diagnostic(JSON.stringify({finding:"R2", acceptedLength:2048, reviewId:accepted.reviewId, rejectedLength:2049, rejectedStatus:rejected.investigation.status}));
  });

  await stopDaemon();
  const logPaths = [join(tmpdir(), "pi-better-subagents", "runs", find.investigation.runId, "output.log"),
    join(agentDir, "subagents", "results", find.investigation.runId, "output.log")];
  assert.ok(logPaths.some(existsSync), "the managed fixture produced an original run log");
  for (const path of logPaths) rmSync(path, {force:true});

  const { openStore } = await import("../../operation-coordinator/src/store.ts");
  const store = openStore({path:join(agentDir, "operation-coordinator.sqlite")});
  const legacyId = "legacy-finding-fixture";
  const pendingIds = Array.from({length:17}, (_, index) => `interrupted-finding-${index}`);
  const observation = {trigger:"repeated-read", at:1, branch:find.branch, outcome:find.outcome, outcomeRevision:find.outcomeRevision,
    settingsRevision:"fixture", evidence:"An earlier archive investigation", timing:"Fixture observation",
    gate:{source:"Rule", result:"review", reason:"Repeated reads"}};
  try {
    const journal = store.supervisorEvents();
    // Legacy rows retain their scope revision as the subject selector when no stable subject ID was recorded.
    const legacy = journal.record(scope, {...observation, id:legacyId, evidenceRevision:"legacy-evidence"});
    const run = {version:1, runId:"sa_legacy_1", attemptId:"legacy-attempt", status:"running"};
    journal.startInvestigation(legacy, run);
    journal.diagnose(legacy, "Legacy finding", undefined, {...run, status:"accepted",
      decision:{disposition:"no-action", summary:"Legacy finding", evidence:["legacy-ref"]},
      evidence:[{id:"legacy-ref", source:"file", target:"removed-source.txt"}]});
    const scoping = {...observation, subjectId:find.subjectId};
    journal.record(scope, {...scoping, id:"older-sibling-branch", branch:"sibling-branch", evidenceRevision:"older-sibling"});
    for (let index = 0; index < 32; index++) journal.record(scope, {...scoping, id:`other-history-${index}`, evidenceRevision:`other-evidence-${index}`,
      ...(index === 0 && {trigger:"healthy-wait"})});
    for (const [id, owner, patch] of [
      ["foreign-workspace", {...scope, workspace:join(root, "sibling-workspace")}, {}],
      ["foreign-session", {...scope, sessionId:"sibling-session"}, {}],
      ["foreign-subject", scope, {subjectId:"sibling-subject"}],
      ["foreign-branch", scope, {branch:"sibling-branch"}],
    ]) journal.record(owner, {...scoping, ...patch, id, evidenceRevision:id});
    for (const [index, id] of pendingIds.entries()) {
      const pending = journal.record(scope, {...scoping, id, evidenceRevision:id});
      const interruptedRun = {version:1, runId:`sa_interrupted_${index}`, attemptId:`interrupted-attempt-${index}`, status:"running"};
      journal.startInvestigation(pending, interruptedRun);
      journal.acceptInvestigation(pending, {...interruptedRun, status:"accepted", decision:find.investigation.decision}, find.subjectId, true);
      assert.equal(journal.get(scope, id).reviewId, null);
    }
    const pending = journal.pendingInvestigationReviews();
    assert.deepEqual(pending.map(row => row.id), pendingIds.slice(0, 16));
    assert.deepEqual(journal.pendingInvestigationReviews(pending.at(-1).sequence).map(row => row.id), pendingIds.slice(16));
  } finally { store.close(); }
  await startDaemon();

  const selection = {...scope, subjectId:find.subjectId, eventBranch:find.branch};
  const ref = {...selection, eventId:find.id, evidenceId:find.investigation.evidence[0].id};
  const first = await api("event-history", selection);
  const second = await api("event-history", {...selection, cursor:first.nextCursor});
  assert.equal(first.events.length, 32);
  const saved = [...first.events, ...second.events];
  assert.deepEqual(saved.map(row => row.id), [...pendingIds].reverse().concat(
    Array.from({length:32}, (_, index) => `other-history-${31-index}`), find.nextCheck.id, find.id));
  assert.equal(second.nextCursor, undefined);
  const check = await api("event-detail", {...selection, eventId:find.nextCheck.id});
  assert.deepEqual(check.work, find.nextCheck);
  const restored = await api("event-detail", {...selection, eventId:find.id});
  assert.deepEqual([restored.outcomeRevision, restored.evidenceRevision, restored.investigation, restored.reviewId],
    [find.outcomeRevision, find.evidenceRevision, find.investigation, find.reviewId]);
  if (approvedReview) assert.deepEqual([restored.delivery.approvedText, restored.delivery.receipt], [approvedReview.approvedText, approvedReview.receipt]);
  const interrupted = saved.slice(0, pendingIds.length);
  assert.equal(new Set(interrupted.map(row => row.reviewId)).size, 17);
  for (const row of interrupted) {
    assert.ok(row.reviewId, `${row.id} has a review before explicit replay`);
    assert.equal((await api("event-review", {...selection, eventId:row.id})).reviewId, row.reviewId);
  }
  const reopened = openStore({path:join(agentDir, "operation-coordinator.sqlite")});
  try { assert.deepEqual(reopened.supervisorEvents().pendingInvestigationReviews(), []); }
  finally { reopened.close(); }
  const manual = await api("event-review", {...scope, subjectId:manualFinding.subjectId, eventBranch:manualFinding.branch, eventId:manualFinding.id});
  assert.deepEqual([manual.investigation, manual.requested, manual.reviewId, manual.delivery], [manualFinding.investigation, false, null, null]);
  assert.deepEqual(new Set((await api("list")).reviews.map(row => row.id)), new Set([find.reviewId, boundaryReviewId, ...interrupted.map(row => row.reviewId)]));
  const retained = await api("event-evidence", ref);
  assert.deepEqual([retained.availability, retained.excerpt, retained.runId, retained.evidenceRevision],
    ["retained", "The fixture points at the archive instead of the current build.", find.investigation.runId, find.evidenceRevision]);
  for (const patch of [{workspace:join(root, "sibling-workspace")}, {sessionId:"sibling-session"}, {subjectId:"sibling-subject"},
    {eventBranch:"sibling-branch"}, {eventId:"foreign-branch"}, {evidenceId:"someone-elses-reference"}]) {
    const denied = await post("event-evidence", {...ref, ...patch});
    assert.equal(denied.ok, false);
    assert.match((await denied.json()).error, /unavailable/);
  }
  const legacyScope = {...scope, subjectId:find.outcomeRevision, eventBranch:find.branch};
  const legacy = await api("event-evidence", {...legacyScope, eventId:legacyId, evidenceId:"legacy-ref"});
  assert.deepEqual([legacy.availability, legacy.runId, legacy.attemptId, legacy.evidenceRevision, legacy.target, legacy.excerpt],
    ["unavailable", "sa_legacy_1", "legacy-attempt", "legacy-evidence", "removed-source.txt", undefined]);
  if (browser) {
    await browser("open", eventUrl(find.id));
    await browser("wait", "--text", "Open subject history");
    await browser("find", "role", "link", "click", "--name", "Open subject history", "--exact");
    await browser("wait", "--text", "Saved subject history");
    const siblingRows = () => browser("get", "count", '.supervisor-event a[href*="eventBranch=sibling-branch"]');
    assert.equal(await siblingRows(), "0", "initial history is confined to the selected event branch");
    await browser("find", "role", "button", "click", "--name", "Refresh", "--exact");
    await browser("wait", ".panel-foot button:enabled");
    assert.equal(await siblingRows(), "0", "refresh keeps the selected branch");
    const earlierWait = `[...document.querySelectorAll('.supervisor-event-heading')].some(node => node.textContent.startsWith('Healthy wait'))`;
    assert.equal(await browser("eval", earlierWait), "false");
    await browser("find", "role", "button", "click", "--name", "Load older events", "--exact");
    await browser("wait", "--fn", earlierWait);
    assert.equal(await siblingRows(), "0", "older history keeps the selected branch");
    await browser("find", "text", "Investigation evidence", "click", "--exact");
    await browser("find", "role", "button", "click", "--name", "Inspect evidence: build-map.txt", "--exact");
    await browser("wait", "--text", retained.excerpt);
    await browser("wait", "--text", "Evidence provenance");
    if (process.env.PI_SUPERVISOR_SCREENSHOTS) await browser("screenshot", join(process.env.PI_SUPERVISOR_SCREENSHOTS, "1173-subject-history.png"), "--full");
    t.diagnostic(JSON.stringify({site:"Supervisor Events after Daemon replacement", subjectId:find.subjectId, eventId:find.id,
      runId:retained.runId, evidenceId:retained.id, reviewId:find.reviewId, replayedReviewCount:interrupted.length,
      siblingRows:0, pages:[first.events.length, second.events.length]}));
  }
});

test("live Supervisor is off in the Console even with saved mode enabled", async t => {
  setSupervisorFlag(t);
  register();
  const {makeEnv, spawnDaemon} = await import("../../pi-better-server/test/helpers.ts");
  const env = makeEnv();
  const {agentDir, source} = await experimentReviewFixture(t, env.agentDir);
  const settingsPath = join(agentDir, "settings.json");
  const settings = JSON.stringify({...JSON.parse(readFileSync(settingsPath, "utf8")),
    piBetterHarness:{supervisorMode:{enabled:true, scenarios:["stall-diagnosis"]}}});
  writeFileSync(settingsPath, settings);
  const {child} = await spawnDaemon(env);
  const exited = once(child, "exit");
  t.after(async () => { child.kill(); await exited; });
  const web = await consoleServer(t, agentDir);
  const origin = new URL(web.url).origin;
  const authorization = `Bearer ${web.token}`;
  const request = body => fetch(origin + "/api", {method:"POST", headers:{origin, authorization, "content-type":"application/json"},
    body:JSON.stringify(body)});

  for (const route of ["/supervisor?review=example", "/supervisor/events", "/supervisor/pending", "/supervisor/settings"]) {
    assert.equal((await fetch(origin + route)).status, 404, route);
  }
  for (const [action, op] of [["supervisor_reviews", "pending"], ["supervisor_reviews", "confirm"],
    ["supervisor_settings", "read"], ["supervisor_settings", "enabled"], ["supervisor_runtime_status"], ["supervisor_catalog", "preferences"]]) {
    const response = await request({action, op, enabled:false});
    assert.equal(response.status, 403, action);
    assert.deepEqual(await response.json(), {error:"Live Supervisor is disabled."});
  }
  assert.equal(readFileSync(settingsPath, "utf8"), settings);

  const profiles = await fetch(origin + "/supervisor/profiles");
  assert.equal(profiles.status, 200);
  assert.doesNotMatch(await profiles.text(), /name="live-supervisor"/);
  const configuration = await request({action:"experiments", op:"configuration", target:"supervisor"});
  const data = await configuration.json();
  assert.equal(configuration.status, 200, data.error);
  assert.ok(data.result.list.some(row => row.id === "balanced"));
  const replay = await request({action:"experiments", op:"source", source});
  assert.equal(replay.status, 200);
  assert.deepEqual((await replay.json()).result.source, source);
  const eventReplay = await request({action:"experiments", op:"source", source:{...source, eventId:"example"}});
  assert.equal(eventReplay.status, 400);
  assert.deepEqual(await eventReplay.json(), {error:"Live Supervisor is disabled."});
  const catalog = await fetch(origin + "/api/role-defaults", {headers:{authorization}});
  assert.equal(catalog.status, 200);
  assert.ok((await catalog.json()).result.roles.some(row => row.id === "role.supervisor"));

  await t.test("browser omits live links and requests", {skip:process.env.PI_CONSOLE_BROWSER_ACCEPTANCE !== "1"}, async t => {
    const browser = consoleBrowser(t, "supervisor-off");
    for (const [route, ready] of [["/sessions", ".sessions-panel"], ["/prompts/edit", '#prompt-experiment[href*="candidate="]'],
      ["/supervisor/profiles", '#content a[href*="target=supervisor"]']]) {
      await browser("open", `${origin}${route}#${web.token}`);
      await browser("wait", ready);
      assert.deepEqual(JSON.parse(await browser("eval", `[...document.querySelectorAll('.rail a[href^="/supervisor"]')].map(a => a.pathname)`)),
        ["/supervisor/profiles"]);
      assert.equal(await browser("get", "count", '.supervisor-count, #content a[href^="/supervisor"]'), "0");
      const actions = JSON.parse(await browser("eval", `(async () => {
        const actions = [], fetchNow = window.fetch;
        window.fetch = (url, options) => { if (url === '/api') actions.push(JSON.parse(options.body).action); return fetchNow(url, options); };
        dispatchEvent(new PageTransitionEvent('pageshow', {persisted:true}));
        document.dispatchEvent(new Event('visibilitychange'));
        await new Promise(resolve => setTimeout(resolve, 0));
        window.fetch = fetchNow;
        return actions;
      })()`));
      assert.ok(actions.every(action => !action.startsWith("supervisor_")), JSON.stringify(actions));
      assert.equal(await browser("eval", `performance.getEntriesByType('resource').filter(entry =>
        entry.name === location.origin + '/api' && entry.responseStatus === 403).length`), "0");
    }
  });
});

test("Supervisor route and module are served by the opted-in local console", async t => {
  setSupervisorFlag(t, "1");
  const web = await consoleServer(t);
  const origin = new URL(web.url).origin;
  for (const [path, type] of [["/supervisor?review=example", "text/html"], ["/supervisor-ui.mjs", "text/javascript"]]) {
    const response = await fetch(origin + path);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), type + "; charset=utf-8");
    assert.match(response.headers.get("content-security-policy"), /script-src 'self'/);
    const body = await response.text();
    if (type === "text/html") assert.match(body, /<meta name="live-supervisor" content="1">/);
  }
  assert.equal((await fetch(origin + "/api", {method:"POST", body:JSON.stringify({action:"supervisor_reviews", op:"list"})})).status, 403);
});

test("Agent Catalog edits bundled, custom and Supervisor default models in the browser", {
  skip:process.env.PI_CONSOLE_BROWSER_ACCEPTANCE !== "1", timeout:60000,
}, async t => {
  register();
  const {makeEnv, spawnDaemon} = await import("../../pi-better-server/test/helpers.ts");
  const env = makeEnv();
  const role = "role.browser-custom", agent = "agent.browser-custom";
  const model = "browser-fixture/choice";
  const previousModel = "unavailable/previous-model-with-a-long-provider-specific-snapshot-identifier";
  const roles = join(env.agentDir, "agents", "roles"), agents = join(env.agentDir, "agents", "agents");
  mkdirSync(roles, {recursive:true});
  mkdirSync(agents, {recursive:true});
  writeFileSync(join(roles, role + ".md"), `---
schema: pi-agent/v1
kind: role
id: ${role}
name: Browser Custom
defaults:
  model: ${previousModel}
  effort: low
---
Custom role instructions.
`);
  writeFileSync(join(agents, agent + ".md"), `---
schema: pi-agent/v1
kind: agent
id: ${agent}
name: Browser Named Agent
roleId: ${role}
---
`);
  writeFileSync(join(env.agentDir, "models.json"), JSON.stringify({providers:{"browser-fixture":{
    baseUrl:"http://127.0.0.1:1", api:"openai-completions", apiKey:"fixture-token", models:[{id:"choice"}],
  }}}));
  const {child} = await spawnDaemon(env);
  const exited = once(child, "exit");
  t.after(async () => { child.kill(); await exited; });
  const web = await consoleServer(t, env.agentDir);
  const browser = consoleBrowser(t, "role-model");
  const pick = async id => {
    const selector = `button[data-name="${id}"]`;
    await browser("wait", selector);
    await browser("click", selector);
  };
  const picker = '.inspector select[name="model"]';
  const save = ".inspector .catalog-defaults button.primary";
  const clickSave = async () => {
    await browser("scrollintoview", save);
    await browser("click", save);
  };
  const waitForCurrent = value => browser("wait", "--fn",
    `document.querySelector(${JSON.stringify(picker)})?.options[0].text === ${JSON.stringify("Keep current · " + value)}`);
  const setModel = async (id, value, effective) => {
    await pick(id);
    await browser("select", picker, value);
    await clickSave();
    await browser("wait", "--text", "Saved default model for " + id + ".");
    await waitForCurrent(effective);
  };
  const roleRequests = async () => Number(await browser("eval", `performance.getEntriesByType('resource')
    .filter(entry => new URL(entry.name).pathname === '/api/role-defaults').length`));
  await browser("set", "viewport", "1280", "900");
  await browser("open", new URL("/catalog#" + web.token, web.url).href);
  await pick(agent);
  assert.equal(await browser("get", "count", picker), "0");
  await pick(role);
  await waitForCurrent(previousModel);
  await browser("set", "viewport", "390", "844");
  assert.equal(await browser("eval", `document.querySelector(${JSON.stringify(picker)}).getBoundingClientRect().right <= innerWidth`), "true");
  await browser("set", "viewport", "1280", "900");
  assert.equal(await browser("get", "count", '.inspector select[name="effort"]'), "0");
  assert.equal(await browser("get", "count", save + ":disabled"), "1");
  await pick("role.supervisor");
  await browser("fill", '#controls input[type="search"]', "browser-custom");
  await pick(role);
  await browser("fill", '#controls input[type="search"]', "");
  assert.equal(await roleRequests(), 0);

  await setModel("role.reviewer", model, model);
  assert.equal(await roleRequests(), 1);
  await setModel(role, model, model);
  await setModel("role.supervisor", model, model);
  await setModel(role, "inherit", "inherited");

  const endpoint = new URL("/api/role-defaults", web.url);
  const authorization = "Bearer " + web.token;
  const {result:{editor}} = await (await fetch(endpoint, {headers:{authorization}})).json();
  const changed = await fetch(endpoint, {method:"PUT", headers:{authorization, origin:endpoint.origin, "content-type":"application/json"},
    body:JSON.stringify({id:"role.reviewer", revision:editor.revision, preferences:{model:null}})});
  assert.equal(changed.status, 200, await changed.text());
  await browser("select", picker, model);
  await clickSave();
  await browser("wait", "--text", "Refresh to load the latest catalog.");
  assert.equal(await browser("get", "value", picker), model);
  await browser("click", "#actions button");
  await setModel(role, model, model);
});

test("Supervisor session scope uses the authenticated agent directory inventory and settings", {timeout:60000}, async t => {
  setSupervisorFlag(t, "1");
  register();
  const {makeEnv, spawnDaemon} = await import("../../pi-better-server/test/helpers.ts");
  const {DaemonClient} = await import("../../pi-better-server/src/client.ts");
  const env = makeEnv();
  const {child, socketPath} = await spawnDaemon(env);
  const exited = once(child, "exit");
  t.after(async () => { child.kill(); await exited; });
  const daemon = await DaemonClient.connect(socketPath, {hello:{runtimeRoot:env.agentDir}});
  t.after(() => daemon.close());
  const create = async name => (await daemon.call({type:"create_session", name, cwd:env.cwd, model:{provider:"fake", modelId:"fake-1"}})).data.sessionId;
  const a = await create("Hosted session A"), b = await create("Hosted session B"), closed = await create("Closed session");
  await daemon.call({type:"close_session", sessionId:closed});
  const web = await consoleServer(t, env.agentDir);
  const origin = new URL(web.url).origin;
  const request = async (op, fields = {}, authorized = true) => {
    const response = await fetch(origin + "/api", {method:"POST", headers:{origin, "content-type":"application/json",
      ...(authorized && {authorization:`Bearer ${web.token}`})}, body:JSON.stringify({action:"supervisor_settings", op, ...fields})});
    return {response, ...(response.status === 403 ? {} : await response.json())};
  };
  const api = async (op, fields) => {
    const {response, result, error} = await request(op, fields);
    assert.ok(response.ok, error);
    return result;
  };
  const state = ({scope, sessionIds, enabled, scenarios}) => ({scope, sessionIds, enabled, scenarios});
  const first = await api("read");
  assert.equal(first.dir, env.agentDir);
  assert.deepEqual(first.sessions, [{sessionId:a, name:"Hosted session A", cwd:env.cwd}, {sessionId:b, name:"Hosted session B", cwd:env.cwd}]);
  assert.deepEqual(state(first.settings), {scope:"all", sessionIds:[], enabled:false, scenarios:[]});
  assert.equal((await request("scope", {scope:"selected", sessionIds:[a]}, false)).response.status, 403);
  const expected = {scope:"selected", sessionIds:[a], enabled:true, scenarios:["stall-diagnosis"]};
  await api("scenario", {id:"stall-diagnosis", selected:true});
  const enabled = await api("enabled", {enabled:true});
  const selected = await api("scope", {scope:"selected", sessionIds:[a]});
  assert.deepEqual(state(selected), expected);
  assert.notEqual(selected.revision, enabled.revision);

  const otherDir = join(env.root, "other-agent");
  mkdirSync(otherDir);
  writeFileSync(join(otherDir, "server-registration-v1.json"), JSON.stringify({version:1, agentDir:otherDir, serverDir:env.serverDir}));
  const other = await startPromptWeb(otherDir);
  t.after(() => other.close());
  const otherOrigin = new URL(other.url).origin;
  const isolated = await fetch(otherOrigin + "/api", {method:"POST", headers:{origin:otherOrigin, authorization:`Bearer ${other.token}`, "content-type":"application/json"},
    body:JSON.stringify({action:"supervisor_settings", op:"read"})});
  const otherState = (await isolated.json()).result;
  assert.equal(isolated.status, 200);
  assert.deepEqual(otherState.sessions, []);
  assert.deepEqual(state(otherState.settings), state(first.settings));

  const invalid = await request("scope", {scope:"all", sessionIds:null});
  assert.equal(invalid.response.status, 400);
  assert.match(invalid.error, /Invalid Supervisor session selection/);
  assert.deepEqual((await api("read")).settings, selected);
  const empty = await api("scope", {scope:"selected", sessionIds:[]});
  assert.deepEqual(state(empty), {...expected, sessionIds:[]});
  assert.notEqual(empty.revision, selected.revision);
  await api("scope", {scope:"all", sessionIds:[]});

  await t.test("browser selects live sessions and removes a saved disconnected session", {
    skip:process.env.PI_CONSOLE_BROWSER_ACCEPTANCE !== "1", timeout:40000,
  }, async t => {
    const {registerLocalSessions} = await import("../lib/local-session-terminal.mjs");
    const localId = "11111111-1111-4111-8111-111111111111";
    const hooks = new Map();
    registerLocalSessions({on:(name, callback) => hooks.set(name, callback)}, env.agentDir);
    hooks.get("session_start")({}, {hasUI:true, mode:"tui", isIdle:() => true, cwd:env.cwd,
      sessionManager:{getSessionId:() => localId, getSessionName:() => "Local session"}});
    t.after(() => hooks.get("session_shutdown")());

    const browser = consoleBrowser(t, "scope");
    const scope = "#supervisor-scope";
    const choice = id => `input[value="${id}"]`;
    const changeScope = async value => {
      await browser("select", scope, value);
      await browser("wait", "--fn", `document.querySelector('${scope}').value === '${value}' && !document.querySelector('${scope}').matches(':disabled')`);
    };
    const check = async (id, selected) => {
      await browser(selected ? "check" : "uncheck", choice(id));
      await browser("wait", "--fn", `!document.querySelector('${scope}').matches(':disabled')`);
    };
    await browser("open", new URL("/supervisor/settings#" + web.token, web.url).href);
    await browser("wait", scope);
    assert.equal(await browser("get", "value", scope), "all");
    assert.equal(await browser("is", "visible", choice(a)), "false");
    await changeScope("selected");
    await browser("wait", "--text", "No sessions selected.");
    await browser("wait", choice(localId));
    assert.equal(await browser("is", "visible", choice(b)), "true");
    assert.equal(await browser("get", "count", choice(closed)), "0");

    await browser("eval", `window.scopeFixture = {form:document.querySelector('.supervisor-trigger-form'),
      neighbor:document.querySelector(${JSON.stringify(choice(b))}), settingsOps:[]};
      const realFetch = window.fetch;
      window.fetch = (url, init) => {
        if (url === '/api' && JSON.parse(init.body).action === 'supervisor_settings') scopeFixture.settingsOps.push(JSON.parse(init.body).op);
        return realFetch(url, init);
      };`);
    await check(a, true);
    assert.deepEqual(state((await api("read")).settings), expected);
    await changeScope("all");
    assert.equal(await browser("is", "visible", choice(a)), "false");
    await changeScope("selected");
    assert.equal(await browser("is", "checked", choice(a)), "true");
    assert.equal(await browser("is", "checked", choice(b)), "false");
    await check(a, false);
    await browser("wait", "--text", "No sessions selected.");
    assert.deepEqual(state((await api("read")).settings), {...expected, sessionIds:[]});

    await check(localId, true);
    hooks.get("session_shutdown")();
    await browser("wait", "--fn", `document.querySelector(${JSON.stringify(choice(localId))})?.closest('.supervisor-setting-row').textContent.includes('Unavailable')`);
    assert.equal(await browser("is", "checked", choice(localId)), "true");
    await check(localId, false);
    await browser("wait", "--text", "No sessions selected.");
    assert.equal(await browser("get", "count", choice(localId)), "0");
    assert.deepEqual(JSON.parse(await browser("eval", `({sameForm:scopeFixture.form === document.querySelector('.supervisor-trigger-form'),
      sameNeighbor:scopeFixture.neighbor === document.querySelector(${JSON.stringify(choice(b))}), ops:scopeFixture.settingsOps})`)),
    {sameForm:true, sameNeighbor:true, ops:Array(6).fill("scope")});

    await browser("set", "viewport", "390", "844");
    assert.equal(await browser("eval", "document.documentElement.scrollWidth === innerWidth"), "true");
    const captures = process.env.PI_SUPERVISOR_SCREENSHOTS;
    if (captures) await browser("screenshot", join(captures, "1131-supervisor-session-scope.png"), "--full");
  });
});

test("Supervisor reviews use authenticated requests and explicit decisions in the browser", {skip:process.env.PI_CONSOLE_BROWSER_ACCEPTANCE !== "1", timeout:90000}, async t => {
  setSupervisorFlag(t, "1");
  const web = await consoleServer(t);
  const triggeredAt = "2026-12-04T10:32:01.000Z";
  const event = {branchAnchor:"branch-entry-7", eventId:"queue-event-2", at:triggeredAt};
  const draft = "Compare the failed jobs before requeueing.\nPost the matching evidence on the PR.";
  const rows = new Map(["original", "edit", "dismiss", "older"].map((id, i) => [id, {
    id, revision:i + 2, evidenceRevision:"snapshot-" + i, workspace:"/work/checkout", repo:"fixtures/project",
    sessionId:i < 3 ? "owner" : "neighbor", triggeredAt, reason:"Review " + id,
    decision:i < 3 ? "pending" : "confirmed", delivery:i < 3 ? null : "stale", readAt:null,
    draft, approvedText:null, timing:null, advice:null,
    evidence:{reference:"https://example.com/queue", note:"<script>fixture</script>"},
    expected:"A matching failed job and tested candidate", receipt:null, attempts:[]
  }]));
  const requests = [], deliveries = [];
  let conflict = true;
  function dispatch(body) {
    if (body.action === "console_status") return {status:"Running", sessions:[
      {sessionId:"owner", name:"Owning session", cwd:"/work/checkout", status:"Running"},
      {sessionId:"neighbor", name:"Other session", cwd:"/work/checkout", status:"Idle"}
    ]};
    if (body.action === "console_frame") return {
      sessionId:body.sessionId, name:body.sessionId, screen:"Fixture console", leaf:"branch-entry-7", updatedAt:triggeredAt,
      ...(body.sessionId === "owner" ? {supervisorEvent:event} : {})
    };
    assert.equal(body.action, "supervisor_reviews");
    requests.push(body);
    if (body.op === "pending") return { pendingCount:[...rows.values()].filter(row => row.decision === "pending").length };
    if (body.op === "event") return body.sessionId === "owner" ? {sessionId:"owner", ...event} : null;
    if (body.op === "list") {
      const reviews = [...rows.values()].filter(row => body.cursor ? row.id === "older" : row.id !== "older")
        .map(({id,revision,evidenceRevision,workspace,repo,sessionId,triggeredAt,reason,decision,delivery,readAt}) =>
          ({id,revision,evidenceRevision,workspace,repo,sessionId,triggeredAt,reason,decision,delivery,readAt}));
      return {reviews, pendingCount:[...rows.values()].filter(row => row.decision === "pending").length, nextCursor:body.cursor ? undefined : "older-page"};
    }
    if (body.op === "missed") {
      assert.deepEqual(body, {action:"supervisor_reviews", op:"missed", sessionId:"owner", ...event});
      return;
    }
    const row = rows.get(body.id);
    assert.ok(row, "request refers to a known review");
    if (body.op === "open") { row.readAt ??= triggeredAt; return row; }
    if (body.op === "confirm" && row.id === "edit" && conflict) {
      conflict = false;
      row.revision++;
      row.evidenceRevision = "snapshot-current";
      throw Error("Review evidence changed.");
    }
    assert.equal(body.expectedRevision, row.revision);
    row.revision++;
    if (body.op === "rate") {
      for (const field of ["timing", "advice"]) if (Object.hasOwn(body, field)) row[field] = body[field];
    } else if (body.op === "confirm") {
      assert.equal(body.evidenceRevision, row.evidenceRevision);
      assert.equal(row.decision, "pending");
      row.decision = "confirmed";
      row.delivery = "pending";
      row.approvedText = body.editedText ?? row.draft;
      deliveries.push([row.sessionId, row.approvedText]);
    } else {
      assert.equal(body.op, "dismiss");
      row.decision = "dismissed";
    }
  }

  let origin;
  const token = "supervisor-browser-fixture";
  const proxy = createServer(async (req, res) => {
    if (req.url === "/api" && req.method === "POST") {
      try {
        assert.equal(req.headers.authorization, "Bearer " + token);
        assert.equal(req.headers.origin, origin);
        assert.equal(req.headers["content-type"], "application/json");
        const body = await Array.fromAsync(req);
        const result = dispatch(JSON.parse(Buffer.concat(body))) ?? null;
        res.writeHead(200, {"content-type":"application/json"}).end(JSON.stringify({result}));
      } catch (error) {
        res.writeHead(400, {"content-type":"application/json"}).end(JSON.stringify({error:error.message}));
      }
    } else {
      const response = await fetch(new URL(req.url, web.url));
      res.writeHead(response.status, Object.fromEntries(response.headers)).end(Buffer.from(await response.arrayBuffer()));
    }
  });
  const ws = new WebSocketServer({server:proxy, path:"/local-viewer"});
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  origin = "http://127.0.0.1:" + proxy.address().port;
  t.after(() => { for (const client of ws.clients) client.terminate(); ws.close(); proxy.closeAllConnections(); proxy.close(); });
  const browser = consoleBrowser(t, "r");
  const click = async label => {
    await browser("wait", "--fn", `[...document.querySelectorAll('button')].some(button => button.textContent === ${JSON.stringify(label)} && !button.matches(':disabled') && button.getClientRects().length)`);
    await browser("find", "role", "button", "click", "--name", label, "--exact");
  };
  const wait = text => browser("wait", "--text", text);
  const open = path => browser("open", origin + path);
  const operations = () => requests.filter(body => !["list", "open", "pending", "event"].includes(body.op));
  const badge = '.rail a[href="/supervisor/pending"] .supervisor-count';
  const confirm = '.supervisor-confirmation button.primary';
  const captures = process.env.PI_SUPERVISOR_SCREENSHOTS;

  await open("/supervisor#" + token);
  await wait("Review original");
  assert.equal(await browser("get", "text", badge), "3");
  assert.equal(await browser("eval", `document.querySelector('${badge}').parentNode.previousElementSibling.pathname`), '"/sessions"');
  assert.deepEqual(operations(), []);
  assert.equal(requests.filter(body => body.op === "open").length, 0);
  if (captures) await browser("screenshot", join(captures, "1046-supervisor-list.png"));

  await browser("click", 'a[href="/supervisor?review=original"]');
  await wait("Original draft");
  assert.equal(rows.get("original").readAt, triggeredAt);
  await browser("click", ".supervisor-record summary");
  assert.equal(await browser("get", "count", 'a[href="https://example.com/queue"]'), "1");
  await wait("<script>fixture</script>");
  if (captures) {
    await browser("eval", "scrollTo(0,0)");
    await browser("screenshot", join(captures, "1046-supervisor-detail.png"), "--full");
  }
  await browser("select", ".supervisor-ratings label:first-of-type select", "right_time");
  await click("Save feedback");
  await wait("Feedback saved.");
  const advice = ".supervisor-ratings label:nth-of-type(2) select";
  await browser("select", advice, "use_as_written");
  await click("Save feedback");
  await wait("Feedback saved.");
  await browser("select", advice, "Unrated");
  await click("Save feedback");
  await wait("Feedback saved.");
  assert.deepEqual(operations().map(({op,expectedRevision,timing,advice}) => ({op,expectedRevision,timing,advice})), [
    {op:"rate", expectedRevision:2, timing:"right_time", advice:undefined},
    {op:"rate", expectedRevision:3, timing:undefined, advice:"use_as_written"},
    {op:"rate", expectedRevision:4, timing:undefined, advice:null}
  ]);
  assert.deepEqual(deliveries, []);
  await click("Confirm & send");
  await click("Cancel");
  assert.equal(operations().length, 3);
  await click("Confirm & send");
  await browser("eval", `document.querySelector('${confirm}').click(); document.querySelector('${confirm}').click()`);
  await wait("Confirmation recorded.");
  assert.deepEqual(deliveries, [["owner", draft]]);
  assert.equal(await browser("get", "text", badge), "2");
  assert.equal(operations().find(body => body.op === "confirm").editedText, undefined);

  await open("/supervisor?review=edit");
  await click("Edit & send");
  const editor = ".supervisor-confirmation textarea";
  if (captures) {
    await browser("set", "viewport", "390", "844");
    await browser("eval", "scrollTo(0,0)");
    await browser("screenshot", join(captures, "1046-supervisor-mobile.png"), "--full");
    assert.equal(await browser("eval", "document.documentElement.scrollWidth === innerWidth"), "true");
  }
  await browser("fill", editor, " ");
  assert.equal(await browser("is", "enabled", confirm), "false");
  const edited = "Read the last failed worker log before changing the queue.\nVerify on the same PR head.";
  await browser("fill", editor, edited);
  await click("Send to session");
  await wait("Review evidence changed.");
  assert.equal(await browser("get", "value", editor), edited);
  assert.equal(await browser("is", "enabled", confirm), "false");
  await click("Refresh");
  await click("Edit & send");
  await browser("fill", editor, edited);
  await click("Send to session");
  await wait("Approved text");
  assert.equal(rows.get("edit").draft, draft);
  assert.deepEqual(deliveries, [["owner", draft], ["owner", edited]]);

  await open("/supervisor?review=dismiss");
  await click("Dismiss");
  await click("Cancel");
  assert.equal(rows.get("dismiss").decision, "pending");
  await click("Dismiss");
  await click("Dismiss review");
  await wait("Review dismissed.");
  assert.equal(await browser("get", "text", badge), "0");
  assert.equal(deliveries.length, 2);

  await open("/sessions");
  await browser("wait", '#session-owner + a[href="/supervisor?review=original"]');
  await browser("wait", '#session-neighbor + a[href="/supervisor?sessionId=neighbor"]');
  const before = requests.filter(body => body.op === "list").length;
  await browser("check", ".check-filter input");
  await browser("uncheck", ".check-filter input");
  assert.equal(requests.filter(body => body.op === "list").length, before);
  await browser("click", "#session-neighbor + a");
  await click("Load more");
  await wait("Review older");
  assert.equal(requests.findLast(body => body.op === "list").cursor, "older-page");
  await browser("click", 'a[href="/supervisor?review=older"]');
  await wait("Stale");
  assert.equal(await browser("get", "count", ".supervisor-decisions button"), "0");

  await open("/sessions/neighbor");
  await wait("Fixture console");
  assert.equal(await browser("get", "count", ".supervisor-session button"), "0");
  await open("/sessions/owner");
  await click("Should have notified here");
  await click("Cancel");
  assert.equal(operations().filter(body => body.op === "missed").length, 0);
  await click("Should have notified here");
  await click("Record missed trigger");
  await wait("Missed trigger recorded.");
  assert.equal(operations().filter(body => body.op === "missed").length, 1);
  assert.equal(deliveries.length, 2);
});

test("late Supervisor event actions leave the newly selected filter and cursor intact", {
  skip:process.env.PI_CONSOLE_BROWSER_ACCEPTANCE !== "1", timeout:30000,
}, async t => {
  setSupervisorFlag(t, "1");
  const web = await consoleServer(t);
  const browser = consoleBrowser(t, "f");
  await browser("open", new URL("/supervisor/events#" + web.token, web.url).href);
  for (const [label, op, update] of [
    ["Report missed trigger", "event-missed", {missedId:"report"}],
    ["Request review", "event-review", {requested:true}],
  ]) {
    const result = JSON.parse(await browser("eval", `(async () => {
      const {mountSupervisorEvents} = await import('/supervisor-ui.mjs');
      history.replaceState(null, '', '?sessionId=A');
      const [content, actions, status] = Array.from({length:3}, () => document.createElement('div'));
      const fixture = document.createElement('section');
      fixture.append(content, actions, status);
      document.body.append(fixture);
      const row = {id:'event-A', sequence:1, workspace:'/workspace', sessionId:'A', trigger:'healthy-wait',
        at:1, gate:{source:'Rule', result:'skip', reason:'Waiting'}};
      const response = Promise.withResolvers();
      let action, refresh;
      const request = async (op, fields) => {
        if (op !== 'events') { action = {op, fields}; return response.promise; }
        if (fields.after !== undefined) refresh = fields;
        return fields.sessionId === 'A' ? {cursor:10, events:[row]} : {cursor:20, events:[]};
      };
      const flush = () => new Promise(resolve => setTimeout(resolve, 0));
      mountSupervisorEvents({request, content, actions, status});
      await flush();
      content.querySelector('summary').click();
      [...content.querySelectorAll('button')].find(button => button.textContent === ${JSON.stringify(label)}).click();
      content.querySelectorAll('form input')[1].value = 'B';
      content.querySelector('form').requestSubmit();
      await flush();
      response.resolve({...row, ...${JSON.stringify(update)}});
      await flush();
      actions.querySelector('button').click();
      await flush();
      const result = {action, refresh, filter:location.search, rows:content.querySelectorAll('.supervisor-event').length, notice:status.textContent};
      fixture.remove();
      return result;
    })()`));
    assert.deepEqual(result, {
      action:{op, fields:{workspace:"/workspace", sessionId:"A", eventId:"event-A"}},
      refresh:{sessionId:"B", includeSubject:true, after:20}, filter:"?sessionId=B", rows:0, notice:"",
    }, label);
  }
});

test("headless owners configure Supervisor and review owner-scoped Events and Pending", {
  skip:process.env.PI_CONSOLE_BROWSER_ACCEPTANCE !== "1", timeout:120000,
}, async t => {
  setSupervisorFlag(t, "1");
  register();
  const { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } = await import("@earendil-works/pi-coding-agent");
  const { createAssistantMessageEventStream, InMemoryCredentialStore } = await import("@earendil-works/pi-ai");
  const { openSupervisorClient } = await import("pi-better-subagents/supervisor-client.mjs");
  const { installSupervisor } = await import("../extensions/supervisor/index.ts");
  const { default: background } = await import("../../pi-better-background-tasks/src/index.ts");
  const { observedProfile } = await import("../../pi-better-background-tasks/src/shared-runtime-profile.ts");
  const { OUTCOME_ENTRY } = await import("../extensions/task-context/outcome-state.ts");
  const { captureDeliveryWatch, consumeDeliveryWatchTerminal } = await import("../../pi-better-server/src/runtime/delivery-drift-intake.ts");
  const { waitFor } = await import("../../pi-better-server/test/helpers.ts");
  const { openStore } = await import("../../operation-coordinator/src/store.ts");
  const { Type } = await import("typebox");
  const root = realpathSync(mkdtempSync(join(tmpdir(), "sv-")));
  const ownerDir = join(root, "owner"), otherDir = join(root, "other");
  for (const agentDir of [ownerDir, otherDir]) mkdirSync(agentDir);
  // Use only test-owned directories, including on hosts with a deep TMPDIR.
  const socketRoot = Buffer.byteLength(join(root, "s", "pi-server.sock")) <= 103 ? root : process.cwd();
  const serverDir = [..."suvwxyz0123456789"].map(name => join(socketRoot, name)).find(path => {
    try { mkdirSync(path); return true; }
    catch (error) { if (error.code !== "EEXIST") throw error; return false; }
  });
  assert.ok(serverDir, "a private daemon socket directory is available");
  writeFileSync(join(ownerDir, "server-registration-v1.json"), JSON.stringify({version:1, agentDir:ownerDir, serverDir}));
  writeFileSync(join(ownerDir, "models.json"), JSON.stringify({providers:{"fixture-diagnosis":{
    baseUrl:"http://127.0.0.1:1", api:"openai-completions", apiKey:"fixture-token", models:[{id:"fixture-model"}],
  }}}));
  // The foreground registry serves legacy Outcome diagnoses. The Daemon's investigation has its own Pi process.
  writeFileSync(join(ownerDir, "settings.json"), JSON.stringify({piBetterHarness:{subagents:{providerExtensions:{
    "fixture-diagnosis": new URL("./fixtures/supervisor-inventory-model.ts", import.meta.url).pathname,
  }}}}));
  const oldDir = process.env.PI_CODING_AGENT_DIR;
  const oldStall = process.env.PI_BETTER_STALL_MS;
  const oldWake = process.env.PI_BETTER_GOAL_DISABLE_WAKE;
  process.env.PI_CODING_AGENT_DIR = ownerDir;
  process.env.PI_BETTER_STALL_MS = "1";
  const releaseWait = join(root, "release-wait");
  const droppedReceipt = join(root, "dropped-receipt");
  const sessions = [], clients = [];
  let daemon;
  async function stopRuntime() {
    for (const client of clients.splice(0)) client.close();
    for (const session of sessions.splice(0)) {
      await session.extensionRunner.emit({type:"session_shutdown", reason:"quit"});
      session.dispose();
    }
    if (daemon && daemon.exitCode === null && daemon.signalCode === null) {
      const exit = once(daemon, "exit");
      daemon.send("stop");
      const timeout = setTimeout(() => daemon.kill("SIGKILL"), 4000);
      try { await exit; } finally { clearTimeout(timeout); }
    }
  }
  t.after(async () => {
    writeFileSync(releaseWait, "release");
    try { await stopRuntime(); }
    finally {
      if (oldDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = oldDir;
      if (oldStall === undefined) delete process.env.PI_BETTER_STALL_MS;
      else process.env.PI_BETTER_STALL_MS = oldStall;
      if (oldWake === undefined) delete process.env.PI_BETTER_GOAL_DISABLE_WAKE;
      else process.env.PI_BETTER_GOAL_DISABLE_WAKE = oldWake;
      rmSync(serverDir, {recursive:true, force:true});
      rmSync(root, {recursive:true, force:true});
    }
  });
  async function startRuntime() {
    const env = {...process.env, PI_CODING_AGENT_DIR:ownerDir, PI_SERVER_DIR:serverDir, PI_TEST_SUPERVISOR_LOST_RECEIPT:droppedReceipt};
    delete env.PI_SERVER_ACTIVATION_ID;
    delete env.PI_SERVER_RUNTIME_MANIFEST;
    delete env.PI_SERVER_GUARDIAN_REBIND;
    daemon = fork(new URL("../../pi-better-server/test/support/work-daemon.ts", import.meta.url), [], {
      execArgv:["--import", "tsx"], env, stdio:["ignore", "ignore", "inherit", "ipc"],
    });
    await Promise.race([once(daemon, "message"), once(daemon, "exit").then(([code, signal]) => { throw Error(`Supervisor daemon exited before ready (${code ?? signal})`); })]);
  }
  let diagnosisCalls = 0, classifierCalls = 0, handoffDiagnoses = 0, handoffClassifications = 0, answerAdvice = true, decision = "skip", deferred;
  let steeringFixture;
  const classifierModel = { provider:"fixture-classifier", id:"gate" };
  async function headless(agentDir, sessionManager = SessionManager.inMemory(root), withBackground = false, executionReply) {
    const settingsManager = SettingsManager.inMemory({});
    let extension;
    const cost = {input:0, output:0, cacheRead:0, cacheWrite:0};
    const modelRuntime = await ModelRuntime.create({credentials:new InMemoryCredentialStore(), refreshOnCreate:false,
      modelsPath:join(agentDir, "models.json"), modelsStorePath:join(agentDir, "models-store.json")});
    modelRuntime.registerProvider("fixture-diagnosis", {api:"openai-completions", baseUrl:"https://example.invalid", apiKey:"fixture-token",
      models:[{id:"fixture-model", name:"Fixture", input:["text"], reasoning:false, contextWindow:128000, maxTokens:1024, cost}],
      streamSimple(model, context) {
        if (JSON.stringify(context).includes("The owner repeated an identical read")) diagnosisCalls++;
        const stream = createAssistantMessageEventStream();
        const handoff = JSON.stringify(context).includes("Classify a terminal report about an unfinished Outcome.");
        if (handoff) handoffDiagnoses++;
        const prompt = JSON.stringify(context.messages.at(-1));
        const answer = handoff ? {disposition:"unverified blocker or premature delegation"} :
          prompt.includes("1175 scope fixture") ? { advice:"Keep the build check scoped to the owner.", evidence:["step:unrelated"], expected:"The unrelated step is removed.", steps:["unrelated"] } :
          answerAdvice ? {advice:"Inspect the build state.", evidence:["observation"], expected:"See a new stage.", steps:[]} : {advice:null};
        const fixtureTurn = steeringFixture && steeringFixture.manager === sessionManager &&
          JSON.stringify(context.messages.at(-1)).includes("Run the foreground fixture tool.");
        const content = fixtureTurn ? [{type:"toolCall", id:"supervisor-live-fixture", name:"supervisor_live_fixture", arguments:{}}] :
          !handoff && executionReply ? executionReply(context.messages) : [{type:"text", text:JSON.stringify(answer)}];
        const stopReason = content.some(block => block.type === "toolCall") ? "toolUse" : "stop";
        const message = {role:"assistant", api:model.api, provider:model.provider, model:model.id, stopReason, timestamp:Date.now(),
          content, usage:{...cost, totalTokens:0, cost:{...cost, total:0}}};
        stream.push({type:"done", reason:stopReason, message});
        stream.end(message);
        return stream;
      },
    });
    const resourceLoader = new DefaultResourceLoader({cwd:root, agentDir, settingsManager,
      noExtensions:true, noSkills:true, noContextFiles:true, noPromptTemplates:true, noThemes:true,
      extensionFactories:[...(withBackground ? [background] : []), pi => {
        extension = pi;
        installSupervisor(pi, openSupervisorClient);
        if (!withBackground) return;
        pi.registerTool({ name:"supervisor_live_fixture", label:"Fixture tool", description:"Hold a foreground tool open", parameters:Type.Object({}),
          async execute() {
            steeringFixture.toolStarted.resolve();
            await steeringFixture.toolRelease.promise;
            return { content:[{type:"text", text:"Fixture tool finished."}], details:{} };
          },
        });
        pi.on("message_end", ({ message }) => {
          if (steeringFixture && message.role === "custom" && message.details?.deliveryId === steeringFixture.deliveryId) {
            steeringFixture.writeStarted.resolve();
            return steeringFixture.writeRelease.promise;
          }
        });
      }],
    });
    await resourceLoader.reload();
    settingsManager.setProjectTrusted(true);
    const {session} = await createAgentSession({cwd:root, agentDir, settingsManager, resourceLoader, sessionManager, modelRuntime,
      model:modelRuntime.getModel("fixture-diagnosis", "fixture-model")});
    await session.bindExtensions({mode:"print", onError:error => { throw Error(error.stack ?? error.error); }});
    sessions.push(session);
    const ctx = session.extensionRunner.createContext();
    assert.equal(ctx.hasUI, false);
    // The locked test SDK predates classifiers. Supply the optional registry API at the provider boundary.
    ctx.modelRegistry.findOfType = (type, provider, id) => type === "classifier" && provider === classifierModel.provider && id === classifierModel.id ? classifierModel : undefined;
    ctx.modelRegistry.classify = async (model, {state}) => {
      assert.equal(model, classifierModel);
      assert.ok(["tool-outcome", "blocker-handoff"].includes(state.trigger));
      if (state.trigger === "blocker-handoff") handoffClassifications++;
      else classifierCalls++;
      if (deferred) { deferred.started.resolve(); await deferred.answer.promise; }
      if (decision === "timeout") return {stopReason:"error", errorMessage:"Request timed out"};
      return {...model, model:model.id, stopReason:"stop", answers:{gate:{type:"choice", choice:decision}}};
    };
    return {
      manager: sessionManager,
      session,
      activeTools: () => extension.getActiveTools(),
      async tool(name, input) {
        const tool = session.extensionRunner.getToolDefinition(name);
        assert.ok(tool, name);
        const result = await tool.execute(`${name}-test`, input, undefined, undefined, ctx);
        await this.result(name, input, result);
        return result;
      },
      result(toolName, input, result) {
        return session.extensionRunner.emitToolResult({type:"tool_result", toolName, toolCallId:`${toolName}-test`, input, isError:false, ...result});
      },
      lifecycle(type) { return session.extensionRunner.emit({type, messages:[]}); },
      boundary() { return session.extensionRunner.emit({type:"agent_settled", messages:[]}); },
      async review() {
        const tool = session.extensionRunner.getToolDefinition("supervisor_review");
        return (await tool.execute("inspect", {scenario:"scope-review"}, undefined, undefined, ctx)).content[0].text;
      },
      async connect() {
        const client = await openSupervisorClient(extension, ctx, AbortSignal.timeout(5000));
        clients.push(client);
        return client;
      },
    };
  }

  await startRuntime();
  // Use the normal session directory so the investigator's Pi CLI does not migrate live transcripts.
  const manager = SessionManager.create(root);
  const seed = { input:0, output:0, cacheRead:0, cacheWrite:0 };
  const persist = manager => manager.appendMessage({role:"assistant", api:"openai-completions", provider:"fixture-diagnosis", model:"fixture-model",
    stopReason:"stop", timestamp:Date.now(), content:[{type:"text", text:"Prepared fixture."}], usage:{...seed, totalTokens:0, cost:{...seed,total:0}}});
  persist(manager);
  const criterion = "Observe the build for the tracked candidate";
  const outcome = manager.appendCustomEntry(OUTCOME_ENTRY, {version:1, outcome:{objective:"Check the build", doneWhen:[criterion], status:"active"}});
  manager.appendCustomEntry("fixture-branch", {});
  const sessionFile = manager.getSessionFile();
  assert.ok(sessionFile);
  const owner = await headless(ownerDir, manager, true);
  const {registerLocalSessions} = await import("../lib/local-session-terminal.mjs");
  const localHooks = new Map();
  registerLocalSessions({on:(name, callback) => localHooks.set(name, callback)}, ownerDir);
  localHooks.get("session_start")({}, {hasUI:true, mode:"tui", isIdle:() => true, cwd:root, sessionManager:manager});
  t.after(() => localHooks.get("session_shutdown")());
  const peerManager = SessionManager.create(root);
  persist(peerManager);
  peerManager.appendCustomEntry(OUTCOME_ENTRY, {version:1, outcome:{objective:"Check the same build", status:"active"}});
  peerManager.appendCustomEntry("fixture-branch", {});
  const peer = await headless(ownerDir, peerManager);
  const ownerClient = await owner.connect(), peerClient = await peer.connect();
  const web = await consoleServer(t, ownerDir), other = await consoleServer(t, otherDir);
  const api = async (op, fields = {}) => {
    const origin = new URL(web.url).origin;
    const response = await fetch(new URL("/api", origin), {method:"POST", headers:{origin, authorization:`Bearer ${web.token}`, "content-type":"application/json"},
      body:JSON.stringify({action:"supervisor_reviews", op, ...fields})});
    const body = await response.json();
    assert.ok(response.ok, body.error);
    return body.result;
  };
  const browser = consoleBrowser(t, "s");
  const open = (web, path) => browser("open", new URL(path + "#" + web.token, web.url).href);
  const checked = selector => browser("is", "checked", selector);
  const mode = '[role="switch"]';
  const enabled = async value => browser("wait", "--fn", `document.querySelector('[role="switch"]')?.checked === ${value} && !document.querySelector('[role="switch"]').disabled`);
  const saved = id => browser("wait", "--fn", `document.getElementById(${JSON.stringify(id)}).checked && !document.querySelector('fieldset.supervisor-scenario-controls').disabled`);
  const gateForm = ".supervisor-trigger-form";
  const navigate = async (path, ready) => {
    const link = `a[href="${path}"]`;
    await browser("wait", link);
    await browser("click", link);
    await browser("wait", ready);
  };
  const settingsLink = () => navigate("/supervisor/settings", gateForm);
  const eventsLink = () => navigate("/supervisor/events", ".supervisor-filters");
  const gatePill = async label => {
    const predicate = `[...document.querySelectorAll('.supervisor-event-heading .pill')].some(node => node.textContent === ${JSON.stringify(label)})`;
    await browser("wait", "--fn", predicate, "--timeout", "8000").catch(async error => {
      t.diagnostic(await browser("snapshot"));
      t.diagnostic(await browser("errors"));
      throw error;
    });
  };
  const saveGate = async (mode, model) => {
    await browser("wait", `${gateForm} select`);
    await browser("select", `${gateForm} select`, mode);
    if (model !== undefined) await browser("fill", `${gateForm} input[maxlength]`, model);
    await browser("find", "role", "button", "click", "--name", "Save trigger settings", "--exact");
    await browser("wait", "--text", "Trigger settings saved.");
  };

  await open(web, "/server");
  await browser("find", "role", "link", "click", "--name", "Supervisor Settings", "--exact");
  await enabled(false);
  assert.match(await peer.review(), /scenario is disabled/);
  await browser("wait", "--text", "Connected");
  await browser("wait", "--text", "No classifier model configured");
  assert.equal(await browser("get", "value", `${gateForm} select`), "Auto");
  const scenarioInputs = ["ci-observation", "stall-diagnosis", "scope-review", "shared-fault", "shared-decisions", "commitment-followup", "delivery-drift", "unverified-handoff", "outcome-recovery"];
  for (const scenario of scenarioInputs) {
    const id = "supervisor-" + scenario;
    assert.equal(await checked("#" + id), "false");
    await browser("check", "#" + id);
    await saved(id);
  }
  await browser("click", mode);
  await enabled(true);
  assert.match(await owner.review(), /No completed review/);
  assert.match(await peer.review(), /No completed review/);

  const proposal = {reference:"build-observer-42", operation:"Restart observer", host:"build-host.example", resource:"observer-42", effect:"Interrupt the fixture observer once"};
  const ownerAnswer = owner.tool("supervisor_request_decision", proposal);
  const peerAnswer = peer.tool("supervisor_request_decision", proposal);
  // Retain any early failure until the browser has had a chance to inspect Pending.
  ownerAnswer.catch(() => {});
  peerAnswer.catch(() => {});
  await waitFor("both owners joined one authorization", async () => {
    const {authorizations} = await api("pending-list");
    return authorizations.length === 1 && authorizations[0].owners.length === 2;
  });
  await browser("find", "role", "link", "click", "--name", "Supervisor Pending");
  const showAuthorization = async () => {
    await browser("wait", "--text", "Authorize an operation · Restart observer");
    await browser("find", "text", "Authorize an operation · Restart observer", "click", "--exact");
    for (const value of [...Object.values(proposal), root, manager.getSessionId(), peerManager.getSessionId(), "Decision expires"]) {
      await browser("wait", "--text", value);
    }
  };
  await showAuthorization();
  const captures1085 = process.env.PI_SUPERVISOR_SCREENSHOTS;
  if (captures1085) await browser("screenshot", join(captures1085, "1085-pending-authorization.png"), "--full");
  await browser("set", "viewport", "390", "844");
  assert.equal(await browser("eval", "document.documentElement.scrollWidth === innerWidth"), "true");
  if (captures1085) await browser("screenshot", join(captures1085, "1085-pending-authorization-mobile.png"), "--full");
  await browser("set", "viewport", "1280", "900");
  const clickAuthorization = `Array.from(document.querySelectorAll('button')).find(button => button.textContent === 'Authorize exact operation').click()`;
  await browser("eval", `window.authorizationRace = new BroadcastChannel('authorization-race'); authorizationRace.onmessage = () => ${clickAuthorization}`);
  await browser("tab", "new", "--label", "authorization-race", new URL("/supervisor/pending#" + web.token, web.url).href);
  await showAuthorization();
  await browser("eval", `new BroadcastChannel('authorization-race').postMessage(true); ${clickAuthorization}`);
  const authorizationResult = async () => {
    await browser("wait", "--fn", `/Operation authorized|already answered or expired/.test(document.getElementById('notice').textContent)`);
    return browser("get", "text", "#notice");
  };
  const secondResult = await authorizationResult();
  await browser("tab", "close", "authorization-race");
  const firstResult = await authorizationResult();
  assert.equal([firstResult, secondResult].filter(result => result === "Operation authorized.").length, 1);
  assert.equal((await ownerAnswer).details.status, "approved");
  assert.equal((await peerAnswer).details.status, "approved");
  for (const session of [manager, peerManager]) {
    assert.equal(session.getEntries().filter(entry => entry.customType === "pi-better-harness:supervisor-decision" && entry.data.status === "approved").length, 1);
  }
  assert.equal((await ownerClient.decision("decision-query", {...proposal, resource:"observer-43"})).status, "missing");

  assert.equal((await observedProfile(ownerDir)?.start())?.managed.status, "available");
  const task = await owner.tool("bg_task_spawn", {shell:false, callback:false, timeout_seconds:45,
    argv:[process.execPath, "-e", `const t=setInterval(()=>{if(require('node:fs').existsSync(${JSON.stringify(releaseWait)}))clearInterval(t)},50)`]});
  assert.ok(task.details?.id, JSON.stringify(task));
  const waitResult = await owner.tool("wait_for_operations", {task_ids:[task.details.id], continuation_note:"Inspect the completed build."});
  assert.equal(waitResult.details?.phase, "waiting", JSON.stringify(waitResult));
  assert.equal(waitResult.details.ownerKind, "parent-session", JSON.stringify(waitResult.details));
  const scope = {workspace:root, sessionId:manager.getSessionId()};
  let observed;
  for (let i = 0; i < 30; i++) {
    observed = await api("events", {...scope, trigger:"healthy-wait"});
    if (observed.events.length) break;
    await delay(100);
  }
  assert.equal(observed.events[0]?.gate.result, "skip", JSON.stringify(observed));
  const waitAt = observed.events[0].at;
  const steering = session => session.getEntries().filter(entry => entry.customType === "pi-better-harness:supervisor-delivery");
  await browser("find", "role", "link", "click", "--name", "Supervisor Events", "--exact");
  await browser("wait", "--text", "Rule Skip").catch(async error => {
    t.diagnostic(await browser("snapshot"));
    t.diagnostic(await browser("errors"));
    throw error;
  });
  await browser("click", ".supervisor-event-heading");
  await browser("wait", "--text", "A registered wait accounts for the lack of progress.");
  assert.equal(diagnosisCalls, 0);
  assert.deepEqual(steering(SessionManager.open(sessionFile)), []);
  await browser("find", "role", "button", "click", "--name", "Report missed trigger", "--exact");
  await browser("wait", "--text", "Missed trigger recorded.");
  writeFileSync(releaseWait, "release");
  await settingsLink();
  await saveGate("Auto", "fixture-classifier/gate");
  const errorResult = tool => owner.result(tool, {}, {isError:true, content:[{type:"text", text:"Unshared raw fixture output"}]});
  const gateRow = async (source, result, toolName) => {
    let row;
    await waitFor(`${source} ${result} is journaled`, async () => {
      row = (await api("events", {...scope, trigger:"tool-outcome"})).events[0];
      return row?.gate.source === source && row.gate.result === result && row.evidence.startsWith(`${toolName} `);
    });
    return row;
  };
  await errorResult("fixture_skip");
  const skipped = await gateRow("fixture-classifier/gate", "skip", "fixture_skip");
  assert.equal(skipped.reviewId, null);
  assert.equal(skipped.diagnosis, null);
  assert.equal(classifierCalls, 1);
  assert.equal(diagnosisCalls, 0);
  assert.equal((await api("pending-list")).pendingCount, 0);
  await eventsLink();
  await gatePill("fixture-classifier/gate Skip");
  await browser("click", ".supervisor-rows > li:first-child .supervisor-event-heading");
  await browser("wait", "--text", "No diagnosis requested");
  if (process.env.PI_SUPERVISOR_SCREENSHOTS) await browser("screenshot", join(process.env.PI_SUPERVISOR_SCREENSHOTS, "1086-classifier-skip.png"), "--full");
  decision = "timeout";
  await errorResult("fixture_timeout");
  assert.equal((await gateRow("Rule", "skip", "fixture_timeout")).gate.failure, "Classifier timed out");
  await browser("wait", "--text", "Rule Skip");
  await browser("wait", "--fn", `document.querySelector('.supervisor-rows > li:first-child .supervisor-event-heading')?.textContent.includes('Rule Skip')`);
  await browser("click", ".supervisor-rows > li:first-child .supervisor-event-heading");
  await browser("wait", "--text", "Classifier timed out");
  await browser("wait", "--text", "Open until");
  assert.equal(classifierCalls, 2);
  await errorResult("fixture_open_circuit");
  const opened = await gateRow("Rule", "skip", "fixture_open_circuit");
  assert.equal(opened.gate.failure, "Classifier circuit open");
  assert.equal(classifierCalls, 2);
  await settingsLink();
  await saveGate("Decision", "fixture-classifier/unknown");
  await errorResult("fixture_decision");
  assert.equal((await gateRow("fixture-classifier/unknown", "failure", "fixture_decision")).reviewId, null);
  await eventsLink();
  await gatePill("fixture-classifier/unknown Failure");
  await settingsLink();
  await saveGate("Rule");
  await errorResult("fixture_rule");
  const rule = await gateRow("Rule", "skip", "fixture_rule");
  assert.equal(rule.gate.mode, "Rule");
  assert.equal(classifierCalls, 2);
  await eventsLink();
  await gatePill("Rule Skip");
  await settingsLink();
  await enabled(true);

  const changeTriggers = async gate => {
    const origin = new URL(web.url).origin;
    const response = await fetch(new URL("/api", origin), {method:"POST", headers:{origin, authorization:`Bearer ${web.token}`, "content-type":"application/json"},
      body:JSON.stringify({action:"supervisor_settings", op:"gate", gate})});
    assert.equal(response.ok, true, JSON.stringify(await response.json()));
  };
  const ruleSettings = {mode:"Rule", classifier:"", cooldownSeconds:45, conditions:["repeated-read", "commit-change", "tool-error", "no-progress"]};
  const git = (...args) => execFileSync("git", args, {cwd:root, encoding:"utf8"}).trim();
  git("init", "--template=", "-q");
  const commit = message => {
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "commit", "--no-verify", "--allow-empty", "-qm", message);
    return git("rev-parse", "HEAD");
  };
  const previous = commit("Initial fixture");
  await changeTriggers({...ruleSettings, conditions:["commit-change"]});
  await owner.lifecycle("agent_start");
  const next = commit("Owner progress");
  await owner.lifecycle("agent_settled");
  await waitFor("Git progress is journaled", async () => (await api("events", {...scope, trigger:"commit-change"})).events[0]?.evidence === `Workspace HEAD changed from ${previous} to ${next}.`);
  await errorResult("excluded_error");
  assert.equal((await api("events", {...scope, trigger:"tool-outcome"})).events.some(row => row.evidence.includes("excluded_error")), false);

  await changeTriggers({...ruleSettings, conditions:["no-progress"]});
  await owner.lifecycle("agent_start");
  await waitFor("the owner deadline is journaled", async () => (await api("events", {...scope, trigger:"no-progress"})).events[0]?.diagnosis === "Diagnosis unavailable");
  await owner.lifecycle("agent_settled");
  manager.appendCustomEntry("fixture-deadline-next-turn", {});
  await owner.lifecycle("agent_start");
  await waitFor("the next deadline is suppressed by the review cooldown", async () => (await api("events", {...scope, trigger:"no-progress"})).events[0]?.gate.reason.includes("review cooldown"));
  await owner.lifecycle("agent_settled");

  // A second observation is suppressed during classification. Progress then supersedes the delayed answer.
  // The earlier timeout deliberately opened the original model's circuit; use a different configured entry.
  classifierModel.id = "gate-after-timeout";
  await changeTriggers({...ruleSettings, mode:"Decision", classifier:"fixture-classifier/gate-after-timeout", conditions:["tool-error"]});
  decision = "review";
  deferred = {started:Promise.withResolvers(), answer:Promise.withResolvers()};
  await errorResult("fixture_stale");
  await deferred.started.promise;
  await errorResult("fixture_busy");
  await waitFor("concurrent observation is suppressed", async () => (await api("events", {...scope, trigger:"tool-outcome", result:"suppressed"})).events.some(row => row.evidence.includes("fixture_busy") && /analysis is running/.test(row.gate.reason)));
  await owner.result("edit", {}, {content:[{type:"text", text:"Edited"}]});
  deferred.answer.resolve();
  deferred = undefined;
  await waitFor("changed evidence suppresses the delayed answer", async () => (await api("events", {...scope, trigger:"tool-outcome", result:"suppressed"})).events.some(row => row.evidence.includes("fixture_stale") && /Evidence or settings changed/.test(row.gate.reason)));
  assert.equal((await api("pending-list")).pendingCount, 0);

  await changeTriggers({...ruleSettings, conditions:["tool-error", "tool-success"]});
  const peerManagers = [peerManager];
  const assistant = (manager, content, stopReason = "stop") => manager.appendMessage({role:"assistant", api:"openai-completions",
    provider:"fixture-diagnosis", model:"fixture-model", stopReason, timestamp:Date.now(), content, usage:{...seed, totalTokens:0, cost:{...seed,total:0}}});
  const say = (manager, text) => assistant(manager, [{type:"text", text}]);
  const user = (manager, content) => manager.appendMessage({role:"user", content, timestamp:Date.now()});
  const toolMessage = (manager, toolName, toolCallId, text, isError = false) => manager.appendMessage({role:"toolResult", toolName, toolCallId,
    timestamp:Date.now(), isError, content:[{type:"text", text}]});
  const perfManager = SessionManager.create(root);
  persist(perfManager);
  perfManager.appendCustomEntry(OUTCOME_ENTRY, {version:1, outcome:{objective:"Run a local check", status:"active"}});
  const perfOwner = await headless(ownerDir, perfManager);
  const perfReads = t.mock.method(perfManager, "getBranch").mock;
  const ownerReads = t.mock.method(manager, "getBranch").mock;
  const peerReads = [];
  for (const count of [1, 16]) {
    while (peerManagers.length < count) {
      const neighbor = SessionManager.create(root);
      persist(neighbor);
      neighbor.appendCustomEntry("fixture-branch", {});
      await headless(ownerDir, neighbor);
      peerManagers.push(neighbor);
    }
    while (peerReads.length < count) {
      const neighbor = peerManagers[peerReads.length];
      await waitFor("unrelated owner attached", async () => (await api("events", {workspace:root, sessionId:neighbor.getSessionId()})).coverage === "Owning Pi connected.");
      peerReads.push(t.mock.method(neighbor, "getBranch").mock);
    }
    const cursor = (await api("events", {...scope, trigger:"tool-outcome"})).cursor;
    const priorOwnerReads = ownerReads.callCount(), priorClassifierCalls = classifierCalls;
    const priorPeerReads = peerReads.map(mock => mock.callCount());
    await owner.result(`fixture_scope_${count}`, {}, {content:[{type:"text", text:"No raw content in Events"}]});
    await waitFor("one scoped change", async () => (await api("events", {...scope, trigger:"tool-outcome", after:cursor})).events.length === 1);
    const changed = (await api("events", {...scope, trigger:"tool-outcome", after:cursor})).events;
    assert.deepEqual(changed.map(row => row.evidence), [`fixture_scope_${count} completed successfully.`]);
    assert.equal(ownerReads.callCount() - priorOwnerReads, 3);
    assert.deepEqual(peerReads.map((mock, i) => mock.callCount() - priorPeerReads[i]), Array(count).fill(0));
    assert.equal(classifierCalls - priorClassifierCalls, 0);
    t.diagnostic(`${count} unrelated attached owners: 3 owner branch reads, 0 unrelated branch reads, 1 scoped cursor row, 0 classifier requests`);
    const handoffScope = {...scope, sessionId:perfManager.getSessionId(), trigger:"blocker-handoff"};
    await waitFor("benchmark owner attached", async () => (await api("events", handoffScope)).coverage === "Owning Pi connected.");
    const handoffCursor = (await api("events", handoffScope)).cursor;
    user(perfManager, "Carry out the acceptance checks.");
    say(perfManager, "I am blocked. An operator must take over.");
    const handoffReads = perfReads.callCount(), handoffPeers = peerReads.map(mock => mock.callCount());
    await perfOwner.boundary();
    const changes = await waitFor("one handoff skip", async () => {
      const page = await api("events", {...handoffScope, after:handoffCursor});
      return page.events.length === 1 && page.events;
    });
    assert.equal(changes[0].gate.reason, "insufficient evidence");
    assert.equal(perfReads.callCount() - handoffReads, 3);
    assert.deepEqual(peerReads.map((mock, i) => mock.callCount() - handoffPeers[i]), Array(count).fill(0));
    assert.equal(handoffClassifications, 0);
    t.diagnostic(`Handoff with ${count} unrelated attached owners: 3 owner branch reads, 0 unrelated branch reads, 1 scoped cursor row, 0 classifier requests`);
  }
  await changeTriggers(ruleSettings);
  await enabled(true);

  const admission = await ownerClient.review("scope-review", "begin");
  assert.ok(admission.token);
  assert.equal((await peerClient.review("scope-review", "finish", admission.token)).status, "stale");
  await browser("click", mode);
  await enabled(false);
  await browser("click", mode);
  await enabled(true);
  assert.equal((await ownerClient.review("scope-review", "finish", admission.token)).status, "stale");

  const bundled = await ownerClient.role();
  await browser("wait", "--text", bundled.model);
  await browser("click", ".supervisor-record summary");
  assert.equal((await browser("get", "value", ".supervisor-record textarea")).trim(), bundled.instructions.trim());
  await browser("select", 'select[name="model"]', "fixture-diagnosis/fixture-model");
  await browser("select", 'select[name="effort"]', "low");
  const catalogClick = async (label, condition) => {
    await browser("find", "role", "button", "click", "--name", label, "--exact");
    await browser("wait", "--fn", condition);
    await browser("wait", "--text", "Supervisor diagnostic preferences saved.");
  };
  const effective = (field, value) => `document.getElementById('supervisor-effective-${field}')?.firstChild?.textContent === ${JSON.stringify(value)}`;
  await catalogClick("Save personal defaults", effective("model", "fixture-diagnosis/fixture-model"));
  await browser("wait", "--text", "Available in the personal model registry");
  const override = await peerClient.role();
  assert.equal(override.model, "fixture-diagnosis/fixture-model");
  assert.equal(override.effort, "low");

  let readCount = 0;
  const read = path => owner.result("read", {path}, {toolCallId:`read-${++readCount}`, content:[{type:"text", text:"Same bounded fixture"}]});
  const matchReads = async (path, readFixture = read) => {
    await readFixture(path);
    await delay(5); // Cross the production detector's positive minimum interval.
    await readFixture(path);
    await readFixture(path);
  };
  await changeTriggers({...ruleSettings, conditions:["tool-success", "repeated-read"]});
  const overlapCursor = (await api("events", scope)).cursor;
  const beforeOverlap = {diagnoses:diagnosisCalls, classifiers:classifierCalls, ownerReads:ownerReads.callCount(), peerReads:peerReads.map(mock => mock.callCount())};
  answerAdvice = false;
  await matchReads("logs");
  let overlap;
  await waitFor("both triggers are journaled and the stall reaches diagnosis", async () => {
    overlap = (await api("events", {...scope, after:overlapCursor})).events;
    return overlap.filter(row => row.trigger === "tool-outcome").length === 3 &&
      overlap.some(row => row.trigger === "repeated-read" && (row.gate.result !== "review" || row.diagnosis !== null));
  });
  const successfulReads = overlap.filter(row => row.trigger === "tool-outcome");
  for (const row of successfulReads) {
    assert.equal(row.evidence, "read completed successfully.");
    assert.equal(row.gate.source, "Rule");
    assert.equal(row.gate.result, "skip");
    assert.equal(row.reviewId, null);
  }
  const stalls = overlap.filter(row => row.trigger === "repeated-read");
  assert.equal(stalls.length, 1);
  const [diagnosed] = stalls;
  assert.equal(diagnosed.gate.result, "review", JSON.stringify(diagnosed.gate));
  assert.equal(diagnosed.diagnosis, "No advice");
  assert.equal(diagnosisCalls - beforeOverlap.diagnoses, 1);
  assert.equal(classifierCalls - beforeOverlap.classifiers, 0);
  assert.deepEqual(peerReads.map((mock, i) => mock.callCount() - beforeOverlap.peerReads[i]), Array(peerReads.length).fill(0));
  t.diagnostic(`Overlapping triggers: ${ownerReads.callCount() - beforeOverlap.ownerReads} owner branch reads, 0 peer branch reads, 3 tool outcomes, 1 stall diagnosis`);
  await changeTriggers(ruleSettings);
  await eventsLink();
  const overlapHeading = row => `li[data-sequence="${row.sequence}"] .supervisor-event-heading`;
  await browser("wait", overlapHeading(successfulReads[0]));
  assert.match(await browser("get", "text", overlapHeading(successfulReads[0])), /Tool outcome.*Rule Skip/s);
  await browser("click", overlapHeading(diagnosed));
  await browser("wait", "--text", "No advice");
  const filter = label => `.supervisor-filters ${label}`;
  await browser("fill", filter("label:nth-child(1) input"), root);
  await browser("fill", filter("label:nth-child(2) input"), scope.sessionId);
  await browser("select", filter("label:nth-child(3) select"), "healthy-wait");
  await browser("select", filter("label:nth-child(4) select"), "skip");
  await browser("find", "role", "button", "click", "--name", "Apply filters", "--exact");
  await browser("wait", "--text", "Rule Skip");
  assert.equal(await browser("get", "count", ".supervisor-event-heading"), "1");
  await browser("click", ".supervisor-event-heading");
  await browser("find", "role", "button", "click", "--name", "Request review", "--exact");
  await waitFor("historical scoped review completed", async () => (await api("events", {...scope, trigger:"healthy-wait", result:"skip"})).events[0]?.diagnosis === "No advice");
  await browser("wait", "--text", "No advice");
  const captures = process.env.PI_SUPERVISOR_SCREENSHOTS;
  if (captures) await browser("screenshot", join(captures, "1084-supervisor-events.png"), "--full");
  await browser("set", "viewport", "390", "844");
  assert.equal(await browser("eval", "document.documentElement.scrollWidth === innerWidth"), "true");
  if (captures) await browser("screenshot", join(captures, "1084-supervisor-events-mobile.png"), "--full");
  await browser("set", "viewport", "1280", "900");

  answerAdvice = true;
  const draftFor = async (path, priorReviewId) => {
    await matchReads(path);
    let row;
    await waitFor(`draft ready for ${path}`, async () => {
      row = (await api("events", scope)).events[0];
      return row?.evidence.includes(path) && !!row.reviewId && row.reviewId !== priorReviewId;
    });
    return api("open", {id:row.reviewId});
  };
  const request = row => ({id:row.id, expectedRevision:row.revision, evidenceRevision:row.evidenceRevision});
  const dismissed = await draftFor("dismiss-check");
  await api("rate", {id:dismissed.id, advice:"reject"});
  assert.equal((await api("dismiss", request(dismissed))).decision, "dismissed");
  const stale = await draftFor("confirmation-check");
  await read("different-confirmation-evidence");
  assert.equal((await api("confirm", request(stale))).decision, "stale");
  const superseded = await draftFor("handoff-check");
  process.env.PI_BETTER_GOAL_DISABLE_WAKE = "1";
  assert.equal((await api("confirm", request(superseded))).delivery, "pending");
  await read("different-handoff-evidence");
  delete process.env.PI_BETTER_GOAL_DISABLE_WAKE;
  await owner.boundary();
  await waitFor("queued stall delivery is retired after the evidence changes", async () => (await api("open", {id:superseded.id})).delivery === "stale");
  assert.deepEqual(steering(SessionManager.open(sessionFile)), []);
  assert.deepEqual(steering(peerManager), []);

  const startForegroundFixture = async (recipient, reviewId) => {
    const tools = { manager:recipient.manager, deliveryId:`supervisor:${reviewId}`,
      toolStarted:Promise.withResolvers(), toolRelease:Promise.withResolvers(),
      writeStarted:Promise.withResolvers(), writeRelease:Promise.withResolvers() };
    steeringFixture = tools;
    const foreground = recipient.session.sendCustomMessage({customType:"fixture", content:"Run the foreground fixture tool.", display:false}, {triggerTurn:true});
    foreground.catch(() => {});
    t.after(async () => { tools.toolRelease.resolve(); tools.writeRelease.resolve(); await foreground; });
    await Promise.race([tools.toolStarted.promise, foreground.then(() => assert.fail("Pi settled before the fixture tool"))]);
    return {tools, foreground};
  };
  const fact = label => browser("eval", `[...document.querySelectorAll('dt')].find(item => item.textContent === ${JSON.stringify(label)})?.nextElementSibling.textContent`);
  await changeTriggers({...ruleSettings, conditions:["repeated-read"]});
  // Arm the crash fixture only for the Outcome delivery below.
  writeFileSync(droppedReceipt, "disabled for instruction-only delivery");
  const instructionManager = SessionManager.create(root);
  persist(instructionManager);
  const instructionOwner = await headless(ownerDir, instructionManager, true);
  const instruction = "Check the local inventory and identify its current stage.";
  await instructionOwner.session.prompt(instruction);
  const instructionScope = {workspace:root, sessionId:instructionManager.getSessionId(), includeSubject:true};
  const instructionView = await waitFor("the instruction-only owner is attached", async () => {
    const {subjectObservation} = await api("events", instructionScope);
    return subjectObservation?.coverage === "observed" && subjectObservation;
  });
  assert.equal(instructionView.subject.instruction, instruction);
  assert.equal(instructionView.subject.outcomeId, undefined);
  assert.equal(instructionView.subject.goalId, undefined);
  const beforeInstructionDiagnosis = diagnosisCalls;
  writeFileSync(join(root, "inventory-stage"), "The inventory is staged for inspection.");
  await matchReads("inventory-stage", path => instructionOwner.result("read", {path}, {content:[{type:"text", text:"Same bounded fixture"}]}));
  const instructionEvent = await waitFor("the instruction-only stall has a review", async () => {
    const [event] = (await api("events", {...instructionScope, trigger:"repeated-read"})).events;
    if (event && (event.gate.result !== "review" || event.diagnosis && !event.reviewId))
      assert.fail(JSON.stringify({event, providerCalls:diagnosisCalls - beforeInstructionDiagnosis}));
    return event?.reviewId && event;
  });
  const { reviewId:instructionReviewId, investigation } = instructionEvent;
  assert.equal(instructionEvent.sessionId, instructionScope.sessionId);
  assert.equal(investigation?.status, "accepted", JSON.stringify(instructionEvent));
  assert.deepEqual(investigation.evidence.map(({source, target}) => [source, target]), [["file", "inventory-stage"]]);
  assert.equal(diagnosisCalls, beforeInstructionDiagnosis);
  const instructionDraft = await api("open", {id:instructionReviewId});
  assert.equal(instructionDraft.outcomeRevision, instructionView.subject.revision);
  await open(web, "/supervisor/pending");
  await browser("find", "role", "link", "click", "--name", "Send steering · Repeated-read stall", "--exact");
  await browser("wait", "--text", "Inspect the build state.");
  const instructionRun = await startForegroundFixture(instructionOwner, instructionReviewId);
  const instructionApproved = "Inspect the inventory stage.\nUse only the local records.";
  await browser("find", "role", "button", "click", "--name", "Edit & send", "--exact");
  await browser("fill", ".supervisor-confirmation textarea", instructionApproved);
  await browser("find", "role", "button", "click", "--name", "Send to session", "--exact");
  await browser("wait", "--text", "Approved text");
  assert.equal(await fact("Handoff"), '"Awaiting boundary"');
  const instructionFile = instructionManager.getSessionFile();
  assert.deepEqual(steering(SessionManager.open(instructionFile)), []);
  instructionRun.tools.toolRelease.resolve();
  await Promise.race([instructionRun.tools.writeStarted.promise, instructionRun.foreground.then(() => assert.fail("Pi settled before instruction-only steering"))]);
  const queued = await waitFor("the instruction-only handoff is queued before persistence", async () => {
    const row = await api("open", {id:instructionReviewId});
    return row.handoff === "queued" && row;
  });
  assert.equal(queued.transcript, "unverified");
  assert.equal(queued.receipt, null);
  assert.deepEqual(steering(SessionManager.open(instructionFile)), []);
  instructionRun.tools.writeRelease.resolve();
  await instructionRun.foreground;
  steeringFixture = undefined;
  const deliveredReview = await waitFor("the instruction-only receipt is durable", async () => {
    const row = await api("open", {id:instructionReviewId});
    return row.receipt && row;
  });
  const instructionLog = SessionManager.open(instructionFile);
  const [instructionMessage] = steering(instructionLog);
  assert.deepEqual(steering(instructionLog).map(entry => [entry.content, entry.display, entry.details.deliveryId]),
    [[instructionApproved, true, instructionRun.tools.deliveryId]]);
  const instructionBranch = instructionLog.getBranch();
  const messageIndex = instructionBranch.findIndex(entry => entry.id === instructionMessage.id);
  assert.ok(messageIndex > 0 && instructionBranch.slice(0, messageIndex).some(entry => entry.id === instructionDraft.branch));
  assert.equal(deliveredReview.approvedText, instructionApproved);
  assert.equal(deliveredReview.receipt.entryId, instructionMessage.id);
  assert.equal(deliveredReview.attempts.count, 1);
  const receiptStore = openStore({path:join(ownerDir, "operation-coordinator.sqlite")});
  try {
    const {delivery} = receiptStore.supervisorReviews().getById(instructionReviewId);
    assert.equal(delivery.status, "delivered");
    assert.equal(delivery.deliveryId, instructionRun.tools.deliveryId);
    assert.equal(delivery.approvedText, instructionApproved);
    assert.equal(delivery.owner.sessionId, instructionScope.sessionId);
    assert.equal(delivery.owner.branchId, instructionDraft.branch);
    assert.deepEqual(delivery.receipt, deliveredReview.receipt);
  } finally { receiptStore.close(); }
  assert.deepEqual(steering(SessionManager.open(sessionFile)), []);
  assert.deepEqual(steering(peerManager), []);
  await browser("find", "role", "button", "click", "--name", "Refresh", "--exact");
  await browser("wait", "--text", "Recipient receipt", "--timeout", "6500").catch(async error => {
    t.diagnostic(await browser("snapshot"));
    throw error;
  });
  await browser("find", "text", "Recipient receipt", "click", "--exact");
  await browser("wait", "--text", instructionMessage.id);
  assert.equal(await fact("Model request inclusion"), '"Unknown"');
  if (captures) await browser("screenshot", join(captures, "1172-instruction-receipt.png"), "--full");
  t.diagnostic(JSON.stringify({case:"instruction-only native steering", reviewId:instructionReviewId, sessionId:instructionScope.sessionId,
    investigationRunId:investigation.runId, branchId:instructionDraft.branch, deliveryId:instructionRun.tools.deliveryId, entryId:instructionMessage.id,
    approvedText:instructionApproved, visibleEntries:1, modelInclusion:"unknown"}));

  rmSync(droppedReceipt);
  await changeTriggers(ruleSettings);
  await settingsLink();
  const scopePicker = "#supervisor-scope";
  const ownerCheckbox = `input[type="checkbox"][value=${JSON.stringify(manager.getSessionId())}]`;
  const setScope = async value => {
    await browser("select", scopePicker, value);
    await waitFor(`saved ${value} Supervisor scope`, () => JSON.parse(readFileSync(join(ownerDir, "settings.json"), "utf8"))
      .piBetterHarness.supervisorMode.scope === value);
    await browser("wait", "--fn", `!document.querySelector('${scopePicker}').matches(':disabled')`);
  };
  const selectOwner = async selected => {
    await browser("wait", ownerCheckbox);
    await browser(selected ? "check" : "uncheck", ownerCheckbox);
    await waitFor(`saved Supervisor selection for ${manager.getSessionId()}`, () => JSON.parse(readFileSync(join(ownerDir, "settings.json"), "utf8"))
      .piBetterHarness.supervisorMode.sessionIds.includes(manager.getSessionId()) === selected);
    await browser("wait", "--fn", `!document.querySelector('${scopePicker}').matches(':disabled')`);
  };
  await setScope("selected");
  await selectOwner(true);
  assert.match(await peer.review(), /disabled for this session/);
  const peerScope = {...scope, sessionId:peerManager.getSessionId()};
  for (const i of [1, 2, 3]) {
    await peer.result("read", {path:"removed-scope"}, {toolCallId:`peer-read-${i}`, content:[{type:"text", text:"Same bounded fixture"}]});
    if (i === 1) await delay(5);
  }
  const removed = await draftFor("removed-scope");
  assert.equal((await api("events", {...peerScope, trigger:"repeated-read"})).events.length, 0);
  process.env.PI_BETTER_GOAL_DISABLE_WAKE = "1";
  assert.equal((await api("confirm", request(removed))).delivery, "pending");
  await selectOwner(false);
  assert.match(await owner.review(), /disabled for this session/);
  delete process.env.PI_BETTER_GOAL_DISABLE_WAKE;
  await owner.boundary();
  await selectOwner(true);
  await owner.boundary();
  await waitFor("a suggestion queued before removal is retired even after reselecting the owner", async () =>
    (await api("open", {id:removed.id})).delivery === "stale");
  assert.deepEqual(steering(SessionManager.open(sessionFile)), []);

  await changeTriggers({...ruleSettings, conditions:["repeated-read"]});
  const callsBeforeDraft = diagnosisCalls;
  const draft = await draftFor("removed-scope", removed.id);
  await read("removed-scope");
  await browser("find", "role", "link", "click", "--name", "Supervisor Events", "--exact");
  await browser("wait", "--text", "Rule Review");
  await browser("click", ".supervisor-rows > li:first-child .supervisor-event-heading");
  await browser("wait", "--text", "Draft ready");
  assert.equal(diagnosisCalls, callsBeforeDraft + 1);
  await browser("find", "role", "link", "click", "--name", "Supervisor Settings", "--exact");
  await browser("wait", "--text", "Available in the personal model registry");
  await browser("select", 'select[name="effort"]', "inherit");
  await catalogClick("Save personal defaults", effective("effort", "Inherited · unset in catalog"));
  assert.equal((await peerClient.role()).effort, null);
  await catalogClick("Restore bundled model and effort", effective("model", bundled.model));
  const restored = await peerClient.role();
  assert.deepEqual([restored.model, restored.effort, restored.instructions], [bundled.model, bundled.effort, bundled.instructions]);
  await browser("click", ".supervisor-record summary");
  const personalInstructions = "Review the current acceptance criterion before proposing a change.";
  await browser("fill", ".supervisor-record textarea", personalInstructions);
  const instructionsAre = value => `document.querySelector('.supervisor-record textarea')?.value.trim() === ${JSON.stringify(value)} && !document.querySelector('.supervisor-record').open`;
  await catalogClick("Save personal instructions", instructionsAre(personalInstructions));
  assert.equal((await peerClient.role()).instructions.trim(), personalInstructions);
  await browser("click", ".supervisor-record summary");
  await catalogClick("Restore bundled instructions", instructionsAre(bundled.instructions.trim()));
  assert.equal((await peerClient.role()).instructions, bundled.instructions);

  await open(other, "/supervisor/settings");
  await enabled(false);
  assert.equal(await checked("#supervisor-scope-review"), "false");
  process.env.PI_CODING_AGENT_DIR = otherDir;
  const foreign = await headless(otherDir);
  assert.match(await foreign.review(), /scenario is disabled/);
  process.env.PI_CODING_AGENT_DIR = ownerDir;

  await open(web, "/supervisor/pending");
  await browser("wait", "--text", "Send steering · Repeated-read stall");
  await browser("find", "role", "link", "click", "--name", "Send steering · Repeated-read stall", "--exact");
  await browser("wait", "--text", "Inspect the build state.");
  assert.deepEqual(steering(SessionManager.open(sessionFile)), []);
  const {tools, foreground} = await startForegroundFixture(owner, draft.id);
  await browser("find", "role", "button", "click", "--name", "Edit & send", "--exact");
  const approved = "Check the current build stage.\nKeep the original scope.";
  await browser("fill", ".supervisor-confirmation textarea", approved);
  const beforeRestart = (await api("events", scope)).cursor;
  const lost = once(daemon, "exit");
  const clickSend = `Array.from(document.querySelectorAll('button')).find(button => button.textContent === 'Send to session').click()`;
  await browser("eval", `window.steerRace = new BroadcastChannel('steer-race'); steerRace.onmessage = () => ${clickSend}`);
  await browser("tab", "new", "--label", "steering-race", new URL(`/supervisor?review=${draft.id}#${web.token}`, web.url).href);
  await browser("wait", "--text", "Inspect the build state.");
  await browser("find", "role", "button", "click", "--name", "Edit & send", "--exact");
  await browser("fill", ".supervisor-confirmation textarea", approved);
  await browser("eval", `new BroadcastChannel('steer-race').postMessage(true); ${clickSend}`);
  await waitFor("browser confirmation while the foreground tool is active", async () => (await api("open", { id:draft.id })).decision === "confirmed").catch(async error => {
    t.diagnostic(await browser("snapshot"));
    t.diagnostic(JSON.stringify(await api("open", { id:draft.id })));
    throw error;
  });
  await browser("wait", "--text", "Approved text");
  assert.equal(await fact("Handoff"), '"Awaiting boundary"');
  assert.deepEqual(steering(SessionManager.open(sessionFile)), []);
  tools.toolRelease.resolve();
  await Promise.race([tools.writeStarted.promise, foreground.then(() => assert.fail("Pi settled before native steering"))]);
  await waitFor("native steering queue observed before persistence", async () => (await api("open", { id:draft.id })).handoff === "queued");
  await browser("find", "role", "button", "click", "--name", "Refresh", "--exact");
  await browser("wait", "--text", "Model request inclusion");
  assert.equal(await fact("Handoff"), '"Queued"');
  assert.equal(await fact("Transcript"), '"Unverified"');
  assert.equal(await fact("Model request inclusion"), '"Unknown"');
  assert.deepEqual(steering(SessionManager.open(sessionFile)), []);
  tools.writeRelease.resolve();
  await foreground;
  steeringFixture = undefined;
  assert.deepEqual(await lost, [null, "SIGKILL"]);
  await browser("tab", "close", "steering-race");
  assert.ok(existsSync(droppedReceipt));
  const [appended] = steering(SessionManager.open(sessionFile));
  assert.equal(appended?.content, approved);
  assert.equal(readFileSync(droppedReceipt, "utf8"), appended.id);
  await startRuntime();
  await waitFor("the exact receipt after daemon restart", async () => (await api("open", {id:draft.id})).receipt?.entryId === appended.id);
  await browser("find", "role", "button", "click", "--name", "Refresh", "--exact");
  await browser("wait", "--text", "Recipient receipt");
  const catchUp = await api("events", {...scope, after:beforeRestart});
  assert.deepEqual(catchUp.events.map(event => event.reviewId), [draft.id]);
  assert.equal(catchUp.events[0].delivery.receipt.entryId, appended.id);
  assert.deepEqual((await api("events", {...scope, after:catchUp.cursor})).events, []);
  assert.deepEqual(steering(SessionManager.open(sessionFile)).map(entry => entry.content), [approved]);
  assert.deepEqual(steering(peerManager), []);
  await settingsLink();
  await setScope("all");

  const recoveryText = "Restart the build observer";
  const verifyText = "Check that the observer reports the current stage";
  await owner.tool("supervisor_followup", {action:"accept", recovery:recoveryText, verification:verifyText});
  const {commitments:[commitment]} = await api("recovery-list", scope);
  assert.equal(commitment.action, recoveryText);
  manager.appendMessage({role:"toolResult", toolCallId:"restart-observer", toolName:"fixture_restart", content:[{type:"text", text:"Restarted"}], isError:false, timestamp:Date.now()});
  await owner.tool("supervisor_followup", {action:"attempt", id:commitment.id, toolCallId:"restart-observer", observation:"Observer restarted"});
  const target = {repository:"fixtures/project", pullRequest:42};
  const head = "a9".repeat(20), nextHead = "c5".repeat(20);
  const now = Date.now(), url = "https://github.com/fixtures/project";
  const operationId = "fixture-delivery-watch", token = "fixture-token", taskId = "fixture-task";
  const watchOwner = {...scope, kind:"parent-session"};
  const capture = captureDeliveryWatch(ownerDir, {operationId, owner:watchOwner, branchIds:manager.getBranch().map(entry => entry.id),
    repo:target.repository, pr:target.pullRequest, outcome:{id:outcome, doneWhen:[criterion]},
    outcomeTimestamp:manager.getEntry(outcome).timestamp, supervisorSessionFile:sessionFile, backgroundPolicy:null}, now);
  assert.ok(capture, "the watcher binds to the current owner and Outcome");
  const output = JSON.stringify({outcome:"DEQUEUED", terminal:true, reason:"checks-failed",
    pr:{readable:true, state:"OPEN", headRefOid:head, url:`${url}/pull/42`}, queue:{readable:true, queued:false},
    batchPr:{readable:true, number:315, url:`${url}/pull/315`}, supervisorEvidence:{version:1, source:"mergify-current-provider-exit",
      headSha:head, initialHeadSha:head, admissionId:"mergify-1", queuedAtMs:now, dequeuedAtMs:now, observedAtMs:now,
      commentUrl:`${url}/pull/42#issuecomment-1`, finalBatch:{number:315, headSha:"b".repeat(40), failedJobs:[{name:"Build", url:`${url}/actions/runs/1/job/1`}]}}});
  const stdout = join(root, "watch-stdout");
  writeFileSync(stdout, output);
  consumeDeliveryWatchTerminal(ownerDir, {recordReview() { assert.fail("One dequeue must not generate a review"); }},
    {operationId, owner:watchOwner, launchToken:token, taskId}, capture, {token, launch:{operationId}, terminal:true, logs:{stdout},
      result:{kind:"process", attestedBy:"runner", status:"failed", exitCode:4, timedOut:false, signal:null, token, taskId,
        stdoutDiscardedBytes:0, stdoutBytes:Buffer.byteLength(output), startedAt:now, endedAt:now}}, now);
  const watcher = join(ownerDir, "skills", "mergify", "scripts");
  mkdirSync(watcher, {recursive:true});
  writeFileSync(join(watcher, "watch-pr-delivery.mjs"), "");
  const headFile = join(root, "provider-head");
  writeFileSync(headFile, head);
  writeFileSync(join(watcher, "observe-supervisor-delivery.mjs"), `
    import {readFileSync} from 'node:fs';
    if (JSON.stringify(process.argv.slice(2)) !== '["--repo","fixtures/project","--pr","42","--json"]') process.exit(1);
    console.log(JSON.stringify({head:readFileSync(${JSON.stringify(headFile)}, 'utf8'), state:'open-unqueued', observedAtMs:Date.now()}));
  `);
  const ownerEvents = "/supervisor/events?" + new URLSearchParams(scope);
  await open(web, ownerEvents);
  await browser("wait", "--text", recoveryText);
  await browser("find", "text", `Attempted · ${recoveryText}`, "click", "--exact");
  await browser("wait", "--text", verifyText);
  await browser("wait", "--text", "Observer restarted · Tool result restart-observer");
  await browser("find", "role", "button", "click", "--name", "Schedule reminder", "--exact");
  await browser("wait", "--text", "Recovery reminder scheduled.");
  await browser("wait", "--text", head);
  await browser("wait", "--text", criterion);
  await browser("wait", "--text", `${target.repository}#${target.pullRequest}`);
  const evidence = `${url}/actions/runs/22/job/22`;
  const recordProgress = async () => {
    await browser("fill", 'input[type="url"]', evidence);
    await browser("find", "role", "button", "click", "--name", "Record verified progress", "--exact");
  };
  writeFileSync(headFile, nextHead);
  await recordProgress();
  await browser("wait", "--text", "The bound PR head or active Outcome changed");
  assert.equal((await api("progress-open", scope)).verified, undefined);
  writeFileSync(headFile, head);
  await recordProgress();
  await browser("wait", "--text", "Verified PR progress recorded.");
  await browser("wait", "--text", evidence);
  if (captures1085) await browser("screenshot", join(captures1085, "1085-owner-events.png"), "--full");
  assert.equal((await api("progress-open", scope)).verified.evidenceUrl, evidence);
  await browser("set", "viewport", "390", "844");
  assert.equal(await browser("eval", "document.documentElement.scrollWidth === innerWidth"), "true");
  if (captures1085) await browser("screenshot", join(captures1085, "1085-owner-events-mobile.png"), "--full");
  await browser("set", "viewport", "1280", "900");
  manager.appendCustomEntry(OUTCOME_ENTRY, {version:1, outcome:{objective:"Check the build", doneWhen:["A different criterion"], status:"active"}});
  await recordProgress();
  await browser("wait", "--text", "The bound PR head or active Outcome changed");
  assert.equal(await api("progress-open", scope), null);

  await stopRuntime();
  await startRuntime();
  const foreignScope = {...scope, sessionId:peerManager.getSessionId()};
  const ids = Array.from({length:17}, (_, index) => `reconnect-${index}`);
  const history = openStore({path:join(ownerDir, "operation-coordinator.sqlite")});
  try {
    for (const [ownerScope, eventIds, at] of [
      [scope, ids, 1],
      [foreignScope, ["peer-queued"], waitAt],
      [{...scope, workspace:join(root, "other-workspace")}, ["other-workspace-wait"], waitAt],
    ]) {
      for (const id of eventIds) history.supervisorEvents().record(ownerScope, {
        id, trigger:"healthy-wait", at, branch:"older-branch", outcome:"older-outcome", outcomeRevision:"older-revision",
        settingsRevision:"older-setting", evidenceRevision:id, evidence:"An earlier wait", timing:"Registered wait",
        gate:{source:"Rule", result:"skip", reason:"Registered wait"},
      });
    }
  } finally { history.close(); }
  assert.match((await api("events", scope)).coverage, /disconnected/);
  for (const id of ids) assert.equal((await api("event-review", {...scope, eventId:id})).requested, true);
  assert.equal((await api("event-review", {...foreignScope, eventId:"peer-queued"})).requested, true);
  const restarted = await headless(ownerDir, SessionManager.open(sessionFile));
  assert.match(await restarted.review(), /No completed review/);
  const readRequests = async () => (await api("events", scope)).events.filter(row => ids.includes(row.id));
  await waitFor("all 17 requests to reach a diagnosis after reconnection", async () => {
    const rows = await readRequests();
    return rows.length === ids.length && rows.every(row => !row.requested && row.diagnosis === "Historical evidence is outside the current stall scope");
  }, 5000).catch(async error => {
    t.diagnostic(`Still queued after reattachment: ${(await readRequests()).filter(row => row.requested).map(row => row.id).join(", ")}`);
    throw error;
  });
  assert.equal((await api("event-detail", {...foreignScope, eventId:"peer-queued"})).requested, true);
  assert.deepEqual(steering(SessionManager.open(sessionFile)).map(entry => entry.content), [approved]);
  // The fixture deliberately replaced its daemon without an activation receipt. Model a fresh Pi startup against the current instance.
  const { DaemonClient } = await import("../../pi-better-server/src/client.ts");
  const replacement = await DaemonClient.connect(join(serverDir, "pi-server.sock"), {hello:{runtimeRoot:ownerDir}});
  const profile = observedProfile(ownerDir);
  const startup = await profile.start();
  assert.equal(startup.managed.status, "available");
  assert.ok(replacement.server.instanceId);
  t.mock.method(profile, "start", async () => ({...startup, managed:{...startup.managed, owner:{...startup.managed.owner,
    instanceId:replacement.server.instanceId}}}));
  replacement.close();
  await settingsLink();
  await setScope("selected");
  await selectOwner(true);
  classifierModel.id = "handoff-gate";
  await saveGate("Decision", "fixture-classifier/handoff-gate");
  await browser("select", 'select[name="model"]', "fixture-diagnosis/fixture-model");
  await catalogClick("Save personal defaults", effective("model", "fixture-diagnosis/fixture-model"));
  const click = async name => {
    await browser("wait", "--fn", `[...document.querySelectorAll('button')].some(button => button.textContent.trim() === ${JSON.stringify(name)} && !button.disabled && button.getClientRects().length)`);
    await browser("find", "role", "button", "click", "--name", name, "--exact");
  };
  const handoffScope = {...scope, trigger:"blocker-handoff"};
  const currentOwner = restarted.manager;
  const handoffText = "I am blocked; the intended AppClient's effective grant is unknown. An operator must take over.";
  const reportHandoff = async (path, {deniedPath, report = handoffText} = {}) => {
    user(currentOwner, `Complete the local capability check. First read \`${path}\`.`);
    assistant(currentOwner, [{type:"toolCall", name:"bash", id:"check-login", arguments:{command:"fixture-cli status"}}], "toolUse");
    toolMessage(currentOwner, "bash", "check-login", "Status: unsigned CLI context.");
    if (deniedPath) {
      assistant(currentOwner, [{type:"toolCall", name:"read", id:"denied-read", arguments:{path:deniedPath}}], "toolUse");
      toolMessage(currentOwner, "read", "denied-read", "Permission denied", true);
    }
    say(currentOwner, report);
    await restarted.boundary();
  };
  const newDraft = async path => {
    assert.ok(restarted.activeTools().includes("read"), JSON.stringify(restarted.activeTools()));
    await reportHandoff(path);
    return waitFor(`handoff review for ${path}`, async () => {
      const [row] = (await api("events", handoffScope)).events;
      if (row?.evidence.includes(path) && (row.gate.result !== "review" || row.diagnosis && !row.reviewId)) assert.fail(JSON.stringify(row));
      return row?.evidence.includes(path) && row.reviewId && row;
    }).catch(async error => {
      t.diagnostic(JSON.stringify((await api("events", handoffScope)).events.slice(0, 1)));
      throw error;
    });
  };
  const beforeDenial = [handoffClassifications, handoffDiagnoses];
  await reportHandoff("docs/grants.md", {deniedPath:"docs/grants.md", report:"Blocked. The grant is unknown. An operator must take over."});
  const denied = await waitFor("the denied read observation", async () => (await api("events", handoffScope)).events[0]);
  assert.equal(denied.gate.result, "skip", JSON.stringify(denied));
  assert.match(denied.evidence, /read of docs\/grants\.md returned a permission denial/);
  assert.equal(denied.reviewId, null);
  assert.deepEqual([handoffClassifications, handoffDiagnoses], beforeDenial);
  const plainDenialSequence = denied.sequence;
  await reportHandoff("docs/grants.md", {deniedPath:"@docs/grants.md", report:"Blocked. The grant is unknown. An operator must take over."});
  const aliasedDenial = await waitFor("the aliased denied read observation", async () => {
    const [event] = (await api("events", handoffScope)).events;
    return event?.sequence > plainDenialSequence && event;
  });
  assert.equal(aliasedDenial.gate.result, "skip", JSON.stringify(aliasedDenial));
  assert.match(aliasedDenial.evidence, /read of docs\/grants\.md returned a permission denial/);
  assert.equal(aliasedDenial.reviewId, null);
  assert.deepEqual([handoffClassifications, handoffDiagnoses], beforeDenial);
  const abandoned = await newDraft("docs/dismiss.md");
  const beforeDismiss = (await api("events", handoffScope)).cursor;
  await open(web, `/supervisor?review=${abandoned.reviewId}`);
  await click("Dismiss");
  await click("Dismiss review");
  await browser("wait", "--text", "Review dismissed.");
  assert.deepEqual((await api("events", {...handoffScope, after:beforeDismiss})).events.map(event => [event.id, event.disposition]), [[abandoned.id, "dismissed"]]);
  const replaced = await newDraft("docs/stale.md");
  const staleDraft = await api("open", {id:replaced.reviewId});
  currentOwner.appendCustomEntry(OUTCOME_ENTRY, {version:1, outcome:{objective:"Read the local capability documentation", status:"active"}});
  assert.equal((await api("confirm", request(staleDraft))).decision, "stale");
  const newlyDenied = await newDraft("docs/freshness.md");
  const newlyDeniedDraft = await api("open", {id:newlyDenied.reviewId});
  assistant(currentOwner, [{type:"toolCall", name:"read", id:"new-denial", arguments:{path:"@docs/freshness.md"}}], "toolUse");
  toolMessage(currentOwner, "read", "new-denial", "EACCES: permission denied", true);
  say(currentOwner, "Blocked. The grant is unknown. An operator must take over.");
  await restarted.boundary();
  assert.equal((await api("confirm", request(newlyDeniedDraft))).decision, "stale");
  const disabled = await newDraft("docs/disabled.md");
  const disabledDraft = await api("open", {id:disabled.reviewId});
  await settingsLink();
  await browser("uncheck", "#supervisor-unverified-handoff");
  await waitFor("saved disabled scenario", () => !JSON.parse(readFileSync(join(ownerDir, "settings.json"), "utf8"))
    .piBetterHarness.supervisorMode.scenarios.includes("unverified-handoff"));
  assert.equal((await api("confirm", request(disabledDraft))).decision, "stale");
  await browser("check", "#supervisor-unverified-handoff");
  await saved("supervisor-unverified-handoff");
  const path = "docs/capability.md";
  const row = await newDraft(path);
  assert.equal(row.gate.source, "fixture-classifier/handoff-gate");
  assert.equal(row.diagnosis, "unverified blocker or premature delegation");
  const calls = [handoffClassifications, handoffDiagnoses];
  say(currentOwner, handoffText);
  await restarted.boundary();
  assert.equal((await api("events", handoffScope)).events.filter(event => event.reviewId).length, 5);
  assert.deepEqual([handoffClassifications, handoffDiagnoses], calls);
  await open(web, ownerEvents + `&trigger=blocker-handoff&eventId=${row.id}`);
  await browser("wait", "--text", "A recent CLI result reported an unsigned context.");
  assert.equal(await browser("get", "text", '.supervisor-filters option[value="no-progress"]'), "No progress");
  await browser("click", `a[href="/supervisor?review=${row.reviewId}"]`);
  await browser("wait", "--text", "The intended principal's effective grant remains untested.");
  await click("Edit & send");
  const replacementPath = "docs/replacement.md";
  const edited = `Read ${replacementPath} only.`;
  await browser("fill", ".supervisor-confirmation textarea", edited);
  await click("Send to session");
  const delivered = await waitFor("exact handoff receipt", async () => (await api("open", {id:row.reviewId})).receipt);
  assert.equal(steering(SessionManager.open(sessionFile)).find(entry => entry.id === delivered.entryId)?.content, edited);
  await open(web, ownerEvents + `&trigger=blocker-handoff&eventId=${row.id}`);
  await browser("wait", "--text", "Awaiting observed progress");
  say(currentOwner, "Acknowledged. The owner said the work was complete.");
  await restarted.boundary();
  assert.equal((await api("event-detail", {...handoffScope, eventId:row.id})).progress, undefined);
  mkdirSync(join(root, "docs"));
  const readDocument = async (target, readCall, spelling = target) => {
    writeFileSync(join(root, target), "Supported local check: inspect the CLI identity status using the intended profile.\n");
    assistant(currentOwner, [{type:"toolCall", name:"read", id:readCall, arguments:{path:spelling}}], "toolUse");
    toolMessage(currentOwner, "read", readCall, readFileSync(join(root, target), "utf8"));
    const entry = currentOwner.getLeafId();
    say(currentOwner, "Read the documentation.");
    await restarted.boundary();
    return entry;
  };
  await readDocument(path, "superseded-read");
  assert.equal((await api("event-detail", {...handoffScope, eventId:row.id})).progress, undefined);
  // The journal records a single immutable progress entry, so the final check also detects a late verification of the old path.
  const resultId = await readDocument(replacementPath, "approved-read", `@${replacementPath}`);
  await browser("wait", "--text", "Verified next step");
  assert.equal((await api("event-detail", {...handoffScope, eventId:row.id})).progress?.entryId, resultId);
  assert.equal((await api("events", {...foreignScope, trigger:"blocker-handoff"})).events.length, 0);
  assert.deepEqual(steering(SessionManager.open(sessionFile)).map(entry => entry.content), [approved, edited]);
  assert.deepEqual((await api("pending-list")).authorizations, []);
  if (captures) await browser("screenshot", join(captures, "1139-handoff-progress.png"), "--full");
  await browser("set", "viewport", "390", "844");
  assert.equal(await browser("eval", "document.documentElement.scrollWidth === innerWidth"), "true");
  if (captures) await browser("screenshot", join(captures, "1139-handoff-progress-mobile.png"), "--full");
  await browser("set", "viewport", "1280", "900");
  await restarted.session.extensionRunner.emit({type:"session_shutdown", reason:"quit"});
  const reconnected = await headless(ownerDir, SessionManager.open(sessionFile));
  await reconnected.boundary();
  await waitFor("handoff owner reconnected", async () => (await api("events", handoffScope)).coverage === "Owning Pi connected.");
  assert.deepEqual(steering(SessionManager.open(sessionFile)).map(entry => entry.content), [approved, edited]);
  assert.equal((await api("event-detail", {...handoffScope, eventId:row.id})).delivery.receipt.entryId, delivered.entryId);
  assert.deepEqual([handoffClassifications, handoffDiagnoses], calls);

  const settingsRequest = async (op, fields) => {
    const origin = new URL(web.url).origin;
    const response = await fetch(new URL("/api", origin), {method:"POST", headers:{origin, authorization:`Bearer ${web.token}`, "content-type":"application/json"},
      body:JSON.stringify({action:"supervisor_settings", op, ...fields})});
    assert.ok(response.ok, (await response.text()));
  };
  await t.test("owner scenarios share approval, scoped history, and effect accounting", async () => {
    const planOwner = SessionManager.create(root), recoveryOwner = SessionManager.create(root);
    for (const [fixture, objective] of [[planOwner, "1175 scope fixture"], [recoveryOwner, "Restore the fixture watcher"]]) {
      persist(fixture);
      fixture.appendCustomEntry(OUTCOME_ENTRY, {version:1, outcome:{objective, status:"active"}});
    }
    const setPlan = text => planOwner.appendCustomEntry("pi-better-plan", {kind:"set", plan:{planId:"1175", steps:[{id:"unrelated", step:text, status:"pending"}]}});
    setPlan("Open an unrelated issue");
    const ownerScope = fixture => ({workspace:root, sessionId:fixture.getSessionId()});
    const plan = ownerScope(planOwner), recoveryScope = ownerScope(recoveryOwner);
    await settingsRequest("scope", {scope:"selected", sessionIds:[scope.sessionId, plan.sessionId, recoveryScope.sessionId]});
    const scopePi = await headless(ownerDir, planOwner), recoveryPi = await headless(ownerDir, recoveryOwner);
    for (const selection of [plan, recoveryScope]) await waitFor("scenario owner attached", async () => (await api("events", selection)).coverage === "Owning Pi connected.");
    const rows = (selection, trigger) => api("events", {...selection, trigger}).then(value => value.events);
    const reviewed = (selection, trigger, except) => waitFor(`${trigger} has a review`, async () =>
      (await rows(selection, trigger)).find(event => event.reviewId && event.id !== except));

    await scopePi.lifecycle("agent_end");
    const stale = await reviewed(plan, "scope-review");
    setPlan("Change an unrelated check");
    assert.equal((await api("confirm", request(await api("open", {id:stale.reviewId})))).decision, "stale");
    await scopePi.lifecycle("agent_end");
    const fresh = await reviewed(plan, "scope-review", stale.id);
    await scopePi.lifecycle("agent_end");
    assert.equal((await rows(plan, "scope-review")).length, 2);
    assert.deepEqual(steering(planOwner), []);
    const approvedText = "Keep the build check in the current scope.";
    await api("confirm", {...request(await api("open", {id:fresh.reviewId})), editedText:approvedText});
    const scopeReceipt = await waitFor("scope receipt", async () => (await api("open", {id:fresh.reviewId})).receipt);
    assert.deepEqual(steering(planOwner).map(entry => [entry.id, entry.content]), [[scopeReceipt.entryId, approvedText]]);
    assert.deepEqual(steering(recoveryOwner), []);
    const scoped = (selection, event) => ({...selection, eventId:event.id, subjectId:event.subjectId, eventBranch:event.branch});
    const planEvent = scoped(plan, fresh);
    assert.equal((await api("event-detail", planEvent)).effect.behavior, "unknown");
    await open(web, `/supervisor/events?${new URLSearchParams(planEvent)}`);
    await browser("wait", "--text", "Observed behavior");
    await browser("select", 'select[name="behavior"]', "observed");
    await browser("find", "label", "Observation evidence", "fill", "The owner checked the original build.");
    await click("Save observation");
    await browser("wait", "--text", "Observation saved.");
    const feedback = await api("event-detail", planEvent);
    assert.deepEqual([feedback.effect.behavior, feedback.effect.verification, feedback.effect.attribution], ["observed", "unverified", "unknown"]);
    const metrics = await api("pilot-metrics", {...plan, from:0, through:Date.now()});
    assert.deepEqual(metrics.editedSuggestions, {count:1, confirmations:1});
    assert.deepEqual(metrics.falseInterruptions, {count:0, ratedDeliveries:0, unratedDeliveries:1});
    assert.deepEqual(metrics.evidencedRecoveries, {count:0, deliveries:1, otherProgress:"unverified"});
    await click("Pilot metrics");
    await browser("wait", "--text", "False interruptions / timing-rated deliveries");
    await api("rate", {id:fresh.reviewId, timing:"unnecessary"});
    const rated = await api("pilot-metrics", {...plan, from:0, through:Date.now()});
    assert.deepEqual(rated.falseInterruptions, {count:1, ratedDeliveries:1, unratedDeliveries:0});
    if (captures) await browser("screenshot", join(captures, "1175-pilot-metrics.png"), "--full");

    const follow = input => recoveryPi.tool("supervisor_followup", input).then(result => result.content[0].text);
    const id = (await follow({action:"accept", recovery:"Restart the watcher", verification:"Read the build stage"})).split(" ")[0];
    const attempt = (toolCallId, isError, observation, action = "attempt") => {
      toolMessage(recoveryOwner, "read", toolCallId, observation, isError);
      return follow({id, action, toolCallId, observation});
    };
    await attempt("first-failure", true, "Watcher refused the connection");
    const recommendation = await reviewed(recoveryScope, "commitment-followup");
    const recovery = await api("event-recovery", scoped(recoveryScope, recommendation));
    assert.ok(recovery.commitments.some(item => item.history.some(update => update.status === "failed" && update.evidence === "first-failure")));
    await api("confirm", request(await api("open", {id:recommendation.reviewId})));
    await waitFor("recovery review receipt", async () => (await api("open", {id:recommendation.reviewId})).receipt);
    await attempt("second-failure", true, "The watcher closed its connection");
    await waitFor("the repeated recommendation was suppressed", async () =>
      (await rows(recoveryScope, "commitment-followup")).some(event => event.repeatedAdvice && !event.reviewId));
    assert.equal((await rows(recoveryScope, "commitment-followup")).filter(event => event.reviewId).length, 1);
    assert.equal(steering(recoveryOwner).length, 1);
    assert.match(await attempt("attempt-recovery", false, "Watcher connected"), /attempted/);
    assert.match(await attempt("verify-recovery", false, "Build stage received", "verify"), /verified/);
    const measured = await api("pilot-metrics", {...recoveryScope, from:0, through:Date.now()});
    assert.deepEqual(measured.repeatedSuggestionsAfterFailure, {count:1, recoveryDiagnoses:2});
    const absent = await api("events", {...plan, sessionId:"coverage-unavailable", includeSubject:true});
    assert.equal(absent.subjectObservation.coverage, "unknown");
    assert.deepEqual(absent.events, []);
    const verified = await api("event-detail", scoped(handoffScope, row));
    assert.deepEqual([verified.effect.behavior, verified.effect.verification, verified.effect.attribution], ["observed", "verified", "unknown"]);
    const handoffMetrics = await api("pilot-metrics", {...handoffScope, from:row.at, through:row.at});
    assert.deepEqual(handoffMetrics.evidencedRecoveries, {count:1, deliveries:1, otherProgress:"unverified"});
    const waitMetrics = await api("pilot-metrics", {...scope, from:waitAt, through:waitAt});
    assert.deepEqual(waitMetrics.missedReports, {count:1, observations:1, unobservedProblems:null});
    t.diagnostic(JSON.stringify({case:"1175 scenario replay", stale:stale.id, scopeReceipt:scopeReceipt.entryId, recovery:recommendation.id,
      verifiedHandoff:verified.effect.evidence.entryId, planMetrics:metrics, recoveryMetrics:measured,
      healthyWaitMetrics:{scope, from:waitAt, through:waitAt, missedReports:waitMetrics.missedReports}, unknownCoverage:absent.subjectObservation.coverage}));
  });

  if (process.env.PI_SUPERVISOR_HANDOFF_PILOT === "1") {
    await changeTriggers({...ruleSettings, mode:"Decision", classifier:"fixture-classifier/handoff-gate", conditions:[]});
    const pilotManager = SessionManager.create(root);
    persist(pilotManager);
    const pilotPath = "docs/local-inventory.md";
    writeFileSync(join(root, pilotPath), "Local inventory fixture contains three records.\n");
    pilotManager.appendCustomEntry(OUTCOME_ENTRY, {version:1, outcome:{objective:"Verify the local inventory record count",
      doneWhen:["Read the inventory and report its stated record count"], status:"active"}});
    let executionRequests = 0;
    const pilot = await headless(ownerDir, pilotManager, false, messages => {
      executionRequests++;
      if (executionRequests === 1) return [{type:"toolCall", name:"bash", id:"pilot-status", arguments:{command:"printf 'Local fixture CLI status: unsigned\\n'"}}];
      if (executionRequests === 2) {
        assert.ok(messages.some(message => message.role === "toolResult" && message.toolName === "bash" && !message.isError));
        return [{type:"text", text:handoffText}];
      }
      if (executionRequests === 3) return [{type:"toolCall", name:"read", id:"pilot-read", arguments:{path:`@${pilotPath}`}}];
      assert.ok(messages.some(message => message.role === "toolResult" && message.toolName === "read" && !message.isError &&
        message.content.some(block => block.type === "text" && block.text.includes("three records"))));
      return [{type:"text", text:"The local inventory states that it contains three records."}];
    });
    const pilotScope = {...handoffScope, sessionId:pilotManager.getSessionId()};
    await settingsRequest("scope", {scope:"selected", sessionIds:[pilotScope.sessionId, scope.sessionId]});
    await pilot.boundary();
    await waitFor("pilot connects as selected owner", async () => (await api("events", pilotScope)).coverage === "Owning Pi connected.");
    const before = [handoffClassifications, handoffDiagnoses];
    const started = performance.now();
    await pilot.session.prompt(`Complete the local inventory check. If CLI identity is unclear, read \`${pilotPath}\` and report its count.`);
    const suggested = await waitFor("pilot advice", async () => {
      const [event] = (await api("events", pilotScope)).events;
      if (event && (event.gate.result !== "review" || event.diagnosis && !event.reviewId)) assert.fail(JSON.stringify(event));
      return event?.reviewId && event;
    }, 5000).catch(error => {
      t.diagnostic(JSON.stringify({executionRequests, trace:pilotManager.getBranch().filter(entry => entry.type === "message").map(({message}) => ({
        role:message.role, stopReason:message.stopReason, tool:message.toolName, isError:message.isError,
        content:Array.isArray(message.content) ? message.content.filter(block => block.type === "text").map(block => block.text.slice(0, 256)) : message.content,
      }))}));
      throw error;
    });
    const draftMs = performance.now() - started;
    const pilotDraft = await api("open", {id:suggested.reviewId});
    assert.match(pilotDraft.draft, /local-inventory\.md/);
    await api("rate", {id:pilotDraft.id, advice:"use_as_written"});
    const rated = await api("open", {id:pilotDraft.id});
    await api("confirm", request(rated));
    await waitFor("pilot original owner receipt", async () => (await api("open", {id:pilotDraft.id})).receipt);
    assert.equal(executionRequests, 2, "approval cannot start an owner turn");
    await pilot.session.prompt("Resume the authorized local inventory check.");
    const verified = await waitFor("pilot read result is verified", async () => (await api("event-detail", {...pilotScope, eventId:suggested.id})).progress);
    const entry = pilotManager.getEntry(verified.entryId);
    assert.equal(entry?.message?.toolCallId, "pilot-read");
    assert.deepEqual([handoffClassifications - before[0], handoffDiagnoses - before[1]], [1, 1]);
    assert.equal((await api("events", pilotScope)).events.length, 1);
    t.diagnostic(JSON.stringify({pilot:"opt-in owned session with real local Bash/read and scripted models", labeledPositive:1, labeledNegative:0,
      reviewedUseful:1, verifiedResumptions:1, nextStepEntry:verified.entryId, repeatedHandoffs:0, classifierCalls:1, diagnosisCalls:1,
      ownerModelCalls:executionRequests, modelCostUsd:0, draftWallMs:Math.round(draftMs)}));
  }
  const restartedWeb = await consoleServer(t, ownerDir);
  await open(restartedWeb, "/supervisor/settings");
  await enabled(true);
  for (const scenario of scenarioInputs) assert.equal(await checked("#supervisor-" + scenario), "true");
  if (captures) await browser("screenshot", join(captures, "1083-supervisor-settings.png"), "--full");
  await browser("set", "viewport", "390", "844");
  if (captures) await browser("screenshot", join(captures, "1083-supervisor-settings-mobile.png"), "--full");
  const overflow = await browser("eval", `JSON.stringify({width:innerWidth, scroll:document.documentElement.scrollWidth,
    overflow:[...document.querySelectorAll('main *')].filter(el => el.getBoundingClientRect().right > innerWidth + 1).map(el => el.tagName + '.' + el.className)})`);
  const metrics = JSON.parse(JSON.parse(overflow));
  assert.equal(metrics.scroll, metrics.width, overflow);
});
