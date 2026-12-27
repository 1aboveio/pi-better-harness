import { caseOutcome, comparisonReport, replyComparison } from "./prompt-report.mjs";
import { promptParts } from "/prompt-layout.mjs";
import { Marked } from "/markdown.mjs";
import { mountShell, agentDirectory, liveSupervisor } from "/console-shell.mjs";
const {setSupervisorPending} = mountShell();
const el = id => document.getElementById(id);
const token = location.hash.slice(1) || sessionStorage.getItem("prompt-token");
if (token) sessionStorage.setItem("prompt-token", token);
history.replaceState(null, "", location.pathname);
let state, rows, selected, evidence;
let focused, replayState;
let recommendations = [], recommendationRequest = 0;
let sessionRequest = 0;
function node(tag, text) {
  const value = document.createElement(tag);
  if (text !== undefined) value.textContent = text;
  return value;
}
function options(id, items, value) {
  el(id).replaceChildren(...items.map(i => new Option(i.label, i.id)));
  if (items.some(i => i.id === value)) el(id).value = value;
}
async function api(action, args = {}) {
  const response = await fetch("/api", { method: "POST", headers: { authorization: "Bearer " + token, "content-type": "application/json" },
    body: JSON.stringify({ action, candidate: selected, base: state?.active, ...args }) });
  if (response.status === 403) throw Error("Unauthorized. Open the URL printed by the launcher.");
  const data = await response.json();
  if (!response.ok) throw Error(data.error);
  return data.result;
}
function refreshSupervisorPending() {
  api("supervisor_reviews", {op:"list"}).then(({pendingCount}) => setSupervisorPending(pendingCount), () => setSupervisorPending());
}
if (liveSupervisor && token) {
  refreshSupervisorPending();
  addEventListener("pageshow", event => { if (event.persisted) refreshSupervisorPending(); });
}
function handle(fn) {
  return async () => {
    el("notice").textContent = "";
    document.querySelector("main").inert = true;
    try { await fn(); } catch (e) { el("notice").textContent = e.message; }
    finally { document.querySelector("main").inert = false; }
  };
}
function moduleName(row) {
  const name = row.id.replace(/^(?:bundled|user):/,"").replaceAll("-"," ");
  return name ? name[0].toUpperCase()+name.slice(1) : "New module";
}
function drawRows() {
  if (!rows.includes(focused)) focused = rows[0];
  const list = el("rows");
  list.replaceChildren();
  let lastOrigin;
  for (const row of rows) {
    if (lastOrigin !== row.origin) list.append(node("h3",row.origin === "bundled" ? "Bundled" : "User"));
    lastOrigin = row.origin;
    const line = node("div"); line.className = "module-option";
    const select = node("button",moduleName(row));
    select.setAttribute("aria-pressed",String(row === focused));
    select.onclick = () => { focused = row; drawRows(); el("editor").querySelector("textarea").focus({preventScroll:true}); };
    line.append(select);
    if (row.origin === "bundled") {
      const toggle = node("input"); toggle.type = "checkbox"; toggle.checked = row.enabled;
      toggle.setAttribute("aria-label","Enable "+row.id);
      toggle.onchange = () => { row.enabled = toggle.checked; preview(); };
      line.append(toggle);
    }
    list.append(line);
  }
  const row = focused, i = rows.indexOf(row), editor = el("editor");
  editor.replaceChildren();
  el("module-title").textContent = moduleName(row);
  el("module-origin").textContent = row.origin === "bundled" ? "Bundled module" : "User module";
  el("module-id").textContent = row.id;
  const body = node("textarea"); body.rows = 9; body.value = row.override ?? row.text;
  body.setAttribute("aria-label",row.id+" Markdown");
  const label = node("label","Markdown"); label.append(body);
  if (row.origin === "bundled") {
    const entry = state.attribution.bundled.find(m=>m.id === row.id);
    const original = node("details"); original.append(node("summary","Package original"),node("pre",row.original),node("code",entry.version));
    if (row.overrideBase && row.overrideBase !== entry.version) original.append(node("p","Package original changed since this override."));
    const reset = node("button","Reset to original"); reset.disabled = !Object.hasOwn(row,"override");
    reset.onclick = () => { delete row.override; delete row.overrideBase; body.value = row.text; reset.disabled = true; body.focus(); preview(); };
    body.oninput = () => { row.override = body.value; reset.disabled = false; preview(); };
    editor.append(label,original,reset);
  } else {
    const name = node("input"); name.value = row.id.slice(5); name.setAttribute("aria-label","User module name");
    name.oninput = () => {
      row.id = "user:"+name.value;
      list.querySelector('[aria-pressed="true"]').textContent = moduleName(row);
      el("module-title").textContent = moduleName(row); el("module-id").textContent = row.id;
      body.setAttribute("aria-label",row.id+" Markdown"); preview();
    };
    const tools = node("div"); tools.className = "toolbar";
    for (const [text,offset] of [["Move up",-1],["Move down",1],["Remove",0]]) {
      const b = node("button",text); b.disabled = offset !== 0 && rows[i+offset]?.origin !== "user";
      b.onclick = () => { rows.splice(i,1); if (offset) rows.splice(i+offset,0,row); drawRows(); };
      tools.append(b);
    }
    body.oninput = () => { row.text = body.value; preview(); };
    editor.append(name,label,tools);
  }
  preview();
}
const markdown = new Marked({ renderer: {
  html(token) { return token.text.replaceAll("&","&amp;").replaceAll("<","&lt;").replaceAll(">","&gt;"); }
} });
const previewTags = new Set("P BR HR STRONG EM DEL CODE PRE BLOCKQUOTE UL OL LI TABLE THEAD TBODY TR TH TD H1 H2 H3 H4 H5 H6 A".split(" "));
function renderMarkdown(source) {
  const template = document.createElement("template");
  template.innerHTML = markdown.parse(source);
  function copy(n) {
    if (n.nodeType === Node.TEXT_NODE) return document.createTextNode(n.data);
    if (n.tagName === "IMG") return document.createTextNode(n.getAttribute("alt") || "");
    if (n.tagName === "INPUT" && n.type === "checkbox") {
      const check = node("input"); check.type = "checkbox"; check.checked = n.checked; check.disabled = true; return check;
    }
    const out = previewTags.has(n.tagName) ? node(n.localName) : document.createDocumentFragment();
    if (n.tagName === "A") {
      const href = n.getAttribute("href") || "";
      if (/^(https?:\/\/|mailto:|#)/i.test(href)) { out.href = href; out.target = "_blank"; out.rel = "noopener noreferrer"; }
    }
    if (n.tagName === "OL" && n.hasAttribute("start")) out.start = n.start;
    out.append(...Array.from(n.childNodes,copy)); return out;
  }
  return copy(template.content);
}
const draftSections = new Map();
let selectedPreview;
function preview() {
  const parts = promptParts(state.template,rows);
  const box = el("draft");
  const groups = [], diff = [];
  for (const part of parts) {
    if (!part.id && groups.length && !groups.at(-1).id) groups.at(-1).text += "\n" + part.text;
    else groups.push({...part});
  }
  const seen = new Set();
  groups.forEach((part, i) => {
    const key = part.id || "template-" + i;
    seen.add(key);
    let section = draftSections.get(key);
    if (!section) {
      const root = node("section"), body = node("div");
      if (part.id) { root.dataset.module = part.id; root.append(node("h3",moduleName(part))); }
      body.className = "markdown-body"; root.append(body);
      section = {root,body}; draftSections.set(key,section);
    }
    if (section.text !== part.text) { section.body.replaceChildren(renderMarkdown(part.text)); section.text = part.text; }
    section.root.classList.toggle("selected",Boolean(part.id && part.id === focused?.id));
    if (box.children[i] !== section.root) box.insertBefore(section.root,box.children[i] || null);
  });
  for (const [key,s] of draftSections) if (!seen.has(key)) { s.root.remove(); draftSections.delete(key); }
  if (selectedPreview !== focused?.id) {
    selectedPreview = focused?.id;
    const selected = draftSections.get(selectedPreview)?.root;
    if (selected && box.scrollHeight > box.clientHeight) box.scrollTop += selected.getBoundingClientRect().top - box.getBoundingClientRect().top;
  }
  el("omission").textContent = focused?.enabled === false ? focused.id + " is excluded." : "";
  const before = state.modules;
  if (before.map(r=>r.id).join() !== rows.map(r=>r.id).join()) diff.push("- " + before.map(r=>r.id).join(" → "), "+ " + rows.map(r=>r.id).join(" → "));
  for (const row of rows) {
    const old = before.find(r => r.id === row.id);
    if (row.enabled !== old?.enabled) diff.push(row.id + (row.enabled ? " On" : " Off"));
    if (old?.text !== row.text || old?.override !== row.override)
      diff.push(row.id + (row.origin === "bundled" ? Object.hasOwn(row,"override") ? " local override" : " reset" : ""), "- " + (old?.override ?? old?.text ?? ""), "+ " + (row.override ?? row.text));
  }
  el("draftDiff").textContent = diff.join("\n") || "No draft changes.";
}
function showEvidence() {
  evidence = replayState?.evidence.find(e => e.evidenceId === el("evidence").value);
  const result = el("result");
  result.replaceChildren();
  if (evidence?.baselineOutput && evidence.candidateOutput) {
    result.append(node("h3","Captured input"),node("pre",JSON.stringify(evidence.input,null,2)));
    const mode = node("select"); mode.setAttribute("aria-label","Compare replies");
    mode.add(new Option("Historical reply / Candidate rerun","historical")); mode.add(new Option("Baseline rerun / Candidate rerun","baseline"));
    if (!evidence.reference) mode.value = "baseline";
    const pair = node("div"), diff = node("pre"), original = node("details"); pair.className = "pair";
    mode.onchange = () => {
      const view = replyComparison(evidence,mode.value);
      const historical = mode.value === "historical";
      pair.replaceChildren();
      for (const [label,text] of [[historical ? "Historical reply" : "Baseline rerun · " + evidence.active,historical ? view.historical : view.baseline],["Candidate rerun · "+evidence.candidate,view.candidate]]) {
        const section = node("section"); section.append(node("h3",label),node("pre",text)); pair.append(section);
      }
      original.replaceChildren(node("summary",historical ? "Baseline rerun · "+evidence.active : "Historical reply"),node("pre",historical ? view.baseline : view.historical));
      if (view.calls.length) original.append(node("pre",JSON.stringify(view.calls,null,2)));
      diff.textContent = view.difference;
    };
    mode.onchange();
    result.append(node("p",["Source session",evidence.session ?? "Unavailable",evidence.entry ?? evidence.caseId,
      evidence.scope ?? "Captured response only"].filter(Boolean).join(" · ")),mode,pair,node("h3","Difference"),diff,original);
  } else if (evidence?.results) {
    const scored = evidence.results.filter(row => ["Improved","Regressed","Tied"].includes(caseOutcome(row,evidence.sampleCount)));
    result.append(node("p",(evidence.status ?? "completed") + " · " + scored.length + " scored / " + (evidence.inputs?.length ?? evidence.results.length) + " total"));
    const cases = node("select"), body = node("pre");
    cases.setAttribute("aria-label","Case results");
    const key = "case-" + (evidence.runId ?? evidence.evidenceId);
    for (const row of evidence.results) cases.add(new Option(row.id + " · " + caseOutcome(row,evidence.sampleCount),row.id));
    if (evidence.results.some(row=>row.id === sessionStorage.getItem(key))) cases.value = sessionStorage.getItem(key);
    cases.onchange = () => {
      sessionStorage.setItem(key,cases.value);
      const row = evidence.results.find(row=>row.id === cases.value);
      body.textContent = row ? comparisonReport({...evidence,compositions:null,results:[row]}) : "Waiting for case results.";
    };
    cases.onchange(); result.append(cases,body);
  } else result.append(node("pre",evidence ? comparisonReport(evidence) : "No recorded comparisons."));
  el("rubric").value = typeof evidence?.rubric === "string" ? evidence.rubric : "";
  el("judgment").value = evidence?.judgment ?? "";
  el("judge").disabled = !evidence || ["running","interrupted"].includes(evidence.status); el("promote").disabled = !evidence?.judgment || evidence.active !== state.active;
}
async function refresh(preferredEvidence) {
  const previous = state?.selected;
  state = await api("host_prompt_state"); selected = state.selected;
  agentDirectory(state.agentDir);
  showConnection(state.connection);
  const enabled = state.installed !== null;
  el("instructions-enabled").checked = enabled;
  el("instructions-enabled").disabled = false;
  el("instructions-override").hidden = !enabled;
  el("instructions-text").value = state.installed ?? "";
  el("clear-instructions").hidden = state.source !== "saved prompt";
  el("active-id").textContent = state.active?.slice(0,12) || state.source;
  el("active-id").title = state.active || "";
  if (previous !== selected) { rows = structuredClone(state.modules); focused = rows[0]; }
  options("revisions", state.records, selected);
  el("prompt-experiment").href = "/experiments/replay?" + new URLSearchParams({target:"instruction", kind:"harness", candidate:selected});
  const fields = { Source: state.source, Active: state.active, Selected: selected, Parent: state.parent ?? "Bundled",
    Installed: state.installedRevision ?? state.source };
  const modelPrompt = state.session?.codexModelPrompt;
  if (modelPrompt) fields["Model instructions"] = `${modelPrompt.model} | openai/codex ${modelPrompt.tag} | SHA-256 ${modelPrompt.sha256}`;
  el("status").replaceChildren(...Object.entries(fields).flatMap(([k,v]) => [node("dt",k),node("dd",v)]));
  el("notice").textContent = state.problem ?? state.loadNotice;
  drawRows();
  const proof = state.attribution.packageEvidence;
  el("packageProof").replaceChildren(node("strong","Package validation"), node("p",proof?.scope ?? "No matching upstream evidence."));
  if (proof) { const a = node("a","Upstream fixture"); a.href = proof.url; a.target="_blank"; a.rel="noreferrer"; el("packageProof").append(a); }
  for (const key of ["diff","parentDiff","installed"]) el(key).textContent = state[key] ?? "Off";
  el("publish").disabled = selected === state.active || state.source !== "modular";
  el("history").replaceChildren(...state.history.toReversed().map(h => {
    const b = node("button", h.action + " " + h.from.slice(0,8) + " → " + h.to.slice(0,8));
    b.title = "Roll back to " + h.from;
    b.onclick = handle(async () => { if (confirm(b.title + "?")) { selected = await api("rollback", { candidate: h.from, confirmed: true }); await refresh(); } });
    return b;
  }));
  options("base",state.records,el("base").value || state.active);
  options("target",state.records,previous === selected ? el("target").value || selected : selected);
  await refreshPair(preferredEvidence);
}
let captures = [], suites = [], replayRequest = 0;
function describeReplayInput() {
  const capture = captures[el("captures").selectedIndex];
  el("captureDetails").textContent = capture ? [capture.model,"1 sample per revision",JSON.stringify(capture.input,null,2)].join("\n") : "No captured requests available.";
  el("runResponse").disabled = !capture;
  const suite = suites[el("suites").selectedIndex];
  options("models",(suite?.models || []).map(id => ({id,label:id})),el("models").value);
  el("evaluate").disabled = !suite || !el("models").value;
}
async function refreshReplay() {
  const request = ++replayRequest;
  if (el("replay").hidden) return;
  if (el("mode").value === "fork") return refreshForks();
  if (el("mode").value === "sessions") return refreshSessions();
  el("runResponse").disabled = el("evaluate").disabled = true;
  const sources = await api("replay_sources");
  if (request !== replayRequest) return;
  const items = key => sources.flatMap(s => (s[key] || []).map(row => ({
    ...row,owner:s.owner,models:s.models,label:row.label+" · "+s.name
  })));
  captures = items("captures"); suites = items("suites");
  for (const [id,items] of [["captures",captures],["suites",suites]]) {
    options(id,items.map(row => ({id:JSON.stringify([row.owner,row.id]),label:row.label})),el(id).value);
  }
  describeReplayInput();
}
function selectedFork() {
  return recommendations[el("forks").selectedIndex];
}
function describeFork() {
  const fork = selectedFork();
  el("runFork").disabled = !fork;
  el("forkDetails").textContent = fork ? [fork.session + " · Turn " + fork.turn + " · " + fork.id,
    fork.scope, fork.model, fork.input, fork.reason].join("\n") :
    "No reproducible turns available.";
}
async function refreshSessions() {
  const request = ++sessionRequest;
  if (el("replay").hidden || el("mode").value !== "sessions") return;
  const list = el("sessionSet"), run = el("runSessions");
  list.replaceChildren(); run.disabled = true;
  const args = {base:el("base").value,candidate:el("target").value};
  const {sessions,unavailable} = await api("recommend_sessions",args);
  if (request !== sessionRequest) return;
  const selection = new Map();
  for (const item of sessions) {
    const label = node("label"), input = node("input");
    input.type = "checkbox"; input.checked = item.recommended;
    input.onchange = () => {
      if (input.checked) selection.set(item.id,{owner:item.owner,id:item.id});
      else selection.delete(item.id);
      run.disabled = !selection.size;
    };
    input.onchange();
    label.append(input," "+item.session);
    list.append(label,node("p",item.reason),node("p",item.source),node("pre",JSON.stringify(item.expected,null,2)));
  }
  if (!sessions.length) list.append(node("p","No complete session with a recorded expectation. Use /harness-settings prompt-task-capture with a reviewed file check, complete the task, and connect its Pi session."));
  for (const problem of unavailable) list.append(node("p",problem));
  run.onclick = handle(async () => {
    const result = await api("evaluate_sessions",{...args,selection:[...selection.values()]});
    await refresh(result.evidenceId);
  });
}
async function refreshForks() {
  const id = ++recommendationRequest;
  const last = el("forks").value;
  recommendations = []; options("forks",[]); describeFork();
  if (el("replay").hidden || el("mode").value !== "fork") return;
  const points = await api("recommend_fork",{base:el("base").value,candidate:el("target").value});
  if (id !== recommendationRequest) return;
  recommendations = points;
  options("forks",points.map(p=>({id:JSON.stringify([p.owner,p.session,p.id]),label:p.session+" · Turn "+p.turn+" · "+p.input.slice(0,90)})),last);
  describeFork();
}
async function refreshPair(preferredEvidence) {
  const base = el("base").value, candidate = el("target").value;
  const revision = async id => id === selected ? state : api("host_prompt_state",{candidate:id});
  const from = await revision(base);
  replayState = await revision(candidate);
  el("compositions").textContent = JSON.stringify({baseline:from.attribution,candidate:replayState.attribution},null,2);
  options("evidence", replayState.evidence.filter(e => e.active === base).map(e => ({ id:e.evidenceId, label:(e.suite ?? e.model ?? "Comparison") + " / " + (e.judgment ?? "Awaiting judgment") + " / " + e.evidenceId.slice(0,8) })), preferredEvidence);
  showEvidence();
  await refreshReplay();
}
function showConnection(connection) {
  const button = el("prompt-connection");
  button.hidden = !connection;
  if (!connection) return;
  button.textContent = connection.connected ? "Disconnect this Pi session" : "Connect this Pi session";
  button.onclick = handle(async () => {
    showConnection(await api("set_prompt_connection", { enabled: !connection.connected }));
    if (!el("templates").hidden) await showTemplate(true);
    else await refreshReplay();
  });
}
el("instructions-enabled").onchange = handle(async () => {
  const control = el("instructions-enabled");
  try { await api("set_instructions_enabled", { enabled: control.checked }); }
  catch (error) { control.checked = state.installed !== null; throw error; }
  await refresh();
});
el("save-instructions").onclick = handle(async () => {
  await api("save_instructions_text", { previous: state.installed, text: el("instructions-text").value });
  await refresh();
  el("notice").textContent = "Override saved. Reload Pi to use it.";
});
el("clear-instructions").onclick = handle(async () => {
  await api("clear_instructions_text", {previous:state.installed});
  await refresh();
  el("notice").textContent = "Override removed. Reload Pi to use the restored instructions.";
});
el("template-enabled").onchange = handle(async () => {
  const control = el("template-enabled");
  try { templateCatalog.enabled = await api("set_codex_templates", { enabled: control.checked }); }
  finally { control.checked = templateCatalog.enabled; }
  el("notice").textContent = "Saved. Applies on the next prompt.";
});
let templateCatalog, templateRequest = 0;
async function showTemplate(reloadCatalog = false) {
  const request = ++templateRequest;
  const message = el("template-message"), source = el("template-source"), model = el("template-model");
  el("template-result").hidden = true;
  el("template-experiment").hidden = true;
  el("template-text").textContent = "";
  message.textContent = "Loading template…";
  try {
    if (reloadCatalog || !templateCatalog) {
      el("template-enabled").disabled = true;
      const catalog = await api("codex_template_catalog");
      if (request !== templateRequest) return;
      templateCatalog = catalog;
      showConnection(catalog.connection);
      el("template-enabled").checked = catalog.enabled;
      el("template-enabled").disabled = false;
      const previous = source.value;
      const releases = node("optgroup"); releases.label = "Packaged releases";
      for (const release of catalog.releases) releases.append(new Option(release.tag, release.tag));
      source.replaceChildren(releases);
      if (catalog.sessions.length) {
        const sessions = node("optgroup"); sessions.label = "Connected sessions";
        for (const session of catalog.sessions) sessions.append(new Option(session.name, session.id));
        source.append(sessions);
      }
      source.value = previous && [...source.options].some(o => o.value === previous) ? previous : catalog.active;
    }
    const release = templateCatalog.releases.find(r => r.tag === source.value);
    el("template-model-label").hidden = !release;
    if (release) options("template-model", release.models.map(id => ({ id, label:id })), model.value);
    const result = await api("codex_template", release ? { tag:release.tag, model:model.value } : { session:source.value });
    if (request !== templateRequest) return;
    if (!result) { message.textContent = "This session has no active Codex model template."; return; }
    el("template-title").textContent = result.model;
    el("template-digest").textContent = result.sha256;
    el("template-upstream").textContent = result.tag + " · " + result.commit.slice(0, 10);
    el("template-upstream").href = "https://github.com/openai/codex/blob/" + encodeURIComponent(result.commit) + "/codex-rs/models-manager/models.json";
    el("template-text").textContent = result.text;
    el("template-experiment").href = "/experiments/replay?" + new URLSearchParams({target:"instruction", kind:"model-template",
      tag:result.tag, candidate:result.model, revision:result.sha256});
    el("template-experiment").hidden = false;
    message.textContent = ""; el("template-result").hidden = false;
  } catch (e) {
    if (request === templateRequest) message.textContent = e.message;
  }
}
el("template-source").onchange = el("template-model").onchange = () => showTemplate();
el("template-refresh").onclick = () => showTemplate(true);
function tab(view) {
  el("prompt-experiment-row").hidden = view === "templates";
  const returning = view === "edit" && el("edit").hidden;
  history.replaceState(null,"","/prompts/" + view);
  for (const b of document.querySelectorAll("[data-view]")) {
    el(b.dataset.view).hidden = b.dataset.view !== view; b.setAttribute("aria-current", String(b.dataset.view === view));
  }
  for (const item of [document.querySelector(".revision-bar"),el("history-link"),el("revision-history"),el("packageProof")]) {
    item.hidden = view === "templates";
  }
  if (view === "templates") { el("notice").textContent = ""; return showTemplate(true); }
  ++templateRequest;
  if (!state) return handle(refresh)();
  if (view === "replay") refreshReplay().catch(e=>{el("notice").textContent=e.message;});
  if (returning && focused) {
    el("editor").querySelector("textarea")?.focus({preventScroll:true});
  }
}
for (const b of document.querySelectorAll("[data-view]")) b.onclick = () => tab(b.dataset.view);
el("revisions").onchange = handle(async () => { selected = el("revisions").value; await refresh(); });
el("refresh").onclick = handle(refresh);
el("add").onclick = () => { focused = { id:"user:",origin:"user",text:"" }; rows.push(focused); drawRows(); el("editor").querySelector("input").focus(); };
el("history-link").onclick = () => { el("revision-history").open = true; el("revision-history").scrollIntoView(); return false; };
el("compare").onclick = handle(async () => { el("target").value = selected; await refreshPair(); tab("replay"); });
el("save").onclick = handle(async () => { selected = await api("save", { modules:rows }); await refresh(); el("notice").textContent = "Saved " + selected + " · Parent " + state.parent + (state.evidence.length ? " · Previously tested" : " · Untested"); });
el("publish").onclick = handle(async () => { if (confirm("Publish " + state.active + " → " + selected + "?\n" + state.diff)) { await api("publish", { confirmed:true }); await refresh(); } });
el("evidence").onchange = showEvidence;
el("captures").onchange = el("suites").onchange = describeReplayInput;
el("base").onchange = el("target").onchange = handle(refreshPair);
el("forks").onchange = describeFork;
el("mode").onchange = handle(async () => { for (const id of ["fork","sessions","single","suite"]) el(id).hidden = el("mode").value !== id; await refreshReplay(); });
el("runFork").onclick = handle(async () => {
  const point = selectedFork();
  const result = await api("fork",{session:point.owner,entry:point.id,prefixDigest:point.prefixDigest,base:el("base").value,candidate:el("target").value});
  await refresh(result.evidenceId);
});
for (const [button,action] of [["evaluate","evaluate"],["runResponse","replay"]]) el(button).onclick = handle(async () => {
  const item = action === "replay" ? captures[el("captures").selectedIndex] : suites[el("suites").selectedIndex];
  if (!item) return;
  const result = await api(action, { session:item.owner,base:el("base").value,candidate:el("target").value,caseId:action === "replay" ? item.id : undefined, suite:action === "evaluate" ? item.id : undefined, model:el("models").value, samples:Number(el("samples").value) });
  await refresh(result.evidenceId);
});
el("judge").onclick = handle(async () => { const id = await api("judge", { base:evidence.active,candidate:evidence.candidate,evidence:evidence.evidenceId,rubric:el("rubric").value, judgment:el("judgment").value }); await refresh(id); });
el("promote").onclick = handle(async () => { if (confirm("Promote " + evidence.active + " → " + evidence.candidate + "?")) { await api("promote",{ base:evidence.active,candidate:evidence.candidate,evidence:evidence.evidenceId, confirmed:true }); await refresh(); } });
await tab(location.pathname.endsWith("/templates") ? "templates" : location.pathname.endsWith("/replay") ? "replay" : "edit");
