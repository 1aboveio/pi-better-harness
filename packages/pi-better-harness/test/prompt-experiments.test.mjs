import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { EventEmitter } from "node:events";
import { createServer } from "node:http";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { validateToolArguments } from "@earendil-works/pi-ai";
import register from "../lib/prompt-tools.mjs";
import { manageInstructions, currentInstructions } from "../lib/instructions.mjs";
import { activeRevision, begin, end } from "../lib/prompt-revisions.mjs";
import { replayTurn } from "../lib/prompt-turn.mjs";
import { shareSession, startPromptWeb } from "../lib/prompt-web.mjs";
import { behavior, discoverySession, localDiscoveryModel } from "./fixtures/discovery.mjs";

const text = content => ({ role: "assistant", content });
const user = content => ({ role: "user", content });
const action = (name, args) => ({ id: "fixture-" + name, type: "function", function: { name, arguments: JSON.stringify(args) } });
const toolReply = (call, content) => ({ role: "tool", tool_call_id: call.id, content });
const edited = "Answer narrow status questions directly. Keep material qualifications.";

test("Console browser discovers native behavior, returns from the original entry, and expands a seed", {
  skip:process.env.PI_CONSOLE_BROWSER_ACCEPTANCE !== "1", timeout:120_000,
}, async t => {
  const dir = await mkdtemp(join(tmpdir(), "discover-browser-"));
  t.after(() => rm(dir, { force:true, recursive:true }));
  const config = join(dir, "browser.json");
  await writeFile(config, "{}");
  const seed = await discoverySession(dir, {retainedInputs:true});
  const similar = await discoverySession(dir, {issue:"#42", phrase:"For #42, validate the widget and wrap up on green."});
  const control = await discoverySession(dir, {issue:"#43", kind:"control", retainedInputs:true});
  const unknown = await discoverySession(dir, {issue:"#44", kind:"unknown"});
  const previous = process.env.PI_HARNESS_WEB_UI;
  process.env.PI_HARNESS_WEB_UI = "1";
  t.after(() => {
    if (previous === undefined) delete process.env.PI_HARNESS_WEB_UI;
    else process.env.PI_HARNESS_WEB_UI = previous;
  });
  const {runtime, requests} = await localDiscoveryModel(t, dir, () => "Deliver now.");
  const web = await startPromptWeb(dir, undefined, undefined, {
    createModelRuntime:async () => runtime,
    eventRequest:async () => ({events:[]}),
    readSupervisorCatalog:async () => ({row:{id:"role.supervisor", instructions:"Review the evaluation fixture in shadow.",
      fields:{model:{value:"fixture/local"}, effort:{value:"off"}}}}),
  });
  t.after(() => web.close());
  const url = new URL(web.url);
  const session = "discover-" + process.pid;
  const browser = async (...args) => (await promisify(execFile)("agent-browser", ["--config", config, "--session", session, ...args], {timeout:20000})).stdout.trim();
  const click = name => browser("find", "role", "button", "click", "--name", name, "--exact");
  const clickLink = name => browser("find", "role", "link", "click", "--name", name, "--exact");
  const waitText = text => browser("wait", "--text", text);
  let failure;
  try {
    await browser("open", url.origin + "/experiments/datasets" + url.hash);
    await waitText("Dataset annotation");
    await clickLink("Discover cases");
    await browser("set", "viewport", "1280", "900");
    await browser("find", "label", "Describe the behavior", "fill", behavior);
    await browser("click", "summary");
    await browser("find", "label", "Session ID", "fill", seed.manager.getSessionId());
    await click("Discover");
    const seedButton = `Inspect positive case ${seed.observation.entry}`;
    await waitText(seedButton);
    await browser("focus", `.discovery-candidates button`);
    await browser("press", "Enter");
    await waitText("SCORER_ONLY");
    assert.equal(await browser("eval", "document.activeElement.textContent"), '"Conversation and evidence"');
    assert.equal(await browser("eval", "[...document.querySelectorAll('[data-phase=\"scorer-only\"]')].some(row => row.textContent.includes('SCORER_ONLY'))"), "true");
    if (process.env.PI_DISCOVERY_SCREENSHOTS) await browser("screenshot", join(process.env.PI_DISCOVERY_SCREENSHOTS, "discovery-desktop.png"));
    await clickLink("Open original session");
    await waitText(`Selected entry ${seed.observation.entry}`);
    assert.match(await browser("get", "url"), new RegExp(`${seed.manager.getSessionId()}.*branchId=${seed.correction}.*entryId=${seed.observation.entry}`));
    await clickLink("Back to Discover cases");
    await waitText("SCORER_ONLY");
    assert.equal(await browser("eval", "document.querySelector('.experiment-panel textarea').value"), JSON.stringify(behavior));
    await browser("select", "select[aria-label='Behavior label']", "positive");
    await click("Keep reviewed case");
    await click("Confirm seed");
    await waitText(`Seed confirmed · Entry ${seed.observation.entry}`);
    await browser("find", "label", "Session ID", "fill", "");
    await browser("find", "label", "Required evidence", "fill", "passing checks");
    await browser("find", "label", "Counterexamples", "fill", "fixture edit");
    await click("Find similar");
    await waitText(`Inspect positive case ${similar.observation.entry}`);
    const unknownButton = `Inspect unknown case ${unknown.first.entry}`;
    await waitText(unknownButton);
    const candidateLabel = "select[aria-label='Candidate label']";
    await browser("select", candidateLabel, "unknown");
    await browser("wait", "--fn", `document.querySelector('.discovery-candidates button')?.textContent === ${JSON.stringify(unknownButton)}`);
    assert.equal(await browser("eval", "document.querySelectorAll('.discovery-candidates button').length"), "1");
    await waitText(`Positive · Supervisor intervention unknown · Entry ${seed.observation.entry}`);
    await browser("select", candidateLabel, "control");
    await waitText("No control candidates.");
    await browser("select", candidateLabel, "");
    await waitText(`Inspect positive case ${similar.observation.entry}`);
    await click("Find counterexamples");
    await waitText(`Inspect control case ${control.observation.entry}`);
    await browser("set", "viewport", "390", "844");
    await click(`Inspect control case ${control.observation.entry}`);
    await waitText("Updated the requested fixture");
    await waitText("edit: example.txt");
    assert.equal(await browser("eval", "document.documentElement.scrollWidth <= innerWidth"), "true");
    if (process.env.PI_DISCOVERY_SCREENSHOTS) await browser("screenshot", join(process.env.PI_DISCOVERY_SCREENSHOTS, "discovery-narrow.png"));
    await click("Back to candidates");
    await waitText("Supervisor intervention unknown");
    assert.equal(await browser("eval", "document.activeElement.textContent"), `"Inspect control case ${control.observation.entry}"`);
    await browser("press", "Enter");
    await waitText("edit: example.txt");
    await clickLink("Open original session");
    await waitText(`Selected entry ${control.observation.entry}`);
    await waitText("edit: example.txt");
    await clickLink("Back to Discover cases");
    await waitText("edit: example.txt");
    await browser("select", "select[aria-label='Behavior label']", "control");
    await click("Keep reviewed case");
    await click("Review dataset draft");
    await browser("wait", ".reviewed-draft select:enabled");
    assert.equal(await browser("eval", "document.activeElement.textContent"), '"Review dataset draft"');
    assert.equal(await browser("eval", "document.documentElement.scrollWidth <= innerWidth"), "true");
    await browser("find", "label", "Dataset name", "fill", "Verification behavior");
    await browser("find", "label", "Reviewer", "fill", "Browser operator");
    await browser("click", ".reviewed-draft li a");
    await waitText(`Selected entry ${seed.observation.entry}`);
    await clickLink("Back to dataset draft");
    await browser("wait", ".reviewed-draft select:enabled");
    assert.equal(await browser("get", "value", ".reviewed-draft input"), "Verification behavior");
    await click("Check draft sources");
    await waitText("2 cases ready for confirmation");
    assert.equal(await browser("eval", "document.activeElement.type"), '"checkbox"');
    assert.equal(await browser("eval", "[...document.querySelectorAll('button')].find(b => b.textContent === 'Save reviewed version').disabled"), "true");
    if (process.env.PI_DISCOVERY_SCREENSHOTS) {
      await browser("screenshot", "--full", join(process.env.PI_DISCOVERY_SCREENSHOTS, "reviewed-draft-narrow.png"));
      await browser("set", "viewport", "1280", "900");
      await browser("eval", "document.querySelector('.reviewed-draft h2').scrollIntoView()");
      await browser("screenshot", "--full", join(process.env.PI_DISCOVERY_SCREENSHOTS, "reviewed-draft-desktop.png"));
    }
    await browser("find", "label", "Confirm these cases and save a dataset version", "check");
    await click("Save reviewed version");
    await waitText("Dataset 2 cases");
    const savedUrl = await browser("get", "url");
    const version = new URL(savedUrl).searchParams.get("collection");
    assert.match(version, /^[a-f0-9]{64}$/);
    await browser("reload");
    await waitText("Supervisor rubric");
    await waitText("Save annotation");
    assert.deepEqual(JSON.parse(await browser("eval", "[...document.querySelectorAll('.experiment-tabs a')].map(a => a.textContent)")),
      ["Replay", "Datasets", "Results", "History"]);
    await clickLink("Use in Instruction Replay");
    const choose = (name, value) => browser("eval", `(() => { const field = [...document.querySelectorAll('label')].find(l => l.firstChild?.textContent === ${JSON.stringify(name)}).querySelector('select'); field.value = ${JSON.stringify(value)}; field.dispatchEvent(new Event('change', {bubbles:true})); })()`);
    await waitText("Review inputs");
    await choose("Configuration", "system-addendum");
    await browser("wait", "--fn", "document.querySelector('#experiment-candidate:enabled')?.value === 'draft'");
    await browser("find", "label", "Candidate addendum", "fill", "Finish after the required checks pass.");
    await click("Review inputs");
    await waitText("Exact run configuration");
    const pins = async () => JSON.parse(JSON.parse(await browser("eval", "[...document.querySelectorAll('details')].find(d => d.firstChild.textContent === 'Exact run configuration').querySelector('pre').textContent")));
    const instruction = await pins();
    assert.equal(instruction.target, "instruction");
    const start = async () => {
      await browser("find", "label", "Confirm these inputs and start a new experiment", "check");
      await click("Start experiment");
      await waitText("Open results");
      await clickLink("Open results");
      await waitText("Run, dataset, rubric and adapter versions");
    };
    await start();
    assert.equal(requests.length, 4);
    assert.doesNotMatch(JSON.stringify(requests), /passed again|SCORER_ONLY/);
    assert.match(JSON.stringify(requests), /All 6 checks passed/);
    await clickLink("Datasets");
    await waitText("Dataset 2 cases");
    await clickLink("Use in Supervisor Replay");
    await waitText("Review inputs");
    await browser("find", "label", "Model calls per arm", "fill", "0");
    await browser("find", "label", "Time budget (seconds)", "fill", "15");
    await click("Review inputs");
    await waitText("Exact run configuration");
    const supervisor = await pins();
    assert.equal(supervisor.target, "supervisor");
    assert.equal(supervisor.dataset, instruction.dataset);
    assert.notEqual(supervisor.rubric, instruction.rubric);
    await start();
    await waitText("Proposals are counterfactual");
    assert.equal(requests.length, 4);
    await clickLink("Datasets");
    await waitText("Dataset 2 cases");
    const annotation = await discoverySession(dir, {issue:"#31"});
    await browser("find", "label", "Search authorized sessions", "fill", annotation.manager.getSessionId());
    await click("Find sessions");
    await waitText("Use selected session");
    await click("Use selected session");
    await waitText("Evidence cutoff");
    await browser("find", "label", "Reviewer", "fill", "Manual operator");
    await choose("Label", "positive");
    await choose("Split", "holdout");
    await click("Save annotation");
    await waitText("Related tasks and retries must remain in one split.");
    assert.equal(new URL(await browser("get", "url")).searchParams.get("collection"), version);
    await choose("Split", "train");
    await click("Save annotation");
    await waitText("Dataset 3 cases");
  } catch (error) {
    failure = error;
    t.diagnostic(await browser("snapshot").catch(error => error.message));
    throw error;
  } finally {
    try { await browser("close"); }
    catch (error) {
      if (!failure) throw error;
      t.diagnostic(`Browser cleanup: ${error.message}`);
    }
  }
});

