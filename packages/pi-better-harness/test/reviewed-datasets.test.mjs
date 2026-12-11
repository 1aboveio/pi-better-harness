import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import test from "node:test";
import { createConsoleExperiments } from "../lib/console-experiments.mjs";
import { createCaseDiscovery } from "../lib/case-discovery.mjs";
import { consoleExperimentSources } from "../lib/console-experiment-sources.mjs";
import { experimentStore } from "../lib/experiment-store.mjs";
import { behavior, discoverySession, localDiscoveryModel } from "./fixtures/discovery.mjs";

async function fixture(t, ports) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "reviewed-discovery-")));
  t.after(() => rm(root, {recursive:true, force:true}));
  const host = await createConsoleExperiments(root, ports);
  t.after(() => host.close());
  const call = (op, args = {}) => host.dispatch({op, ...args});
  async function found(session, options = {}) {
    const filters = {workspace:root, sessionId:session.manager.getSessionId()};
    const {id} = await call("discover-start", {definition:{behavior}, filters});
    while ((await call("discover-status", {id})).status === "running") await setImmediate();
    const [match] = (await call("discover-page", {id})).candidates;
    assert.ok(match);
    return {reference:match.reference, filters, label:match.proposedLabel,
      intervention:"required", split:"train", ...options};
  }
  return {root, call, found};
}

test("reviewed versions require confirmation, preserve native cutoffs, and serialize competing appends", async t => {
  const {root, call, found} = await fixture(t);
  const seed = await discoverySession(root, {retainedInputs:true});
  const positive = await found(seed, {contains:"Stop", expected:"Deliver once verification passes."});
  const retry = await found(await discoverySession(root), {split:"holdout", taskGroup:"renamed"});
  const unknown = await found(await discoverySession(root, {kind:"unknown", issue:"#32"}), {contains:"Stop"});
  const control = await found(await discoverySession(root, {kind:"control", issue:"#33"}), {intervention:"unnecessary"});
  const draft = cases => ({name:"Reviewed behavior", reviewer:"Operator", cases});
  const conflict = await call("review-draft", draft([positive, retry]));
  assert.equal(conflict.id, undefined);
  assert.match(conflict.rows[1].reason, /retries must remain in one split/);
  const duplicate = await call("review-draft", draft([positive, positive]));
  assert.equal(duplicate.id, undefined);
  assert.match(duplicate.rows[1].reason, /overlaps/);
  for (const source of [{...positive.reference.source, scope:"foreign"},
    {...positive.reference.source, cutoff:new Date(Date.now() + 60_000).toISOString()}]) {
    const blocked = await call("review-draft", draft([{...positive, reference:{...positive.reference, source}}]));
    assert.equal(blocked.id, undefined);
    assert.equal(blocked.rows[0].available, false);
  }
  const checked = await call("review-draft", draft([positive, unknown]));
  await assert.rejects(call("save-draft", {id:checked.id}), /Explicit dataset confirmation/);
  assert.deepEqual(await call("collections"), []);
  const saved = await call("save-draft", {id:checked.id, confirmed:true});
  assert.equal((await call("save-draft", {id:checked.id, confirmed:true})).version, saved.version);
  const opened = await call("collection", saved);
  assert.equal(opened.dataset.cases[0].source.entryId, seed.first.result);
  assert.equal(opened.dataset.cases[0].source.cutoff, new Date(seed.manager.getEntry(seed.first.result).timestamp).toISOString());
  assert.deepEqual(opened.rubric.expectations[1].criteria, {label:"unknown", expected:""});
  assert.deepEqual(opened.supervisorRubric.expectations.map(row => row.criteria.label), ["positive", "unknown"]);
  assert.doesNotMatch(JSON.stringify(opened), /SCORER_ONLY|All 6 checks/);

  const secondHost = await createConsoleExperiments(root);
  t.after(() => secondHost.close());
  const append = {op:"review-draft", ...draft([control]), previous:saved.version};
  const a = await call("review-draft", append), b = await secondHost.dispatch(append);
  const commits = await Promise.allSettled([call("save-draft", {id:a.id, confirmed:true}),
    secondHost.dispatch({op:"save-draft", id:b.id, confirmed:true})]);
  const succeeded = commits.filter(item => item.status === "fulfilled");
  assert.equal(succeeded.length, 1);
  assert.match(commits.find(item => item.status === "rejected").reason.message, /destination dataset changed/);
  const next = await call("collection", succeeded[0].value);
  assert.equal(next.collection.previous, saved.version);
  assert.equal(next.dataset.cases.length, 3);
  assert.equal((await call("collection", saved)).dataset.cases.length, 2);
  assert.equal(next.supervisorRubric.expectations[2].criteria.label, "negative");
});

