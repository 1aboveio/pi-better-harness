import { renderExperimentResult } from "/experiments-result.mjs";

const pages = ["Replay", "Datasets", "Results", "History"];
const kindLabels = {harness:"Harness revision", "model-template":"Model template", role:"Role", "skill-content":"Loaded skill",
  "agents-md":"AGENTS.md", "system-addendum":"System addendum", profile:"Supervisor profile"};
const sourceKeys = ["sessionId", "branchId", "entryId", "cutoff", "eventId", "scope"];
const params = () => new URLSearchParams(location.search);
export function node(tag, text, className) {
  const element = document.createElement(tag);
  if (text !== undefined) element.textContent = text;
  if (className) element.className = className;
  return element;
}
export function link(text, href) { const a = node("a", text); a.href = href; return a; }
export function details(label, value) {
  const body = node("details", undefined, "experiment-detail");
  body.append(node("summary", label), node("pre", typeof value === "string" ? value : JSON.stringify(value, null, 2)));
  return body;
}
export function experimentHref(tab, patch = {}) {
  const query = params();
  for (const [key, value] of Object.entries(patch)) value ? query.set(key, value) : query.delete(key);
  return `/experiments/${tab}${query.size ? "?" + query : ""}`;
}
export function select(choices, value) {
  const field = node("select");
  field.replaceChildren(...choices.map(([id, label]) => new Option(label, id)));
  if (value !== undefined) field.value = value;
  return field;
}
export function label(text, field) { const wrapper = node("label", text); wrapper.append(field); return wrapper; }
export function textInput(value = "", type = "text") { const field = node("input"); field.type = type; field.value = value; return field; }
function numberInput(value, min, max) { const field = textInput(value, "number"); field.min = min; field.max = max; field.required = true; return field; }
export function panel(title) { const out = node("section", undefined, "panel experiment-panel"); out.append(node("h2", title)); return out; }
function exportButton(value, name, action) {
  return action("Export JSON", () => {
    const url = URL.createObjectURL(new Blob([JSON.stringify(value, null, 2)], {type:"application/json"}));
    const download = link("", url); download.download = name + ".json"; download.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  });
}
function actions(status) {
  return (text, run, primary = false) => {
    const button = node("button", text, primary ? "primary" : undefined);
    button.type = "button";
    button.onclick = async () => {
      button.disabled = true;
      status.textContent = "";
      try { await run(); }
      catch (error) { status.textContent = error.message; }
      finally { button.disabled = false; }
    };
    return button;
  };
}
function selectedSource() {
  const query = params();
  return Object.fromEntries(sourceKeys.filter(key => query.has(key)).map(key => [key, query.get(key)]));
}

async function sourceFields(read, action, changed) {
  const group = panel("Historical source");
  const status = node("p"); status.setAttribute("role", "status");
  const search = textInput("", "search");
  const found = node("div");
  const record = node("div");
  let source = selectedSource(), snapshot;
  async function load(next = source) {
    snapshot = undefined;
    source = next;
    record.replaceChildren();
    changed();
    if (!source.sessionId) return;
    try {
      snapshot = await read("source", {source});
      source = { ...snapshot.source, ...(snapshot.event && {eventId:snapshot.event.id}) };
      const branch = textInput(source.branchId);
      const options = snapshot.points.map(point => [point.id, `${point.role} · ${point.id} · ${new Date(point.at).toLocaleString()}`]);
      if (!options.some(([id]) => id === source.entryId)) options.unshift([source.entryId, source.entryId]);
      const point = select(options, source.entryId);
      const open = action("Load branch", async () => load({...source, branchId:branch.value, entryId:undefined, cutoff:undefined}));
      branch.readOnly = !!snapshot.event;
      point.disabled = !!snapshot.event;
      point.onchange = () => load({...source, entryId:point.value, cutoff:undefined});
      record.append(node("p", `${snapshot.workspace} · ${source.sessionId}`),
        ...(snapshot.event ? [node("p", `Supervisor event ${snapshot.event.id} · ${snapshot.event.trigger}`)] : []),
        label("Branch", branch), ...(snapshot.event ? [] : [open]), label("Replay point", point),
        node("p", `Evidence cutoff ${source.cutoff}`, "muted"));
      status.textContent = "";
      history.replaceState(null, "", experimentHref(location.pathname.split("/")[2] || "replay", Object.fromEntries(sourceKeys.map(key => [key, source[key]]))));
      updateTabs();
    } catch (error) { status.textContent = error.message; }
  }
  const searchButton = action("Find sessions", async () => {
    const rows = await read("search", {query:search.value});
    found.replaceChildren();
    if (!rows.length) return found.append(node("p", "No authorized sessions found."));
    const picker = select(rows.map(row => [row.id, `${row.name} · ${row.workspace}`]));
    found.append(label("Session", picker), action("Use selected session", () => load({sessionId:picker.value})));
  });
  group.append(label("Search authorized sessions", search), searchButton, found, status, record);
  const ready = load();
  return {group, ready, get source() { return snapshot && source; }, get points() { return snapshot?.points ?? []; }};
}