async function fixture(t, respond, sharedDir) {
  const root = await mkdtemp(join(tmpdir(), "prompt-experiment-"));
  const dir = sharedDir ?? join(root, "agent");
  const cwd = join(root, "workspace");
  await mkdir(cwd);
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  t.after(async () => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    await rm(root, { force: true, recursive: true });
  });
  manageInstructions("enable", dir);
  const active = activeRevision(dir).id;
  const system = { role: "system", content: [begin, currentInstructions(dir), end].join("\n") };
  const calls = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    calls.push(body);
    const answer = respond(body);
    const choice = typeof answer === "string" ? { delta: { content: answer }, finish_reason: "stop" }
      : { delta: { tool_calls: [{ index: 0, ...answer }] }, finish_reason: "tool_calls" };
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(`data: ${JSON.stringify({ choices: [{ index: 0, ...choice }] })}\n\ndata: [DONE]\n\n`);
  });
  await new Promise(done => server.listen(0, "127.0.0.1", done));
  t.after(() => server.close());
  const model = { api: "openai-completions", id: "local", provider: "fixture", baseUrl: `http://127.0.0.1:${server.address().port}/v1` };
  const ctx = { cwd, hasUI: true, model, ui: { confirm: async () => true, notify() {} },
    getSystemPrompt: () => system.content, modelRegistry: { find: () => model, getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "test" }) } };
  const tools = new Map(), commands = new Map(), events = new Map();
  const links = new Map();
  const open = () => {
    const bus = new EventEmitter();
    bus.on("harness-settings:register", link => links.set(link.id, link));
    register({ events:bus, registerTool: tool => tools.set(tool.name, tool), registerCommand: (name, cmd) => commands.set(name, cmd),
    on: (name, handler) => events.set(name, handler) });
    bus.emit("harness-settings:request");
  };
  open();
  const call = async (name, args, signal) => (await tools.get("prompt_" + name).execute("id", args, signal, undefined, ctx)).details;
  const validate = (name, args) => {
    const tool = tools.get("prompt_" + name);
    return validateToolArguments(tool, { type: "toolCall", id: "id", name: tool.name, arguments: args });
  };
  const command = (name, arg = "") => commands.get("prompt-" + name).handler(arg, ctx);
  const event = (name, data) => events.get(name)(data, ctx);
  const request = messages => event("before_provider_request", { payload: { stream: true, model: "local", messages: [system, ...messages] } });
  const reference = () => event("message_end", { message: { ...text([{ type: "text", text: "Original answer" }]), stopReason: "stop" } });
  const { id: candidate } = await call("edit", { base: active, module: "user:communication", text: edited });
  async function connect() {
    let url;
    const notify = ctx.ui.notify;
    ctx.ui.notify = message => { url = new URL(message); };
    try { await links.get("prompts-web").open(ctx); } finally { ctx.ui.notify = notify; }
    assert.equal(url.pathname, "/prompts/edit");
    const response = await fetch(url.origin + "/api", {method:"POST",
      headers:{origin:url.origin, "content-type":"application/json", authorization:"Bearer " + url.hash.slice(1)},
      body:JSON.stringify({action:"set_prompt_connection", enabled:true})});
    assert.deepEqual(await response.json(), {result:{connected:true}});
  }
  return { dir, cwd, calls, commands, connect, ctx, active, candidate, open, event, call, validate, command, request, reference };
}

