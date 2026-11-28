import { caseOutcome, comparisonReport, replyComparison } from "./prompt-report.mjs";
import { promptParts } from "/prompt-layout.mjs";
const el = id => document.getElementById(id);
const token = location.hash.slice(1) || sessionStorage.getItem("prompt-token");
if (token) sessionStorage.setItem("prompt-token", token);
history.replaceState(null, "", location.pathname);
let state, rows, selected, connection = "", evidence;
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
    body: JSON.stringify({ action, candidate: selected, base: state?.active, session: connection, ...args }) });
  if (response.status === 403) throw Error("Unauthorized. Open the URL printed by the launcher.");
  const data = await response.json();
  if (!response.ok) throw Error(data.error);
  return data.result;
}
function handle(fn) {
  return async () => {
    el("notice").textContent = "";
    document.querySelector("main").inert = true;
    try { await fn(); } catch (e) { el("notice").textContent = e.message; }
    finally { document.querySelector("main").inert = false; }
  };
}
function drawRows() {
  el("rows").replaceChildren(...rows.map((row, i) => {
    const section = node("div"); section.className = "module";
    section.addEventListener("focusin", () => { focused = row; preview(); });
    section.oninput = () => preview();
    if (i === 0 || rows[i-1].origin !== row.origin) section.append(node("h3",row.origin === "bundled" ? "Bundled" : "User"));
    if (row.origin === "bundled") {
      const toggle = node("input"); toggle.type = "checkbox"; toggle.checked = row.enabled;
      toggle.onchange = () => { row.enabled = toggle.checked; preview(); };
      const label = node("label"); label.append(toggle, " " + row.id);
      const entry = state.attribution.bundled.find(m => m.id === row.id);
      const meta = node("details"); meta.append(node("summary","Shipped text and version"), node("pre",row.original),node("code",entry.version));
      const editor = node("textarea"); editor.value = row.override ?? row.text; editor.rows = 3;
      editor.setAttribute("aria-label", row.id + " Markdown");
      editor.oninput = () => { row.override = editor.value; reset.disabled = false; };
      const reset = node("button","Reset to original"); reset.disabled = !Object.hasOwn(row,"override");
      reset.onclick = () => { delete row.override; delete row.overrideBase; editor.value = row.text; reset.disabled = true; editor.focus(); preview(); };
      if (row.overrideBase && row.overrideBase !== entry.version) meta.append(node("p","Package original changed since this override."));
      section.append(label, editor, reset, meta); return section;
    }
    const bar = node("div"); bar.className = "toolbar";
    const name = node("input"); name.value = row.id.slice(5); name.setAttribute("aria-label", "User module name");
    name.oninput = () => { row.id = "user:" + name.value; };
    bar.append(name);
    for (const [symbol, title, offset] of [["↑","Move up",-1],["↓","Move down",1],["×","Remove",0]]) {
      const b = node("button", symbol); b.title = title; b.setAttribute("aria-label", title + " " + row.id);
      b.disabled = rows[i + offset]?.origin !== "user";
      b.onclick = () => { rows.splice(i, 1); if (offset) rows.splice(i + offset, 0, row); drawRows(); };
      bar.append(b);
    }
    const body = node("textarea"); body.rows = 3; body.value = row.text; body.setAttribute("aria-label", row.id + " Markdown");
    body.oninput = () => { row.text = body.value; };
    section.append(bar, body); return section;
  }));
  preview();
}
function preview() {
  const parts = promptParts(state.template,rows);
  const box = el("draft");
  const nodes = [], diff = [];
  let mark;
  for (const part of parts) {
    if (nodes.length) nodes.push("\n");
    if (focused && part.id === focused.id) { mark = node("mark",part.text); nodes.push(mark); }
    else nodes.push(part.text);
  }
  box.replaceChildren(...nodes);
  if (mark) box.scrollTop += mark.getBoundingClientRect().top - box.getBoundingClientRect().top - box.clientHeight / 3;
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
  state = await api("state"); selected = state.selected;
  if (previous !== selected) { rows = structuredClone(state.modules); focused = rows[0]; }
  options("revisions", state.records, selected);
  options("session", [{ id: "", label: "Standalone" }, ...state.connections.map(c => ({ id: c.id, label: c.name }))], connection);
  const fields = { Source: state.source, Active: state.active, Selected: selected, Parent: state.parent ?? "Bundled",
    Installed: state.installedRevision ?? state.source, Loaded: state.session ? state.loadedRevision ?? "No matching revision" : "Session unavailable" };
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
  options("captures", state.session?.captures ?? []); options("suites", state.session?.suites ?? []);
  options("models", (state.session?.models ?? []).map(id => ({ id, label:id })));
  options("base",state.records,el("base").value || state.active);
  options("target",state.records,previous === selected ? el("target").value || selected : selected);
  describeCapture();
  await refreshPair(preferredEvidence);
}
function describeCapture() {
  const capture = state.session?.captures.find(c => c.id === el("captures").value);
  el("captureDetails").textContent = capture ? [capture.model,"1 sample per revision",JSON.stringify(capture.input,null,2)].join("\n") :
    state.session ? "No captured request. Use /prompt-capture in this session." : "Select a connected Pi session.";
}
function selectedFork() {
  return recommendations[el("forks").selectedIndex];
}
function describeFork() {
  const fork = selectedFork();
  el("runFork").disabled = !fork;
  el("forkDetails").textContent = fork ? [fork.session + " · Turn " + fork.turn + " · " + fork.id,
    fork.scope, fork.model, fork.input, fork.reason].join("\n") :
    connection || state?.connections.length ? "No reproducible turn. Archived turns need a complete text prefix and the original supported model. For tool calls or compacted history, complete a turn while connected or select a captured response." :
    "Connect the owning Pi session to inspect its historical turns.";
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
  if (!sessions.length) list.append(node("p","No complete session with a recorded expectation. Use /prompt-task-capture with a reviewed file check, complete the task, and connect its Pi session."));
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
  const revision = async id => id === selected ? state : api("state",{candidate:id, session:""});
  const from = await revision(base);
  replayState = await revision(candidate);
  el("compositions").textContent = JSON.stringify({baseline:from.attribution,candidate:replayState.attribution},null,2);
  options("evidence", replayState.evidence.filter(e => e.active === base).map(e => ({ id:e.evidenceId, label:(e.suite ?? e.model ?? "Comparison") + " / " + (e.judgment ?? "Awaiting judgment") + " / " + e.evidenceId.slice(0,8) })), preferredEvidence);
  showEvidence();
  await refreshForks();
  await refreshSessions();
}
function tab(view) {
  const returning = view === "edit" && !el("replay").hidden;
  history.replaceState(null,"","/prompts/" + view);
  for (const b of document.querySelectorAll("[data-view]")) {
    el(b.dataset.view).hidden = b.dataset.view !== view; b.setAttribute("aria-current", String(b.dataset.view === view));
  }
  if (state && view === "replay") (el("mode").value === "sessions" ? refreshSessions() : refreshForks()).catch(e=>{el("notice").textContent=e.message;});
  if (returning && focused) {
    const section = el("rows").children[rows.indexOf(focused)];
    section?.querySelector("textarea")?.focus({preventScroll:true});
  }
}
for (const b of document.querySelectorAll("[data-view]")) b.onclick = () => tab(b.dataset.view);
el("revisions").onchange = handle(async () => { selected = el("revisions").value; await refresh(); });
el("session").onchange = handle(async () => { connection = el("session").value; await refresh(); });
el("refresh").onclick = handle(refresh);
el("add").onclick = () => { rows.push({ id:"user:",origin:"user",text:"" }); drawRows(); el("rows").lastChild.querySelector("input").focus(); };
el("compare").onclick = handle(async () => { el("target").value = selected; await refreshPair(); tab("replay"); });
el("save").onclick = handle(async () => { selected = await api("save", { modules:rows }); await refresh(); el("notice").textContent = "Saved " + selected + " · Parent " + state.parent + (state.evidence.length ? " · Previously tested" : " · Untested"); });
el("publish").onclick = handle(async () => { if (confirm("Publish " + state.active + " → " + selected + "?\n" + state.diff)) { await api("publish", { confirmed:true }); await refresh(); } });
el("evidence").onchange = showEvidence;
el("captures").onchange = describeCapture;
el("base").onchange = el("target").onchange = handle(refreshPair);
el("forks").onchange = describeFork;
el("mode").onchange = handle(async () => { for (const id of ["fork","sessions","single","suite"]) el(id).hidden = el("mode").value !== id; await refreshForks(); await refreshSessions(); });
el("runFork").onclick = handle(async () => {
  const point = selectedFork();
  const result = await api("fork",{session:point.owner ?? connection,entry:point.id,prefixDigest:point.prefixDigest,base:el("base").value,candidate:el("target").value});
  await refresh(result.evidenceId);
});
for (const [button,action] of [["evaluate","evaluate"],["runResponse","replay"]]) el(button).onclick = handle(async () => {
  const result = await api(action, { base:el("base").value,candidate:el("target").value,caseId:el("captures").value, suite:el("suites").value, model:el("models").value, samples:Number(el("samples").value) });
  await refresh(result.evidenceId);
});
el("judge").onclick = handle(async () => { const id = await api("judge", { base:evidence.active,candidate:evidence.candidate,evidence:evidence.evidenceId,rubric:el("rubric").value, judgment:el("judgment").value }); await refresh(id); });
el("promote").onclick = handle(async () => { if (confirm("Promote " + evidence.active + " → " + evidence.candidate + "?")) { await api("promote",{ base:evidence.active,candidate:evidence.candidate,evidence:evidence.evidenceId, confirmed:true }); await refresh(); } });
tab(location.pathname.endsWith("/replay") ? "replay" : "edit"); await handle(refresh)();