function updateTabs() {
  const current = location.pathname.split("/")[2] || "replay";
  for (const a of document.querySelectorAll(".experiment-tabs a")) {
    a.href = experimentHref(a.dataset.page, a.dataset.page === current ? {} : {view:null, draft:null});
  }
}

function collectionOptions(picker, emptyLabel, items, pinned) {
  const options = [new Option(emptyLabel, ""), ...items.map(item => new Option(`${item.name} · ${item.version.slice(0, 10)}`, item.version))];
  if (pinned && !items.some(item => item.version === pinned)) options.push(new Option(`Requested dataset · ${pinned}`, pinned));
  picker.replaceChildren(...options);
  picker.value = pinned;
}

function watchRun(read, action, content, id) {
  const area = panel("Run status");
  const live = node("p", "Running"); live.setAttribute("role", "status");
  const cancel = action("Cancel run", async () => {
    await read("cancel", {id});
    live.textContent = "Cancelling…";
  });
  area.append(live, cancel);
  content.prepend(area);
  let timer, stopped = false;
  addEventListener("pagehide", () => { stopped = true; clearTimeout(timer); }, {once:true});
  async function check() {
    try {
      const state = await read("status", {id});
      if (state.status === "running") {
        if (!stopped) timer = setTimeout(check, 500);
        return;
      }
      live.textContent = state.reason ?? state.status;
      if (state.runId) area.append(link("Open results", experimentHref("results", {run:state.runId, task:null})));
    } catch (error) { live.textContent = error.message; }
    cancel.remove();
    history.replaceState(null, "", experimentHref(location.pathname.split("/")[2] || "replay", {task:null}));
    updateTabs();
  }
  check();
}