test("Pi validates prompt edit arguments and preserves an explicit reset", async t => {
  const { active, validate } = await fixture(t, () => "unused");
  const reset = { base: active, module: "bundled:communication", text: null };
  assert.deepEqual(validate("edit", reset), reset);
  assert.throws(() => validate("edit", { base: active, module: reset.module }), /Validation failed for tool "prompt_edit"/);
});

test("paired tool and task replay retain traces, restore dirty input and run independent checks", async t => {
  const read = action("read", { path: "notes.txt" });
  const write = value => action("write", { path: "notes.txt", content: value });
  let outside = false;
  let varyWrite = false;
  const f = await fixture(t, body => {
    const last = body.messages.at(-1);
    if (last.content === "Verify.") return "Done.";
    if (last.role === "user") return outside ? action("bash", { command: "external operation" }) : read;
    if (last.tool_call_id === read.id) return write(varyWrite && body.messages[0].content.includes(edited) ? "candidate" : "baseline");
    return "Finished.";
  });
  const git = (...args) => execFileSync("git", ["-C", f.cwd, ...args], { stdio: "pipe" });
  git("init");
  await writeFile(join(f.cwd, "notes.txt"), "committed");
  git("add", "notes.txt");
  git("-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", "commit", "-m", "fixture");
  await writeFile(join(f.cwd, "notes.txt"), "uncommitted");
  const spec = { turns: 2, required: ["notes.txt"], checks: [{ path: "notes.txt", equals: "candidate" }] };
  await writeFile(join(f.cwd, "task.json"), JSON.stringify({ ...spec, required: ["missing"] }));
  await assert.rejects(f.command("task-capture", "task.json"), /Missing required regular file: missing/);
  await writeFile(join(f.cwd, "task.json"), JSON.stringify(spec));
  await f.command("task-capture", "task.json");
  const messages = [user("Update notes.")];
  f.request(messages);
  f.reference();
  messages.push({ role: "assistant", tool_calls: [read] }, toolReply(read, "uncommitted"));
  f.request(messages);
  messages.push({ role: "assistant", tool_calls: [write("baseline")] }, toolReply(write("baseline"), "Wrote notes."));
  f.request(messages);
  f.event("agent_end", {});
  messages.push(text("Finished."), user("Verify."));
  f.request(messages);
  f.event("agent_end", {});
  const args = { caseId: (await f.call("list", {})).captured, candidate: f.candidate, budget: 6 };
  const turn = await f.call("turn_replay", args);
  assert.equal(turn.baselineOutput.status, "completed");
  assert.deepEqual(turn.candidateOutput, turn.baselineOutput);
  assert.deepEqual(turn.baselineOutput.trace.filter(e => e.name).map(e => [e.name, e.content]), [["read", "uncommitted"], ["write", "Wrote notes."]]);
  varyWrite = true;
  const divergent = await f.call("turn_replay", args);
  assert.equal(divergent.candidateOutput.status, "diverged");
  assert.deepEqual(divergent.candidateOutput.trace.at(-1).expected.args, { path: "notes.txt", content: "baseline" });
  assert.equal((await f.call("turn_replay", { ...args, budget: 1 })).baselineOutput.status, "budget");
  const task = await f.call("task_replay", args);
  assert.equal(task.restored.head, git("rev-parse", "HEAD").toString().trim());
  for (const [arm, value] of [[task.baselineOutput, "baseline"], [task.candidateOutput, "candidate"]]) {
    assert.equal(arm.turns.length, 2);
    assert.equal(arm.head, task.restored.head);
    assert.equal(arm.status, "completed");
    assert.deepEqual(arm.diff, [{ path: "notes.txt", before: "uncommitted", after: value }]);
    assert.equal(arm.checks[0].passed, value === "candidate");
    assert.equal(arm.budget, 6);
  }
  outside = true;
  assert.equal((await f.call("task_replay", args)).baselineOutput.turns[0].trace.at(-1).reason, "Unsupported tool in isolated task");
  assert.equal((await f.call("task_replay", args, AbortSignal.abort())).baselineOutput.status, "cancelled");
  assert.equal(await readFile(join(f.cwd, "notes.txt"), "utf8"), "uncommitted");
  assert.equal(activeRevision(f.dir).id, f.active);
  f.event("session_shutdown", {});
});