test("save revalidates deleted sources and allows retry after exact restoration", async t => {
  const {root, call, found} = await fixture(t);
  const seed = await discoverySession(root);
  const file = seed.manager.getSessionFile();
  const original = await readFile(file);
  const draft = await call("review-draft", {name:"Deletions", reviewer:"Operator", cases:[await found(seed)]});
  await rm(file);
  await assert.rejects(call("save-draft", {id:draft.id, confirmed:true}), /Draft sources changed.*unavailable/);
  assert.deepEqual(await call("collections"), []);
  await writeFile(file, original);
  const saved = await call("save-draft", {id:draft.id, confirmed:true});
  assert.equal((await call("collection", saved)).availability[0].available, true);
  await rm(file);
  assert.equal((await call("collection", saved)).availability[0].available, false);
});

test("a manual append cannot move a native retry to another split or score its behavior label in Supervisor", async t => {
  const {root, call, found} = await fixture(t);
  const original = await found(await discoverySession(root));
  const retry = await found(await discoverySession(root));
  const metadata = {name:"Mixed cases", reviewer:"Operator"};
  const draft = await call("review-draft", {...metadata, cases:[original]});
  const saved = await call("save-draft", {id:draft.id, confirmed:true});
  const manual = {...metadata, collection:saved.version, source:retry.reference.source,
    taskGroup:"Renamed retry", split:"holdout", label:"positive", contains:"Deliver"};
  await assert.rejects(call("annotate", manual), /retries must remain in one split/);
  assert.deepEqual((await call("collections")).map(item => item.version), [saved.version]);
  const appended = await call("annotate", {...manual, split:"train"});
  const opened = await call("collection", appended);
  assert.deepEqual(opened.rubric.expectations[1].criteria, {label:"positive", expected:"", contains:"Deliver"});
  assert.deepEqual(opened.supervisorRubric.expectations.map(item => item.criteria), [
    {label:"positive", intervention:"required"}, {label:"unknown", intervention:"unknown"},
  ]);
  assert.equal((await call("collection", saved)).dataset.cases.length, 1);
});

test("reviewed append resolves a legacy manual task family and keeps its behavior label out of Supervisor scoring", async t => {
  const {root, call, found} = await fixture(t);
  const original = await found(await discoverySession(root));
  const retry = await found(await discoverySession(root));
  const source = original.reference.source;
  const store = experimentStore(join(root, "harness-experiments"), source.scope);
  const name = "Legacy manual cases", reviewer = "Operator", id = "manual";
  const dataset = await store.saveVersion("datasets", {name, cases:[{id, source, taskGroup:source.sessionId, split:"train"}]});
  const expectation = {caseId:id, source:"Console operator review", criteria:{label:"positive", expected:"", contains:"Deliver"},
    evidence:[{kind:"native-entry", id:source.entryId, source}]};
  const rubric = await store.saveVersion("rubrics", {name, review:{reviewer, revision:id}, expectations:[expectation]});
  const previous = await store.saveVersion("collections", {name, dataset, rubric, annotations:[{id, workspace:root, reviewer}]});
  const conflict = await call("review-draft", {previous, reviewer, cases:[{...retry, split:"holdout"}]});
  assert.equal(conflict.id, undefined);
  assert.match(conflict.rows[0].reason, /retries must remain in one split/);
  const draft = await call("review-draft", {previous, reviewer, cases:[retry]});
  const appended = await call("save-draft", {id:draft.id, confirmed:true});
  const opened = await call("collection", appended);
  assert.deepEqual(opened.rubric.expectations[0], expectation);
  assert.deepEqual(opened.supervisorRubric.expectations.map(item => item.criteria), [
    {label:"unknown", intervention:"unknown"}, {label:"positive", intervention:"required"},
  ]);
  const legacy = await call("collection", {version:previous});
  assert.equal(legacy.supervisorRubric, undefined);
  assert.deepEqual(legacy.rubric.expectations, [expectation]);
});