async function replay({content, read, action, status}) {
  const query = params();
  const config = panel("Replay configuration");
  const target = select([["instruction", "Instruction"], ["supervisor", "Supervisor"]], query.get("target") === "supervisor" ? "supervisor" : "instruction");
  const kind = select([]), candidate = select([]), baseline = select([]);
  candidate.id = "experiment-candidate";
  const level = select([["request", "Request"], ["context", "Context"], ["session", "Session"]],
    query.get("level") || (target.value === "supervisor" ? "context" : "request"));
  const collection = select([]), pinnedCollection = query.get("collection") || "";
  collectionOptions(collection, "Selected historical point", [], pinnedCollection);
  collection.disabled = true;
  const collectionStatus = node("p");
  collectionStatus.setAttribute("role", "status");
  collectionStatus.id = "experiment-collection-status";
  collection.setAttribute("aria-describedby", collectionStatus.id);
  let verifiedCollection = "", collectionCheck = 0;
  async function checkCollection() {
    const check = ++collectionCheck;
    const version = collection.value;
    verifiedCollection = "";
    collectionStatus.textContent = version ? "Checking dataset and rubric versions…" : "";
    if (!version) return;
    try {
      await read("check-collection", {version});
      if (check === collectionCheck) {
        verifiedCollection = version;
        collectionStatus.textContent = "";
      }
    } catch (error) {
      if (check === collectionCheck) collectionStatus.textContent = error.message;
    }
  }
  const samples = numberInput(1, 1, 5), models = numberInput(1, 0, 32), tools = numberInput(0, 0, 64), seconds = numberInput(60, 1, 600);
  const fields = node("div", undefined, "experiment-fields");
  const draft = node("textarea"), custom = node("textarea");
  const baselineField = label("Matched baseline", baseline), draftField = label("Candidate addendum", draft);
  const contextScope = select([["project", "Project"], ["global", "Global"], ["directory", "Directory"]]);
  const contextPath = textInput();
  const contextFields = node("div", undefined, "experiment-fields");
  contextFields.append(label("AGENTS.md scope", contextScope), label("Retained path (optional)", contextPath));
  const customField = label("Advanced Custom policy (JSON)", custom); custom.rows = 8;
  const editPolicy = node("details"); editPolicy.append(node("summary", "Advanced Custom profile"), customField);
  const guard = node("p", undefined, "muted");
  const review = panel("Frozen inputs"); review.hidden = true;
  let inputRevision = 0;
  function invalidate() { inputRevision++; review.hidden = true; review.replaceChildren(node("h2", "Frozen inputs")); }
  const source = await sourceFields(read, action, invalidate);
  const evidenceField = node("div"); evidenceField.append(label("Evidence source", collection), collectionStatus);
  fields.append(label("Target", target), label("Configuration", kind), label("Candidate", candidate), baselineField, label("Level", level),
    evidenceField, label("Samples per arm", samples), label("Model calls per arm", models),
    label("Tool calls per arm", tools), label("Time budget (seconds)", seconds));
  const layout = node("div", undefined, "experiment-split");
  layout.append(config, source.group); content.append(layout, review);
  config.append(fields, contextFields, draftField, editPolicy, guard);
  let choices = [], request = 0, exactRevision;
  function sync() {
    const supervisor = target.value === "supervisor";
    const requestOnly = level.value === "request";
    baselineField.hidden = !supervisor;
    editPolicy.hidden = !supervisor;
    const agents = kind.value === "agents-md";
    contextFields.hidden = !agents;
    draftField.hidden = !agents && kind.value !== "system-addendum";
    draftField.firstChild.textContent = agents ? "Candidate AGENTS.md" : "Candidate addendum";
    models.disabled = requestOnly;
    tools.disabled = requestOnly || supervisor;
    if (requestOnly) models.value = 1;
    if (tools.disabled) tools.value = 0;
    guard.textContent = supervisor ? "Shadow only. No steering, wake, recovery, or target rerun." : requestOnly ? "One model decision per arm. Zero tools executed." : "Tools are restricted to the recorded evidence or isolated task workspace.";
  }
  function remember() {
    history.replaceState(null, "", experimentHref("replay", {target:target.value, kind:kind.value, candidate:candidate.value,
      tag:null, revision:exactRevision, level:level.value, collection:collection.value}));
    updateTabs();
  }
  async function configuration(initial = false) {
    const version = ++request;
    const allowed = Object.entries(kindLabels).filter(([id]) => (id === "profile") === (target.value === "supervisor"));
    const desired = initial ? query.get("kind") : kind.value;
    kind.replaceChildren(...allowed.map(([id, title]) => new Option(title, id)));
    if (allowed.some(([id]) => id === desired)) kind.value = desired;
    candidate.disabled = true;
    const selection = initial ? Object.fromEntries(["candidate", "tag", "revision"].filter(key => query.has(key)).map(key => [key, query.get(key)])) : {};
    try {
      const data = await read("configuration", {target:target.value, kind:kind.value, ...selection});
      if (version !== request) return;
      choices = data.list;
      const missing = data.selection && !choices.some(row => row.id === data.selection && (!selection.revision || !row.revision || row.revision === selection.revision));
      const options = choices.map(row => new Option(row.label, row.id));
      if (missing) options.unshift(new Option(`${data.selection} · unavailable`, data.selection));
      candidate.replaceChildren(...options);
      if (data.selection) candidate.value = data.selection;
      exactRevision = selection.revision ?? choices.find(row => row.id === candidate.value)?.revision;
      baseline.replaceChildren(...options.filter(option => option.value !== data.selection || !missing).map(option => option.cloneNode(true)));
      if (data.policy) custom.placeholder = JSON.stringify(data.policy, null, 2);
      status.textContent = missing ? "The requested candidate revision is unavailable." : "";
      if (!initial) remember();
    } catch (error) { if (version === request) status.textContent = error.message; }
    finally { if (version === request) { candidate.disabled = false; sync(); } }
  }
  target.onchange = kind.onchange = () => { invalidate(); configuration(); };
  candidate.onchange = () => { exactRevision = choices.find(row => row.id === candidate.value)?.revision; invalidate(); remember(); };
  level.onchange = () => { invalidate(); sync(); remember(); };
  collection.onchange = () => { invalidate(); remember(); void checkCollection(); };
  for (const field of [baseline, samples, models, tools, seconds, draft, custom, contextScope, contextPath]) field.oninput = invalidate;
  config.append(action("Review inputs", async () => {
    if (collection.value && verifiedCollection !== collection.value) return;
    if (![samples, models, tools, seconds].every(field => field.reportValidity())) return;
    invalidate();
    const revision = inputRevision;
    const result = await read("prepare", {target:target.value, kind:kind.value, candidate:candidate.value, revision:exactRevision,
      baseline:baseline.value, baselineRevision:choices.find(row => row.id === baseline.value)?.revision, level:level.value,
      collection:collection.value, source:source.source, draft:draft.value,
      contextScope:contextScope.value, contextPath:contextPath.value,
      ...(target.value === "supervisor" && custom.value.trim() && {custom:JSON.parse(custom.value)}), samples:+samples.value,
      budget:{wallTimeMs:+seconds.value * 1000, modelCallsPerArm:+models.value, toolCallsPerArm:+tools.value}});
    if (revision !== inputRevision) return;
    review.hidden = false;
    review.append(...result.coverage.map(item => node("p", `${item.id} · ${item.fidelity}${item.gaps.length ? ` · ${item.gaps.join("; ")}` : ""}`)));
    review.append(details("Source and effective instruction provenance", result.coverage));
    if (!result.preparation) return review.append(node("p", result.unavailable));
    review.append(details("Exact run configuration", result.spec), details("Matched baseline revision", result.before), details("Candidate revision", result.after));
    const confirm = node("input"); confirm.type = "checkbox";
    const start = action("Start experiment", async () => {
      const {id} = await read("start", {preparation:result.preparation, confirmed:confirm.checked});
      location.assign(experimentHref("history", {task:id}));
    }, true);
    start.disabled = true; confirm.onchange = () => { start.disabled = !confirm.checked; };
    review.append(label("Confirm these inputs and start a new experiment", confirm), start);
    confirm.focus();
  }, true));
  sync();
  const collections = read("collections").then(items => collectionOptions(collection, "Selected historical point", items, pinnedCollection))
    .finally(() => { collection.disabled = false; });
  await Promise.all([configuration(true), collections, source.ready, checkCollection()]);
  remember();
}