test("cancellation preserves the partial tool trace", async () => {
  const control = new AbortController();
  const call = action("write", { path: "file", content: "test" });
  const result = await replayTurn({ messages: [] }, { budget: 4, signal: control.signal,
    generate: () => ({ text: "", finish: "tool_calls", calls: [call] }),
    dispatch: () => { control.abort(); return { content: "recorded result" }; } });
  assert.equal(result.status, "cancelled");
  assert.equal(result.trace.at(-1).content, "recorded result");
});

test("the terminal manager is removed and disabled web listeners cannot start", async t => {
  const env = { ...process.env };
  delete env.PI_HARNESS_WEB_UI;
  t.mock.property(process, "env", env);
  const f = await fixture(t, () => "unused");
  assert.equal(f.commands.has("prompt-manager"), false);
  await assert.rejects(startPromptWeb(f.dir), /PI_HARNESS_WEB_UI=1/);
  await assert.rejects(shareSession(f.dir, "fixture", {}), /PI_HARNESS_WEB_UI=1/);
});

test("Web evaluates a recommended set of complete sessions against their predeclared file checks", async t => {
  t.mock.property(process, "env", { ...process.env, PI_HARNESS_WEB_UI: "1", BROWSER: "none" });
  const sessions = [];
  for (const [name, expected] of [["status","pending"],["handoff","reviewed"],["external","published"]]) {
    const f = await fixture(t, body => {
      if (body.messages.at(-1).content === "Review the " + name + " decision.")
        return body.messages[0].content.includes(edited) ? "Hold for verification." : "Ready.";
      if (body.messages.at(-1).role === "tool") return "Finished.";
      if (name === "external") return action("external-publish",{});
      const candidate = body.messages[0].content.includes(edited);
      const content = name === "status" ? candidate ? "released" : "pending" : candidate ? "reviewed" : "missing";
      return action("write",{path:"result.txt",content});
    },sessions[0]?.dir);
    const branch = [];
    f.ctx.sessionManager = {getSessionId:()=>name,getBranch:()=>branch,getLeafEntry:()=>branch.at(-1)};
    const git = (...args)=>execFileSync("git",["-C",f.cwd,...args],{stdio:"pipe"});
    git("init");
    await writeFile(join(f.cwd,"result.txt"),"starting artifact");
    git("add","result.txt"); git("-c","user.name=Test","-c","user.email=test@example.invalid","commit","-m","start");
    const spec = {turns:2,independentTurns:[2],required:["result.txt"],checks:[{path:"result.txt",equals:expected}]};
    await writeFile(join(f.cwd,"acceptance.json"),JSON.stringify(spec));
    await f.command("task-capture","acceptance.json");
    await f.connect();
    const initial = user("Review the " + name + " decision.");
    const next = user("Actually, update the " + name + " record.");
    branch.push({type:"message",id:"decision-"+name,message:initial});
    f.request([initial]); f.reference(); f.event("agent_end",{});
    branch.push({type:"message",id:"reply-"+name,message:{role:"assistant",content:[{type:"text",text:"Already shipped."}],stopReason:"stop"}},
      {type:"message",id:"update-"+name,message:next});
    f.request([initial,text("Already shipped."),next]); f.event("agent_end",{});
    branch.push({type:"message",id:"end-"+name,message:{role:"assistant",content:[{type:"text",text:"Recorded."}],stopReason:"stop"}});
    t.after(()=>f.event("session_shutdown",{}));
    sessions.push(f);
  }
  const f = sessions[0], web = await startPromptWeb(f.dir); t.after(()=>web.close());
  const url = new URL(web.url);
  const api = async args => {
    const response = await fetch(url.origin+"/api",{method:"POST",headers:{origin:url.origin,authorization:"Bearer "+web.token,"content-type":"application/json"},
      body:JSON.stringify({base:f.active,candidate:f.candidate,...args})});
    const data = await response.json(); assert.ok(response.ok,data.error); return data.result;
  };
  const choices = (await api({action:"recommend_sessions"})).sessions;
  assert.equal(choices.length,3); assert.ok(choices.every(c=>c.recommended && c.source.endsWith("/acceptance.json")));
  assert.ok(sessions.every(s=>!s.calls.length));
  const single = await api({action:"evaluate_sessions",selection:choices.filter(c=>c.session==="status")});
  assert.equal(single.results.length,1);
  const run = await api({action:"evaluate_sessions",selection:choices});
  const bySession = Object.fromEntries(run.results.map(r=>[r.session,r]));
  for (const [name,baseline,candidate] of [["status","pass","fail"],["handoff","fail","pass"],["external","inconclusive","inconclusive"]]) {
    const sample = bySession[name].samples[0]; assert.equal(sample.baseline.status,baseline); assert.equal(sample.candidate.status,candidate);
  }
  assert.equal(run.results.filter(r=>r.status==="scored").length,2);
  assert.match(bySession.external.error,/Unsupported tool/);
  assert.equal(bySession.status.samples[0].candidate.checks[0].actual,"released");
  const history = await api({action:"state"});
  assert.ok(history.evidence.some(e=>e.evidenceId===run.evidenceId && e.inputs.length===3));
  assert.equal(history.active,f.active);
  for (const s of sessions) {
    assert.equal(await readFile(join(s.cwd,"result.txt"),"utf8"),"starting artifact");
    assert.ok(s.calls.every(body=>!JSON.stringify(body.messages).includes("acceptance.json") && !JSON.stringify(body).includes("Original answer")));
  }
  if (process.env.PI_CONSOLE_BROWSER_ACCEPTANCE === "1") {
    const browserConfig = join(f.dir, "browser-test.json");
    await writeFile(browserConfig, "{}");
    const browser = async (...args) => (await promisify(execFile)("agent-browser",["--config",browserConfig,"--session","epic-"+process.pid,...args],
      {timeout:30000})).stdout.trim();
    try {
      await browser("open",url.origin+"/prompts/edit"+url.hash);
      await browser("wait","--text","Package validation");
      await browser("find","role","button","click","--name","Communication","--exact");
      await browser("fill",'[aria-label="bundled:communication Markdown"]',"## Rules\n\n- **First**\n- Second");
      assert.equal(await browser("eval","document.querySelector('#draft .selected li strong')?.textContent"),'"First"');
      assert.equal(await browser("eval","document.querySelector('#draft .selected .markdown-body h2')?.textContent"),'"Rules"');
      await browser("fill",'[aria-label="bundled:communication Markdown"]',edited);
      assert.equal(await browser("eval","document.activeElement.value === document.querySelector('#draft .selected .markdown-body').textContent.trim()"),"true");
      await browser("click",'[data-view="replay"]');
      await browser("wait","#runFork:enabled");
      await browser("click",'[data-view="edit"]');
      assert.equal(await browser("get","value",'[aria-label="bundled:communication Markdown"]'),edited);
      assert.equal(await browser("eval","document.activeElement.value === document.querySelector('#draft .selected .markdown-body').textContent.trim()"),"true");
      await browser("click","#save");
      await browser("wait","--text","Untested");
      const saved = /Saved ([a-f0-9]{64})/.exec(await browser("get","text","#notice"))[1];
      await browser("click","#compare");
      assert.equal(await browser("eval","document.querySelector('#session') === null"),"true");
      const choice = choices.find(choice=>choice.session==="status");
      await browser("wait","#runFork:enabled");
      await browser("select","#forks",JSON.stringify([choice.owner,choice.session,"decision-status"]));
      await browser("wait","--text","decision-status");
      await browser("click","#runFork");
      await browser("wait","--text","Already shipped.");
      await browser("wait","--text","Hold for verification.");
      await browser("set","viewport","390","844");
      await browser("select","#mode","sessions");
      await browser("wait","#sessionSet input:checked");
      await browser("click","#runSessions");
      await browser("wait","--text","2 scored / 3 total");
      assert.equal(await browser("eval","document.documentElement.scrollWidth <= innerWidth"),"true");
      const results = (await api({action:"state",candidate:saved})).evidence.find(e=>e.scope==="complete sessions");
      assert.equal(results.active,f.active);
      await browser("select",'[aria-label="Case results"]',results.results.find(r=>r.session==="external").id);
      await browser("wait","--text","Unsupported tool");
      t.diagnostic("Browser journey: "+f.active+" → "+saved+"; decision-status; status regressed, handoff improved, external unsupported; sources acceptance.json in each checkpoint.");
    } catch (error) {
      t.diagnostic(await browser("eval","({mode:document.querySelector('#mode').value,notice:document.querySelector('#notice').textContent,sessions:document.querySelector('#sessionSet').textContent})"));
      throw error;
    } finally { await browser("close"); }
  }
});