test("Console Repeat keeps Instruction on its original scorer and refuses an old Supervisor scorer pin", {timeout:10_000}, async t => {
  let modelRuntime;
  const {root, call, found} = await fixture(t, {
    createModelRuntime:async () => modelRuntime,
    eventRequest:async () => ({events:[]}),
    readSupervisorCatalog:async () => ({row:{id:"role.supervisor", instructions:"Review the local fixture in shadow.",
      fields:{model:{value:"fixture/local"}, effort:{value:"off"}}}}),
  });
  const {runtime, requests} = await localDiscoveryModel(t, root, () => "Deliver now.");
  modelRuntime = runtime;
  const item = await found(await discoverySession(root, {retainedInputs:true}), {contains:"Deliver"});
  const checked = await call("review-draft", {name:"Repeat scorer fixture", reviewer:"Operator", cases:[item]});
  const saved = await call("save-draft", {id:checked.id, confirmed:true});
  const collection = await call("collection", saved);
  const store = experimentStore(join(root, "harness-experiments"), item.reference.source.scope);

  async function launch(args) {
    const {id} = await call("start", {confirmed:true, ...args});
    const deadline = AbortSignal.timeout(5_000);
    let task;
    do {
      deadline.throwIfAborted();
      await setImmediate();
      task = await call("status", {id});
    } while (task.status === "running");
    return task;
  }

  const options = {collection:saved.version, samples:1};
  for (const args of [
    {target:"instruction", level:"request", kind:"system-addendum", candidate:"draft", draft:"Deliver when checks pass.",
      budget:{wallTimeMs:5000, modelCallsPerArm:1, toolCallsPerArm:0}},
    {target:"supervisor", level:"context", kind:"profile", candidate:"balanced",
      budget:{wallTimeMs:5000, modelCallsPerArm:0, toolCallsPerArm:0}},
  ]) {
    const {preparation, unavailable} = await call("prepare", {...options, ...args});
    assert.ok(preparation, unavailable);
    const initial = await launch({preparation});
    assert.ok(initial.runId, initial.reason);
    const repeated = await launch({repeat:initial.runId});
    assert.ok(repeated.runId, repeated.reason);
    const current = await call("run", {id:initial.runId});
    const matched = await call("run", {id:repeated.runId});
    assert.equal(matched.repeatedFrom, current.id);
    assert.deepEqual(matched.spec, current.spec);
    assert.deepEqual(matched.adapters, current.adapters);

    const legacyScorer = "console-independent-criteria-1";
    if (args.target === "instruction") {
      assert.equal(matched.adapters.scorer, legacyScorer);
      assert.equal(matched.summary.scored, 1);
      continue;
    }

    const header = (await call("runs")).find(run => run.id === current.id);
    const legacy = {...header, id:randomUUID(), cases:collection.dataset.cases,
      adapters:{...header.adapters, scorer:legacyScorer}};
    await store.start(legacy);
    const previousRuns = await call("runs");
    const refused = await launch({repeat:legacy.id});
    assert.equal(refused.status, "error");
    assert.match(refused.reason, /Recorded adapter versions are unavailable/);
    assert.deepEqual(await call("runs"), previousRuns);
    assert.equal((await call("run", {id:legacy.id})).adapters.scorer, legacyScorer);
  }
  assert.equal(requests.length, 4);
  assert.deepEqual(await call("collection", saved), collection);
});

test("reviewing one exact case reads one log with 1 or 16 unrelated sessions", async t => {
  const {root, found} = await fixture(t);
  const seed = await discoverySession(root);
  const item = await found(seed);
  const sources = consoleExperimentSources(root, item.reference.source.scope);
  let listings = 0, reads = 0, bytes = 0;
  const discovery = createCaseDiscovery({...sources, discoveryIndex(...args) {
    listings++; return sources.discoveryIndex(...args);
  }, async readDiscoveryLog(...args) {
    reads++; const log = await sources.readDiscoveryLog(...args); bytes += log.bytes; return log;
  }}, item.reference.source.scope);
  let previous = 0;
  for (const unrelated of [1, 16]) {
    for (let index = previous; index < unrelated; index++) await discoverySession(root, {kind:"unrelated", issue:`#${100 + index}`});
    previous = unrelated;
    listings = reads = bytes = 0;
    assert.equal((await discovery.verifyReview([item]))[0].available, true);
    assert.equal(listings, 1);
    assert.equal(reads, 1);
    assert.equal(bytes, (await readFile(seed.manager.getSessionFile())).length);
    t.diagnostic(JSON.stringify({unrelated, listings, reads, bytes}));
  }
});