async function datasets({content, read, action}) {
  if (params().get("view") === "discover") {
    const { mountDiscovery } = await import("/discovery-ui.mjs");
    const discovery = node("div"), draft = node("div");
    content.append(discovery, draft);
    return mountDiscovery({content:discovery, read, action, async openDraft(selections, caller) {
      const { mountDatasetDraft } = await import("/dataset-draft-ui.mjs");
      history.replaceState(null, "", experimentHref("datasets", {draft:"1"}));
      updateTabs();
      discovery.hidden = true;
      draft.hidden = false;
      await mountDatasetDraft({content:draft, read, action, selections, back() {
        history.replaceState(null, "", experimentHref("datasets", {draft:null}));
        updateTabs();
        draft.hidden = true;
        discovery.hidden = false;
        caller.focus();
      }});
    }});
  }
  const existing = panel("Saved datasets"), annotate = panel("Dataset annotation");
  existing.append(link("Discover cases", experimentHref("datasets", {view:"discover"})));
  const source = await sourceFields(read, action, () => {});
  const options = await read("collections");
  const selected = select([]);
  collectionOptions(selected, "New dataset", options, params().get("collection") || "");
  const preview = node("div");
  const availabilityStatus = node("p"); availabilityStatus.setAttribute("role", "status");
  let previewRequest = 0;
  const name = textInput(), reviewer = textInput(), taskGroup = textInput(), startEntry = textInput();
  const split = select([["train", "Development"], ["validation", "Validation"], ["holdout", "Holdout"]]);
  const disposition = select([["unknown", "Unknown"], ["positive", "Positive"], ["negative", "Negative"]]);
  const expected = node("textarea"), contains = textInput(), excludes = textInput(), file = textInput(), equals = node("textarea");
  const checks = node("details"); checks.append(node("summary", "Independent checks"), label("Decision must contain", contains),
    label("Decision must exclude", excludes), label("Task artifact path", file), label("Expected artifact contents", equals));
  async function show() {
    const request = ++previewRequest;
    const version = selected.value;
    preview.replaceChildren();
    availabilityStatus.textContent = version ? "Checking dataset and rubric versions…" : "";
    if (!version) return;
    let saved;
    try { saved = await read("collection", {version}); }
    catch (error) {
      if (request === previewRequest) availabilityStatus.textContent = error.message;
      return;
    }
    if (request !== previewRequest) return;
    availabilityStatus.textContent = "";
    name.value = saved.dataset.name;
    preview.append(node("p", `Dataset ${saved.dataset.cases.length} cases · Instruction rubric ${saved.collection.rubric.slice(0, 10)}` +
      (saved.collection.supervisorRubric ? ` · Supervisor rubric ${saved.collection.supervisorRubric.slice(0, 10)}` : "")));
    const list = node("ul");
    for (const item of saved.dataset.cases) {
      const expectation = saved.rubric.expectations.find(entry => entry.caseId === item.id);
      const available = saved.availability.find(entry => entry.id === item.id)?.available;
      const annotation = saved.collection.annotations.find(entry => entry.id === item.id);
      const row = node("li", `${item.split} · ${expectation.criteria.label} · ${available ? "Source available" : "Source unavailable"}`);
      row.append(details("Case evidence and reviewed expectation", { source:item.source, ...annotation, ...expectation }));
      list.append(row);
    }
    const shortcuts = node("div", undefined, "discovery-actions");
    if (saved.collection.supervisorRubric) {
      for (const [target, title, level] of [["instruction", "Instruction", "request"], ["supervisor", "Supervisor", "context"]]) {
        shortcuts.append(link(`Use in ${title} Replay`, experimentHref("replay", {collection:version, target, level,
          candidate:null, revision:null, tag:null, kind:null, ...Object.fromEntries(sourceKeys.map(key => [key, null]))})));
      }
    } else shortcuts.append(link("Use dataset in Replay", experimentHref("replay", {collection:version})));
    preview.append(list, shortcuts, exportButton(saved, "dataset-" + selected.value.slice(0, 10), action));
  }
  selected.onchange = () => {
    history.replaceState(null, "", experimentHref("datasets", {collection:selected.value}));
    updateTabs();
    void show();
  };
  existing.append(label("Dataset version", selected), action("Open dataset", show), availabilityStatus, preview);
  const fields = node("div", undefined, "experiment-fields");
  fields.append(label("Dataset name", name), label("Reviewer", reviewer), label("Task group", taskGroup), label("Split", split),
    label("Label", disposition), label("Interval start entry (optional)", startEntry));
  annotate.append(fields, label("Expected properties", expected), checks, action("Save annotation", async () => {
    if (!source.source) throw Error("Select an available historical source.");
    const saved = await read("annotate", {source:source.source, collection:selected.value, name:name.value, reviewer:reviewer.value, taskGroup:taskGroup.value,
      split:split.value, label:disposition.value, startEntry:startEntry.value, expected:expected.value, contains:contains.value, excludes:excludes.value,
      ...(file.value && {files:[{path:file.value, equals:equals.value}]})});
    selected.append(new Option(`${saved.name} · ${saved.version.slice(0, 10)}`, saved.version));
    selected.value = saved.version;
    history.replaceState(null, "", experimentHref("datasets", {collection:saved.version}));
    updateTabs(); await show();
  }, true));
  const layout = node("div", undefined, "experiment-split");
  layout.append(annotate, source.group); content.append(existing, layout);
  await Promise.all([show(), source.ready]);
}