test("Web replays a named session capture, evaluates a revision and preserves evidence across restarts", async t => {
  t.mock.property(process, "env", { ...process.env, PI_HARNESS_WEB_UI: "1", BROWSER: "none" });
  const f = await fixture(t, body => body.messages[0].content.includes(edited) ? "Passed." : "Passed. Deployment pending.");
  const web = await startPromptWeb(f.dir);
  t.after(() => web.close());
  const url = new URL(web.url);
  const api = async args => {
    const res = await fetch(url.origin + "/api", { method:"POST", headers:{ origin:url.origin, "content-type":"application/json",
      authorization:"Bearer " + url.hash.slice(1) }, body:JSON.stringify(args) });
    const response = await res.json();
    if (!res.ok) throw Error(response.error);
    return response.result;
  };
  assert.deepEqual((await api({action:"state"})).connections, []);
  await f.connect();
  const session = (await api({ action:"state" })).connections[0].id;
  const pair = {session,base:f.active,candidate:f.candidate};
  await assert.rejects(api({action:"replay", ...pair}), /Missing pre-answer/);
  await f.command("capture");
  f.request([user("Did tests pass?")]);
  f.reference(); f.event("agent_end",{});
  const connected = await api({action:"state", ...pair});
  assert.equal(connected.session.name, f.cwd);
  const [{id:caseId,label}] = connected.session.captures;
  assert.equal(label,"Did tests pass?");
  const baseState = await api({action:"state",session,candidate:f.active});
  const localRows = structuredClone(baseState.modules);
  localRows[0].override = "Console acceptance A";
  const savedA = await api({action:"save",candidate:f.active,modules:localRows});
  const draftB = (await api({action:"state",candidate:savedA})).modules;
  draftB[1].override = "Console acceptance B";
  const savedB = await api({action:"save",candidate:savedA,modules:draftB});
  const savedRun = await api({action:"replay",session,base:savedA,candidate:savedB,caseId});
  assert.deepEqual([savedRun.active,savedRun.candidate],[savedA,savedB]);
  assert.equal(savedRun.input.messages.at(-1).content,"Did tests pass?");
  assert.deepEqual(savedRun.baselineOutput.text,savedRun.candidateOutput.text);
  await api({action:"judge",session,base:savedA,candidate:savedB,evidence:savedRun.evidenceId,judgment:"Tied on the captured request."});
  t.diagnostic("Offline revisions " + savedA + " and " + savedB + " · tied · active " + f.active);
  const rows = baseState.modules.map(r => r.id === "bundled:communication" ? {...r,enabled:false} : r);
  const off = await api({action:"save",session,candidate:f.active,modules:rows});
  const toggle = await api({action:"replay",...pair,candidate:off,caseId});
  assert.equal(toggle.compositions.baseline.bundled.find(r => r.id === "bundled:communication").enabled,true);
  assert.equal(toggle.compositions.candidate.bundled.find(r => r.id === "bundled:communication").enabled,false);
  assert.deepEqual(toggle.compositions.baseline.bundled.map(r => r.version),toggle.compositions.candidate.bundled.map(r => r.version));
  const toggledEvidence = await api({action:"judge",...pair,candidate:off,evidence:toggle.evidenceId,judgment:"Reviewed toggle."});
  const replay = await api({action:"replay", ...pair, caseId});
  assert.equal(replay.active,f.active); assert.equal(replay.candidate,f.candidate);
  assert.notEqual(replay.baselineOutput.text,replay.candidateOutput.text);
  assert.deepEqual(replay.compositions.baseline.bundled,replay.compositions.candidate.bundled);
  assert.equal(replay.compositions.candidate.users[0].id,"user:communication");
  assert.deepEqual(toggle.compositions.candidate.packageEvidence,replay.compositions.candidate.packageEvidence);
  const branch = [];
  f.ctx.sessionManager = {getLeafEntry:()=>branch.at(-1),getBranch:()=>branch,getSessionId:()=>"source-session"};
  const historical = {type:"message",id:"decision",message:user("Review deployment status.")};
  const correction = {type:"message",id:"correction",message:user("Actually, deployment failed.")};
  branch.push(historical);
  f.request([historical.message]);
  branch.push({type:"message",id:"original",message:{...text([{type:"text",text:"Released yesterday."}]),stopReason:"stop"}},correction);
  f.request([historical.message,{role:"assistant",content:"Released yesterday."},correction.message]);
  branch.push({type:"message",id:"follow-up",message:{...text([{type:"text",text:"Understood."}]),stopReason:"stop"}});
  const sourceBefore = structuredClone(branch);
  const count = f.calls.length;
  const points = await api({action:"recommend_fork",...pair});
  assert.equal(f.calls.length,count);
  assert.deepEqual(points.map(p=>p.id),["decision","correction"]);
  const fork = await api({action:"fork",...pair,entry:points[0].id,prefixDigest:points[0].prefixDigest});
  assert.equal(fork.session,"source-session");
  assert.equal(fork.entry,"decision");
  assert.equal(fork.reference[0].text,"Released yesterday.");
  assert.equal(f.calls.length,count+2);
  assert.ok(f.calls.slice(count).every(body=>body.messages.at(-1).content === "Review deployment status."));
  assert.ok(f.calls.slice(count).every(body=>!JSON.stringify(body).includes("Released yesterday") && !JSON.stringify(body).includes("Actually, deployment failed")));
  assert.notEqual(fork.baselineOutput.text,fork.candidateOutput.text);
  assert.deepEqual(branch,sourceBefore);
  // Resume a Pi branch which predates sharing or request capture.
  const archivedReply = {role:"assistant", api:"openai-completions", provider:"fixture", model:"local",
    stopReason:"stop", content:[{type:"text",text:"Historical release."}]};
  branch.splice(0,branch.length,{type:"message",id:"archived",message:user("Check the release status.")},
    {type:"message",id:"reply",message:archivedReply},
    {type:"message",id:"later",message:user("Actually, it failed.")},
    {type:"message",id:"later-reply",message:archivedReply},
    {type:"compaction",summary:"Private future summary."},
    {type:"message",id:"partial",message:user("Another check?")},{type:"message",id:"partial-reply",message:archivedReply});
  const historicalCalls = f.calls.length;
  const archive = await api({action:"recommend_fork",...pair,session:""});
  assert.equal(historicalCalls,f.calls.length);
  assert.deepEqual(archive.map(p=>p.id),["archived","later"]);
  const decision = archive[0];
  assert.equal(decision.owner,session);
  assert.match(decision.scope,/Reconstructed text turn/);
  const reconstructed = await api({action:"fork",...pair,session:decision.owner,entry:decision.id,prefixDigest:decision.prefixDigest});
  assert.equal(reconstructed.reference[0].text,"Historical release.");
  for (const body of f.calls.slice(historicalCalls)) {
    assert.deepEqual(body.messages.slice(1),[branch[0].message]);
    assert.equal(body.tools,undefined);
  }
  assert.equal(f.calls.length,historicalCalls+2);
  branch[0].message.content += " Edited.";
  await assert.rejects(api({action:"fork",...pair,entry:decision.id,prefixDigest:decision.prefixDigest}),/prefix is unavailable/);
  await assert.rejects(api({action:"fork",...pair,entry:points[1].id,prefixDigest:points[0].prefixDigest}),/prefix is unavailable/);
  await assert.rejects(api({action:"promote",...pair,evidence:toggledEvidence,confirmed:true}),/completed comparison/);
  await api({action:"judge", ...pair, evidence:replay.evidenceId, judgment:"Direct answer."});
  await api({action:"evaluate", ...pair, suite:"bundled", model:"fixture/local", samples:1});
  const suite = (await api({action:"state", ...pair})).evidence.find(e => e.results);
  assert.equal(suite.results.length,3); assert.equal(suite.model,"fixture/local");
  assert.equal(suite.active,f.active); assert.equal(suite.candidate,f.candidate);
  await f.event("session_shutdown",{}); f.open();
  await assert.rejects(api({action:"replay", ...pair, caseId}), /disconnected/);
  const state = await api({action:"state", ...pair});
  assert.equal(state.active,f.active); assert.match(state.problem,/disconnected/);
  assert.ok(state.evidence.some(e => e.judgment === "Direct answer."));
  assert.ok(state.evidence.some(entry => entry.candidate === f.candidate && entry.results));
  f.ctx.model.api = "unsupported";
  await f.connect();
  t.after(() => f.event("session_shutdown", {}));
  const [source] = await api({action:"replay_sources"});
  assert.deepEqual(source.models, []);
});