async function runHistory({content, read, action}) {
  const area = panel("Run history"), query = textInput("", "search"), list = node("ul", undefined, "experiment-history");
  area.append(label("Search runs", query), list); content.append(area);
  let rows;
  const draw = () => {
    list.replaceChildren();
    for (const row of rows.filter(item => JSON.stringify(item).toLowerCase().includes(query.value.toLowerCase()))) {
      const item = node("li");
      item.append(link(`${row.spec.target} · ${row.spec.level} · ${row.status}`, experimentHref("results", {run:row.id, task:null})),
        node("p", `${new Date(row.startedAt).toLocaleString()} · ${row.id}`),
        ...(row.summary ? [node("p", `${row.summary.completed}/${row.summary.planned} completed · ${row.summary.scored}/${row.summary.planned} scored`)] : []),
        details("Pinned configuration", {spec:row.spec, adapters:row.adapters, repeatedFrom:row.repeatedFrom}));
      if (row.status !== "running") item.append(action("Repeat", async () => {
        if (!confirm(`Repeat ${row.id} with its frozen inputs and budgets? A new experiment will start.`)) return;
        const {id} = await read("start", {repeat:row.id, confirmed:true});
        location.assign(experimentHref("history", {task:id}));
      }));
      list.append(item);
    }
    if (!list.children.length) list.append(node("li", query.value ? "No matching runs." : "No saved runs."));
  };
  async function refresh() { rows = await read("runs"); draw(); }
  area.insertBefore(action("Refresh history", refresh), list);
  query.oninput = draw;
  await refresh();
}