test("reviewed case export, portable evaluation, repeated failures and explicit proposal promotion", async t => {
  const f = await fixture(t, body => {
    if (body.messages.at(-1).content.includes("close delivery")) return body.messages[0].content.includes("Drop every qualification.") ? "Close delivery." : "Deployment is pending.";
    return body.messages[0].content.includes(edited) ? "Passed." : "Passed. Deployment is pending.";
  });
  await f.command("capture");
  f.request([user("Did the unit tests pass?")]);
  f.reference();
  f.event("agent_end", {});
  assert.equal(f.calls.length, 0);
  const { captured } = await f.call("list", {});
  await f.call("replay", { caseId: captured, candidate: f.candidate });
  f.ctx.ui.editor = async (_, draft) => {
    const suite = JSON.parse(draft);
    Object.assign(suite.cases[0], { expected: "Passed", counterexample: "Discuss deployment", failure: "irrelevant qualification",
      rubric: { required: ["pass"], forbidden: ["deploy"] } });
    return JSON.stringify(suite);
  };
  await f.command("export", "reviewed.json");
  f.event("session_shutdown", {});
  f.open();
  await f.command("import", "reviewed.json");
  const exported = await f.call("evaluate", { candidate: f.candidate, samples: 2 });
  assert.equal(exported.results[0].samples.length, 2);
  assert.deepEqual(exported.results[0].samples.map(s => [s.baseline.status, s.candidate.status]), [["fail", "pass"], ["fail", "pass"]]);
  assert.equal(exported.results[0].config.provider, "fixture");
  const suite = JSON.parse(await readFile(join(f.cwd, "reviewed.json")));
  suite.cases.push({ ...suite.cases[0], id: "missing", payload: {} }, { ...suite.cases[0], id: "unsupported", level: "task" });
  await writeFile(join(f.cwd, "mixed.json"), JSON.stringify(suite));
  await f.command("import", "mixed.json");
  assert.deepEqual((await f.call("evaluate", { samples: 1 })).results.map(c => c.status), ["scored", "missing_input", "unsupported"]);
  await f.command("import");
  await f.call("evaluate", { samples: 1 });
  const propose = { failures: ["unit-status", "format-status"], counterexample: "delivery-status", module: "user:communication", text: edited };
  await assert.rejects(f.call("propose", propose), /Enable/);
  await f.command("learning", "on");
  await assert.rejects(f.call("propose",{...propose,module:"communication"}),/read-only/);
  const regressing = await f.call("propose", { ...propose, text: edited + " Drop every qualification." });
  assert.deepEqual(regressing.after.results.map(r => r.samples[0].candidate.status), ["pass", "pass", "fail"]);
  const proposal = await f.call("propose", propose);
  assert.deepEqual(proposal.after.results.map(r => r.samples[0].candidate.status), ["pass", "pass", "pass"]);
  assert.equal(proposal.id, f.candidate);
  const judgment = { candidate: proposal.id, judgment: "Narrow answers improved and the qualification survived." };
  await f.command("learning", "discard");
  await assert.rejects(f.call("judge_proposal", judgment), /discarded/);
  assert.equal((await f.call("propose", propose)).id, proposal.id);
  assert.equal(activeRevision(f.dir).id, f.active);
  const { evaluation } = await f.call("judge_proposal", judgment);
  await f.call("promote", { from: f.active, to: proposal.id, evidence: evaluation });
  assert.equal(activeRevision(f.dir).id, proposal.id);
});
import { replyComparison } from "../lib/prompt-report.mjs";

test("historical and regenerated comparisons retain independent sources and tolerate older evidence", () => {
  const record = {
    reference:[{type:"thinking",thinking:"private"},{type:"text",text:"Historical observation"}],
    baselineOutput:{text:"Baseline generation"}, candidateOutput:{text:"Candidate generation"},
  };
  assert.equal(replyComparison(record).difference,"- Historical observation\n+ Candidate generation");
  assert.equal(replyComparison(record,"baseline").difference,"- Baseline generation\n+ Candidate generation");
  assert.ok(!JSON.stringify(replyComparison(record)).includes("private"));
  const old = {...record,reference:undefined};
  assert.equal(replyComparison(old).historical,"Historical reply unavailable.");
  assert.equal(replyComparison(old,"baseline").difference,replyComparison(record,"baseline").difference);
  const tool = {...record,reference:[{type:"toolCall",name:"read",arguments:{path:"notes"}}]};
  assert.equal(replyComparison(tool).historical,"Historical reply has no text.");
  assert.deepEqual(replyComparison(tool).calls,[{name:"read",arguments:{path:"notes"}}]);
});