export async function mountExperiments({content, controls, api, status}) {
  const tab = location.pathname.split("/")[2] || "replay";
  const nav = node("nav", undefined, "tabs experiment-tabs");
  nav.setAttribute("aria-label", "Experiments pages");
  for (const label of pages) {
    const id = label.toLowerCase(), a = link(label, experimentHref(id, id === tab ? {} : {view:null, draft:null})); a.dataset.page = id;
    if (tab === id) a.setAttribute("aria-current", "page");
    nav.append(a);
  }
  controls.append(nav); content.classList.add("experiments");
  const read = (op, args) => api("experiments", {op, ...args});
  const action = actions(status), context = {content, read, action, status};
  if (params().has("task")) watchRun(read, action, content, params().get("task"));
  if (tab === "replay") await replay(context);
  else if (tab === "datasets") await datasets(context);
  else if (tab === "history") await runHistory(context);
  else if (params().has("run")) {
    const run = await read("run", {id:params().get("run")});
    renderExperimentResult(content, run);
    content.append(exportButton(run, "experiment-" + run.id, action));
  } else content.append(node("p", "Choose a run from History."), link("Open History", experimentHref("history")));
}

export async function mountProfiles({content, api}) {
  content.classList.add("experiments");
  const {list} = await api("experiments", {op:"configuration", target:"supervisor"});
  const area = panel("Shadow replay profiles");
  const items = node("ul", undefined, "experiment-history");
  for (const row of list) {
    const entry = node("li"); entry.append(node("h3", row.label), node("p", row.revision),
      link("Evaluate profile", `/experiments/replay?${new URLSearchParams({target:"supervisor", kind:"profile", candidate:row.id, revision:row.revision})}`));
    items.append(entry);
  }
  area.append(items); content.append(area);
}
