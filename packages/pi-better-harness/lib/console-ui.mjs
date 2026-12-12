import { agentDirectory, icon, mountShell, observeSupervisorPending } from "/console-shell.mjs";
import { localInventorySessionId, mountHistoricalConversation, sessionDetail } from "/local-session-ui.mjs";
import { historyHref, mountSupervisor, mountSupervisorEvents, observeSupervisorSession, reviewHref } from "/supervisor-ui.mjs";
import { themePreference } from "/session-theme.mjs";
const el = id => document.getElementById(id);
const token = location.hash.slice(1) || sessionStorage.getItem("prompt-token");
if (token) sessionStorage.setItem("prompt-token",token);
history.replaceState(null,"",location.pathname + location.search);
const [,section,detailId] = location.pathname.split("/");
const page = section === "supervisor" && detailId ? "supervisor-" + detailId : section;
const sessionId = section === "sessions" ? detailId : undefined;
const archivedSession = sessionId && new URLSearchParams(location.search).get("history") === "1";
const pages = {
  server: ["Server overview", "Local runtime and sessions"],
  sessions: ["Sessions", "Sessions by workspace"],
  supervisor: ["Supervisor", "Steering reviews"],
  "supervisor-events": ["Supervisor Events", "Observations and decisions"],
  "supervisor-pending": ["Supervisor Pending", "Steering reviews and operation authorizations"],
  "supervisor-profiles": ["Supervisor Profiles", ""],
  "supervisor-settings": ["Supervisor Settings", "Agent directory preferences"],
  catalog: ["Agent Catalog", "Roles and named agents"],
  experiments: ["Experiments", ""],
  mcp: ["MCP", "Servers configured on this host"],
  skills: ["Skills", "Skills installed on this host"],
  tools: ["Tools", "Tools available on this host"],
  settings: ["Settings", ""]
};
const [title, subtitle] = sessionId?.startsWith("local-") ? ["Session", "Connected terminal"] :
  sessionId ? ["Session TUI", "Read-only terminal"] : pages[page];
el("title").textContent = title;
el("subtitle").textContent = subtitle;
function node(tag,text) {
  const n = document.createElement(tag);
  if (text !== undefined) n.textContent = text;
  return n;
}
async function requestJson(path, method, body) {
  const headers = {authorization:"Bearer " + token};
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(path, {method, headers, body:JSON.stringify(body)});
  if (res.status === 403) throw Error("Open the private URL printed by the launcher.");
  const data = await res.json();
  if (res.status === 409) throw Error(data.error + " Refresh to load the latest catalog.");
  if (!res.ok) throw Error(data.error);
  return data.result;
}
function api(action,args = {}) { return requestJson("/api", "POST", {action,...args}); }
function report(error) { el("notice").textContent = error.message; }
function button(text,fn) { const b = node("button",text); b.onclick = () => Promise.resolve().then(fn).catch(report); return b; }
function link(label,url) { const a = node("a",label); a.href = url; return a; }
function field(name,control) { const label = node("label",name); label.append(control); return label; }
function select(items) { const s = node("select"); s.append(...items.map(([id,label])=>new Option(label,id))); return s; }
const controls = el("controls"), content = el("content");
function box(tag, className, text) {
  const element = node(tag,text);
  element.className = className;
  return element;
}
function clock(value) {
  const time = new Date(value);
  return Number.isFinite(time.getTime()) ? time.toLocaleTimeString([], {hour:"2-digit",minute:"2-digit"}) : "Unavailable";
}
function sessions() {
  const panel = box("section","panel sessions-panel"), head = box("div","panel-head");
  const count = box("span","count");
  if (page === "server") head.append(node("h2","Sessions"),count,link("View all →","/sessions"));
  else head.append(count);
  const filters = box("div","filters"), table = node("table");
  table.setAttribute("aria-label","Sessions");
  const header = table.createTHead().insertRow();
  for (const text of ["Session","Workspace","Status","Updated"]) header.append(node("th",text));
  const empty = table.createTBody(), cell = empty.insertRow().insertCell(), message = node("p");
  cell.colSpan = 4; cell.className = "empty"; cell.append(icon("panels-top-left"),message);
  const foot = box("div","panel-foot"), updated = node("span"), total = node("span");
  foot.append(updated,total);
  panel.append(head,filters,table,foot); content.append(panel);
  const records = new Map(), peerIds = new Map(), visible = new Map(), groups = new Map();
  let reviewsBySession = new Map(), moreReviews;
  let daemonIds = new Set();
  let back = JSON.parse(sessionStorage.getItem("console-back") || "null");
  const params = new URLSearchParams(location.search);
  let selected = params.has("needsInput") ? "Needs input" : params.get("status") || "All";
  function setFilter(value) {
    selected = value;
    const url = new URL(location.href);
    url.searchParams.delete("needsInput"); url.searchParams.delete("status");
    if (value === "Needs input") url.searchParams.set("needsInput","");
    else if (value !== "All") url.searchParams.set("status",value);
    history.replaceState(null,"",url); filterRows();
  }
  const states = ["All","Needs input","Running","Idle"];
  const chips = states.map(label => {
    if (page === "sessions" && label === "Needs input") {
      const check = node("input"); check.type = "checkbox"; check.onchange = () => setFilter(check.checked ? label : "All");
      const control = field(label,check); control.className = "check-filter"; filters.append(control); return control;
    }
    const b = button(label,() => setFilter(label)); filters.append(b); return b;
  });
  const statusOf = row => row.needsInput?.length ? "Needs input" : row.displayStatus || row.status || "Unknown";
  function record(id) {
    if (!records.has(id)) records.set(id, { terminals: new Map() });
    return records.get(id);
  }
  function counts() {
    const size = records.size;
    count.textContent = page === "server" ? size : size + (size === 1 ? " session" : " sessions");
    total.textContent = visible.size + " of " + size + " sessions";
    empty.hidden = visible.size > 0;
    if (!empty.hidden) message.textContent = size ? "No matching sessions." : "No sessions.";
  }
  function showReview(id, anchor) {
    const review = reviewsBySession.get(id);
    anchor.hidden = !review && !moreReviews;
    if (anchor.hidden) return;
    anchor.textContent = review ? "Supervisor review" : "Supervisor history";
    anchor.href = review ? reviewHref(review.id) : historyHref(id);
  }
  function render(id) {
    const entry = records.get(id);
    const local = entry?.terminals.values().next().value, remote = entry?.daemon;
    if (!remote && !local) records.delete(id);
    const status = remote?.needsInput?.length ? "Needs input" : local ? (local.running ? "Running" : "Idle") : remote ? statusOf(remote) : "";
    const show = status && (selected === "All" || status.toLowerCase() === selected.toLowerCase());
    const cwd = local?.cwd || remote?.cwd || "";
    const groupKey = page === "sessions" ? cwd : "";
    let view = visible.get(id);
    if (view && (!show || view.key !== groupKey)) {
      view.tr.remove(); visible.delete(id);
      const old = groups.get(view.key);
      if (--old.size === 0) { old.body.remove(); groups.delete(view.key); }
      view = undefined;
    }
    if (!show) return;
    if (!view) {
      let group = groups.get(groupKey);
      if (!group) {
        const body = table.createTBody();
        if (groupKey) {
          const cell = body.insertRow().insertCell(); cell.colSpan = 4; cell.className = "group"; cell.textContent = cwd;
        }
        group = { body, size: 0 }; groups.set(groupKey,group);
      }
      const tr = group.body.insertRow(), a = node("a"), name = document.createTextNode("");
      group.size++;
      a.id = "session-" + id; a.append(icon("square-terminal"),name);
      a.onclick = () => sessionStorage.setItem("console-back",JSON.stringify({path:location.pathname+location.search,id:a.id}));
      const cell = tr.insertCell();
      cell.append(a);
      let reviewLink;
      if (page === "sessions") {
        reviewLink = box("a", "session-review-link", "Supervisor review");
        showReview(id, reviewLink);
        cell.append(reviewLink);
      }
      const folder = tr.insertCell(), pill = box("span","pill");
      tr.insertCell().append(pill);
      const replay = page === "sessions" && box("a", "session-review-link", "Replay from here");
      if (replay) cell.append(replay);
      view = { key:groupKey,tr,a,name,folder,pill,time:tr.insertCell(),reviewLink,replay };
      visible.set(id,view);
    }
    const route = local ? "local-" + local.id : id;
    view.a.href = "/sessions/" + encodeURIComponent(route);
    if (view.replay) {
      const nativeId = localInventorySessionId(local ?? {}) || remote?.sessionId;
      view.replay.hidden = !nativeId;
      if (nativeId) view.replay.href = "/experiments/replay?" + new URLSearchParams({target:"instruction", sessionId:nativeId,
        ...(local?.branchId && {branchId:local.branchId})});
    }
    view.name.data = (local?.name !== id && local?.name) || remote?.name || local?.name || id;
    view.folder.textContent = cwd.split("/").filter(Boolean).at(-1) || cwd; view.folder.title = cwd;
    view.pill.textContent = status; view.pill.classList.toggle("attention",status === "Needs input");
    view.time.textContent = clock(local?.updatedAt || remote?.lastActivityAt || remote?.updatedAt || remote?.createdAt);
    if (back?.id === view.a.id && back.path === location.pathname + location.search) { view.a.focus(); back = undefined; }
  }
  function filterRows() {
    chips.forEach((control,i) => {
      if (control.tagName === "LABEL") control.querySelector("input").checked = selected === states[i];
      else control.setAttribute("aria-pressed", String(selected === states[i]));
    });
    for (const id of records.keys()) render(id);
    counts();
  }
  function removeLocal(peerId) {
    const id = peerIds.get(peerId);
    if (id === undefined) return;
    peerIds.delete(peerId); records.get(id)?.terminals.delete(peerId);
    render(id); counts();
  }
  filterRows();
  return {
    updateReviews(reviews, nextCursor) {
      reviewsBySession = new Map();
      moreReviews = Boolean(nextCursor);
      for (const review of reviews) {
        const current = reviewsBySession.get(review.sessionId);
        if (!current || (current.decision !== "pending" && review.decision === "pending")) reviewsBySession.set(review.sessionId, review);
      }
      for (const [id,view] of visible) if (view.reviewLink) showReview(id, view.reviewLink);
    },
    updateDaemon(data) {
      const next = new Set();
      for (const row of data.sessions || []) {
        next.add(row.sessionId); record(row.sessionId).daemon = row; render(row.sessionId);
      }
      for (const id of daemonIds) if (!next.has(id)) { delete records.get(id).daemon; render(id); }
      daemonIds = next;
      updated.textContent = data.observedAt ? "Last check  " + clock(data.observedAt) : "";
      counts();
    },
    updateLocal(row) {
      const id = localInventorySessionId(row) || "local-" + row.id;
      if (peerIds.has(row.id) && peerIds.get(row.id) !== id) removeLocal(row.id);
      peerIds.set(row.id,id); record(id).terminals.set(row.id,row);
      render(id); counts();
    },
    removeLocal,
    clearLocal() { for (const peerId of peerIds.keys()) removeLocal(peerId); }
  };
}
function detail() {
  const {screen,meta,status,describe,observe} = sessionDetail(false, observeSession);
  observe(sessionId);
  let generation = 0, timer, previous;
  const read = async () => {
    const request = generation;
    try {
      const frame = await api("console_frame",{sessionId});
      if (request !== generation) return;
      const encoded = JSON.stringify(frame);
      if (encoded !== previous) {
        status.textContent = frame.kind === "companion" ? "Live terminal · View only" : "Session output · View only";
        describe(frame);
        if (frame.cursor) {
          const lines = frame.screen.split("\n"), y = frame.cursor.y, x = frame.cursor.x;
          const line = Array.from(lines[y] ?? "");
          const cursor = node("mark",line[x] ?? " ");
          screen.replaceChildren(lines.slice(0,y).map(l=>l+"\n").join("")+line.slice(0,x).join(""),cursor,line.slice(x+1).join("")+"\n"+lines.slice(y+1).join("\n"));
        } else screen.textContent = frame.screen;
        previous = encoded;
      }
    } catch (error) {
      if (request !== generation) return;
      previous = undefined; screen.textContent = ""; meta.textContent = ""; report(error);
      observe(sessionId);
    }
    timer = setTimeout(read,750);
  };
  addEventListener("pagehide",()=>{ generation++; clearTimeout(timer); });
  addEventListener("pageshow",e=>{ if(e.persisted) read(); });
  read();
}
function catalogDefaults(row, editor, refresh, { modelOnly = false, supervisor = false, savePreferences } = {}) {
  const form = box("fieldset", "catalog-defaults");
  form.append(node("legend", modelOnly ? "Catalog default model" : "Personal defaults"));
  const fields = new Map();
  const defaults = [["model", "Model", editor.models]];
  if (!modelOnly) defaults.push(["effort", "Reasoning effort", editor.efforts]);
  for (const [key, label, choices] of defaults) {
    const current = row.fields?.[key]?.value ?? "inherited";
    const input = select([["", "Keep current · " + current], ["inherit", "Inherit"], ...choices.map(value => [value, value])]);
    input.name = key;
    fields.set(key, input);
    form.append(field(label, input));
  }
  const status = node("p");
  status.setAttribute("role","status");
  const submit = async (op, preferences) => {
    form.disabled = true;
    try {
      if (savePreferences) await savePreferences(preferences);
      else await api(supervisor ? "supervisor_catalog" : "save_personal_defaults", {id:row.id, op, revision:editor.revision, preferences});
      await refresh();
    } catch (error) { status.textContent = error.message; }
    finally { form.disabled = false; }
  };
  const save = button(modelOnly ? "Save default model" : "Save personal defaults", async () => {
    const preferences = {};
    for (const [key, input] of fields) if (input.value) preferences[key] = input.value === "inherit" ? null : input.value;
    await submit("preferences", preferences);
  });
  save.disabled = true;
  save.className = "primary";
  form.onchange = () => { save.disabled = ![...fields.values()].some(input => input.value); };
  form.append(save);
  if (supervisor) {
    form.append(button("Restore bundled model and effort", () => submit("reset-runtime")));
  }
  form.append(status);
  return form;
}

function localScopeInventory() {
  const idsByPeer = new Map(), sessions = new Map();
  let onChange;
  function removeLocal(peerId) {
    const id = idsByPeer.get(peerId);
    if (!id) return;
    idsByPeer.delete(peerId);
    const peers = sessions.get(id);
    peers.delete(peerId);
    if (!peers.size) sessions.delete(id);
    onChange?.(id);
  }
  return {
    get: id => sessions.get(id)?.values().next().value,
    ids: () => sessions.keys(),
    observe(fn) { onChange = fn; },
    updateLocal(row) {
      const id = localInventorySessionId(row);
      if (idsByPeer.get(row.id) !== id) removeLocal(row.id);
      if (!id) return;
      let peers = sessions.get(id);
      if (!peers) sessions.set(id, peers = new Map());
      const previous = peers.get(row.id);
      if (previous && previous.name === row.name && previous.cwd === row.cwd) return;
      idsByPeer.set(row.id, id);
      peers.set(row.id, {name:row.name, cwd:row.cwd});
      onChange?.(id);
    },
    removeLocal,
    clearLocal() { for (const id of idsByPeer.keys()) removeLocal(id); },
  };
}

function supervisorScope(data, save) {
  const scope = select([["all", "All sessions"], ["selected", "Selected sessions"]]);
  scope.id = "supervisor-scope";
  const control = field("Session scope", scope);
  control.className = "supervisor-setting-row";
  const fields = box("fieldset", "supervisor-scenario-controls");
  const picker = node("div");
  picker.setAttribute("role", "group");
  picker.setAttribute("aria-label", "Sessions");
  const empty = node("p", "No sessions selected.");
  const unavailable = node("p", data.sessionsError ? `Could not load hosted sessions. ${data.sessionsError}` : "No active sessions available.");
  const rows = new Map();
  const hosted = new Map(data.sessions.map(row => [row.sessionId, row]));
  let selected = new Set(data.settings.sessionIds);
  const selection = node("div");
  selection.append(empty, unavailable, picker);
  fields.append(control, selection);

  function showEmpty() {
    empty.hidden = selected.size > 0;
    unavailable.hidden = !data.sessionsError && rows.size > 0;
  }

  function drawSession(id) {
    const local = supervisorLocalSessions.get(id), remote = hosted.get(id);
    const checked = selected.has(id);
    let view = rows.get(id);
    if (!local && !remote && !checked) {
      view?.row.remove();
      rows.delete(id);
      return;
    }
    if (!view) {
      const input = node("input");
      input.type = "checkbox";
      input.value = id;
      const name = node("span"), label = node("label");
      label.append(input, name);
      const detail = box("span", "supervisor-setting-state"), row = box("div", "supervisor-setting-row");
      row.append(label, detail);
      input.onchange = () => {
        const next = new Set(selected);
        if (input.checked) next.add(id);
        else next.delete(id);
        return save(input, {op:"scope", scope:scope.value, sessionIds:[...next]});
      };
      view = {row, input, name, detail};
      rows.set(id, view);
      picker.append(row);
    }
    const name = (local?.name !== id && local?.name) || remote?.name || id;
    const cwd = local?.cwd || remote?.cwd;
    const detail = [cwd, name !== id && id, !local && !remote && "Unavailable"].filter(Boolean).join(" · ");
    if (view.name.textContent !== name) view.name.textContent = name;
    if (view.detail.textContent !== detail) {
      view.detail.textContent = detail;
      view.input.setAttribute("aria-description", detail);
    }
    if (view.input.checked !== checked) view.input.checked = checked;
  }

  scope.onchange = () => save(scope, {op:"scope", scope:scope.value, sessionIds:[...selected]});
  for (const id of new Set([...hosted.keys(), ...supervisorLocalSessions.ids(), ...selected])) drawSession(id);
  supervisorLocalSessions.observe(id => { drawSession(id); showEmpty(); });

  return {fields, scope, display(settings, input) {
    scope.value = settings.scope;
    selection.hidden = settings.scope !== "selected";
    const next = new Set(settings.sessionIds), previous = selected;
    selected = next;
    for (const id of previous) if (!next.has(id)) drawSession(id);
    for (const id of next) if (!previous.has(id)) drawSession(id);
    if (input?.type === "checkbox" && previous.has(input.value) === next.has(input.value)) drawSession(input.value);
    showEmpty();
  }};
}

async function supervisorSettings() {
  const version = observation;
  el("notice").textContent = "Loading Supervisor settings…";
  const data = await api("supervisor_settings", {op:"read"});
  if (version !== observation) return;
  el("notice").textContent = "";
  agentDirectory(data.dir);

  const settings = box("section", "supervisor-settings-section");
  const status = node("p");
  status.setAttribute("role", "status");
  const scopeEditor = supervisorScope(data, save);
  const refreshButton = el("actions").querySelector("button");
  const controls = box("fieldset", "supervisor-scenario-controls");
  controls.append(node("legend", "Scenarios"));
  const switchInput = node("input");
  switchInput.type = "checkbox";
  switchInput.setAttribute("role", "switch");
  const master = box("label", "supervisor-setting-row");
  const mode = box("span", "supervisor-setting-state");
  master.append(switchInput, node("span", "Supervisor mode"), mode);
  const inputs = new Map();
  for (const {id, label, availability} of data.scenarios) {
    const input = node("input");
    input.type = "checkbox";
    input.id = "supervisor-" + id;
    const name = field(label, input);
    name.prepend(input);
    const state = box("span", "supervisor-setting-state", availability);
    state.id = input.id + "-availability";
    input.setAttribute("aria-describedby", state.id);
    const row = box("div", "supervisor-setting-row");
    row.append(name, state);
    controls.append(row);
    inputs.set(id, input);
    input.onchange = () => save(input, {op:"scenario", id, selected:input.checked});
  }
  switchInput.onchange = () => save(switchInput, {op:"enabled", enabled:switchInput.checked});
  const triggerForm = box("form", "supervisor-trigger-form");
  const gateFields = box("fieldset", "catalog-defaults");
  gateFields.append(node("legend", "Event triggers"));
  const gateMode = node("select");
  for (const value of ["Auto", "Decision", "Rule"]) gateMode.append(new Option(value, value));
  const classifier = node("input");
  classifier.placeholder = "provider/model";
  classifier.maxLength = 200;
  const cooldown = node("input");
  Object.assign(cooldown, {type:"number", min:"0", max:"3600", step:"1", required:true});
  gateFields.append(field("Classifier mode", gateMode), field("Pi classifier model", classifier), field("Review cooldown (seconds)", cooldown));
  const conditions = new Map();
  for (const [id, label] of [["repeated-read", "Repeated reads"], ["commit-change", "Commit changes"],
    ["tool-error", "Tool errors"], ["tool-success", "Successful tools"], ["no-progress", "No-progress deadlines"]]) {
    const input = node("input");
    input.type = "checkbox";
    const name = field(label, input);
    name.className = "supervisor-trigger-choice";
    name.prepend(input);
    conditions.set(id, input);
    gateFields.append(name);
  }
  const saveTriggers = node("button", "Save trigger settings");
  gateFields.append(saveTriggers);
  triggerForm.append(gateFields);
  triggerForm.onsubmit = event => {
    event.preventDefault();
    void save(saveTriggers, {op:"gate", gate:{mode:gateMode.value, classifier:classifier.value.trim(), cooldownSeconds:cooldown.valueAsNumber,
      conditions:[...conditions].filter(([, input]) => input.checked).map(([id]) => id)}});
  };
  gateMode.onchange = () => { classifier.disabled = gateMode.value === "Rule"; };
  let current = data.settings;
  const display = () => {
    switchInput.checked = current.enabled;
    mode.textContent = current.enabled ? "On" : "Off";
    for (const [id, input] of inputs) input.checked = current.scenarios.includes(id);
  };
  async function save(input, change) {
    refreshButton.disabled = switchInput.disabled = controls.disabled = gateFields.disabled = scopeEditor.fields.disabled = true;
    status.textContent = "Saving…";
    try {
      current = await api("supervisor_settings", change);
      if (change.op === "gate") {
        displayGate();
        classifierStatus.textContent = current.classifierAvailability;
      }
      status.textContent = change.op === "gate" ? "Trigger settings saved." : "Supervisor settings saved.";
    } catch (error) { status.textContent = error.message; }
    finally {
      display();
      if (change.op === "scope") scopeEditor.display(current, input);
      refreshButton.disabled = switchInput.disabled = controls.disabled = gateFields.disabled = scopeEditor.fields.disabled = false;
      if (document.activeElement === document.body) (input.isConnected ? input : scopeEditor.scope).focus();
    }
  }
  function displayGate() {
    gateMode.value = current.gate.mode;
    classifier.value = current.gate.classifier;
    classifier.disabled = gateMode.value === "Rule";
    cooldown.value = current.gate.cooldownSeconds;
    for (const [id, input] of conditions) input.checked = current.gate.conditions.includes(id);
  }
  display();
  scopeEditor.display(current);
  displayGate();
  settings.append(master, scopeEditor.fields, controls, triggerForm, status);

  const capability = box("section", "supervisor-settings-section");
  const facts = box("dl", "metadata");
  const classifierStatus = node("dd", data.capabilities.Classifier);
  for (const [name, detail] of Object.entries(data.capabilities)) facts.append(node("dt", name), name === "Classifier" ? classifierStatus : node("dd", detail));
  capability.append(node("h2", "Availability"), facts);

  const diagnostic = box("section", "supervisor-settings-section");
  diagnostic.append(node("h2", "Diagnostic preferences"));
  const {row, editor} = data.catalog ?? {};
  if (row?.fields) {
    const values = box("dl", "metadata");
    for (const [key, label] of [["model", "Effective model"], ["effort", "Effective reasoning effort"]]) {
      const source = row.preferenceSources?.[key];
      const origin = source ? (source.bundled ? "bundled" : source.scope) + " · " + source.path
        : row.fields[key].value === null ? "No catalog value" : row.winningSource?.scope;
      const value = node("dd", row.fields[key].value ?? "Inherited · unset in catalog");
      value.id = "supervisor-effective-" + key;
      if (origin) value.append(box("small", "supervisor-origin", origin));
      values.append(node("dt", label), value);
    }
    const refresh = async () => {
      await overview();
      el("notice").textContent = "Supervisor diagnostic preferences saved.";
    };
    diagnostic.append(values, catalogDefaults(row, editor, refresh, {supervisor:true}), supervisorInstructions(row, editor, refresh));
  } else diagnostic.append(node("p", data.catalogError ?? row?.validation?.[0]?.message ?? "Supervisor role unavailable."));
  content.append(settings, capability, diagnostic);
}

function supervisorInstructions(row, editor, refresh) {
  const details = box("details", "supervisor-record");
  const text = node("textarea");
  text.rows = 10;
  text.value = row.instructions ?? "";
  const form = box("fieldset", "catalog-defaults");
  const status = node("p");
  status.setAttribute("role", "status");
  const submit = async op => {
    form.disabled = true;
    try {
      await api("supervisor_catalog", {op, revision:editor.revision, ...(op === "instructions" && {instructions:text.value})});
      await refresh();
    } catch (error) { status.textContent = error.message; }
    finally { form.disabled = false; }
  };
  const save = button("Save personal instructions", () => submit("instructions"));
  save.disabled = true;
  text.oninput = () => { save.disabled = !text.value.trim() || text.value === row.instructions; };
  form.append(field("Diagnostic instructions", text), save);
  if (row.winningSource?.scope === "user" && row.shadowed.some(source => source.scope === "bundled"))
    form.append(button("Restore bundled instructions", () => submit("reset-definition")));
  form.append(status);
  details.append(node("summary", "Effective instructions"), node("p", row.winningSource?.path), form);
  return details;
}
async function inventory() {
  const version = observation;
  el("notice").textContent = "Loading…";
  const read = async () => {
    const inventory = await api("host_inventory", {inventory:page});
    if (page !== "catalog" || inventory.editor || inventory.needsServer) return inventory;
    try {
      const {roles, editor:roleEditor} = await requestJson("/api/role-defaults", "GET");
      return {...inventory, rows:[...roles, ...inventory.rows.filter(row => row.kind !== "role")], roleEditor};
    } catch (error) {
      return {...inventory, roleEditorError:error.message};
    }
  };
  let {dir, rows, editor, needsServer, roleEditor, roleEditorError} = await read();
  if (version !== observation) return;
  el("notice").textContent = roleEditorError ? "Could not load role model choices. " + roleEditorError : "";
  agentDirectory(dir);
  if (needsServer) {
    el("notice").textContent = "Start the local server to edit personal agent defaults.";
    const start = button("Start server", async () => {
      start.disabled = true;
      try { await api("console_start"); await overview(); }
      finally { start.disabled = false; }
    });
    content.append(start);
    return;
  }
  if (page === "mcp") {
    if (!rows.length) return content.append(node("p","No MCP servers configured."));
    const table = node("table"), head = node("tr"); head.append(...["Server","Status","Authentication"].map(label=>node("th",label))); table.append(head);
    for (const server of rows) {
      const row = node("tr"), state = node("td",server.status), action = node("td");
      if (server.canAuthenticate) {
        const login = button("Authenticate",async () => {
          login.disabled = true; state.textContent = "Waiting for sign-in…";
          try { await api("mcp_authenticate",{server:server.name}); state.textContent = "Authenticated"; }
          catch (error) { state.textContent = error.message; }
          finally { login.disabled = false; }
        });
        action.append(login);
      }
      row.append(node("td",server.name),state,action); table.append(row);
    }
    return content.append(table);
  }
  const query = node("input"); query.type = "search"; controls.append(field("Search",query));
  const format = select([["Tree","Tree"],["Flat","Flat"]]);
  format.id = "tools-view";
  if (page === "tools") controls.append(field("View",format));
  const expandedTools = new Set();
  let selected;
  const refreshDefaults = async (row, message) => {
    if (version !== observation) return;
    const updated = await read();
    if (version !== observation) return;
    ({rows, editor, roleEditor} = updated);
    selected = rows.find(item => item.id === selected?.id);
    draw();
    el("notice").textContent = message + row.name + "." +
      (updated.roleEditorError ? " Could not reload role model choices. " + updated.roleEditorError : "");
  };
  const draw = () => {
    content.replaceChildren();
    const search = query.value.trim().toLowerCase();
    const list = rows.filter(r=>[r.name,r.description,r.source,r.provider,r.path].join(" ").toLowerCase().includes(search));
    const toolTree = page === "tools" && format.value === "Tree";
    const layout = box("div","inventory-grid"), results = box("section","panel inventory-list"), inspector = box("aside","panel inspector");
    layout.append(results,inspector); content.append(layout);
    const pick = row => {
      inspector.hidden = false;
      selected = row; inspector.replaceChildren(box("span","caption","Details"),node("h2",row.name),node("p",row.description || ""));
      const facts = box("dl","metadata");
      for (const [title,value] of Object.entries({Source:row.source,Provider:row.provider,Path:row.path,Status:row.status})) {
        if (value) facts.append(node("dt",title),node("dd",value));
      }
      const raw = node("details"); raw.append(node("summary","Full record"),node("pre",JSON.stringify(row,null,2)));
      inspector.append(facts);
      if (page === "catalog" || page === "skills") {
        const isSupervisor = row.id === "role.supervisor" || row.roleId === "role.supervisor";
        inspector.append(link(page === "catalog" ? "Evaluate role" : "Evaluate skill", "/experiments/replay?" + new URLSearchParams({
          target:isSupervisor ? "supervisor" : "instruction", kind:isSupervisor ? "profile" : page === "catalog" ? "role" : "skill-content",
          candidate:isSupervisor ? "custom" : row.id || row.name,
        })));
      }
      if (editor && row.fields) {
        inspector.append(catalogDefaults(row, editor, () => refreshDefaults(row, "Saved personal defaults for ")));
      } else if (roleEditor && row.kind === "role" && row.fields) {
        const {revision} = roleEditor;
        inspector.append(catalogDefaults(row, roleEditor, () => refreshDefaults(row, "Saved default model for "), {
          modelOnly:true,
          savePreferences:preferences => requestJson("/api/role-defaults", "PUT", {id:row.id, revision, preferences})
        }));
      }
      inspector.append(raw);
      for (const item of results.querySelectorAll("button")) item.setAttribute("aria-pressed",String(item.dataset.name === row.name));
    };
    const entry = row => { const item = button(row.name,()=>pick(row)); item.dataset.name = row.name; return item; };
    if (page === "tools" && format.value === "Flat") {
      const table = node("table"), head = node("tr"); head.append(...["Tool","Source","Status","Description"].map(s=>node("th",s))); table.append(head);
      for (const row of list) { const tr = node("tr"), name = node("td"); name.append(entry(row)); tr.append(name,...[row.source,row.status,row.description].map(s=>node("td",s))); table.append(tr); }
      results.append(table);
    } else if (page === "catalog") {
      for (const row of list) results.append(entry(row));
    } else for (const [source,items] of Object.entries(Object.groupBy(list,r=>r.source || "Unknown source"))) {
      const group = node("details"); group.open = !toolTree || !!search || expandedTools.has(source);
      if (toolTree && !search) group.ontoggle = () => {
        if (!group.isConnected) return;
        if (group.open) expandedTools.add(source); else expandedTools.delete(source);
      };
      group.append(node("summary",source));
      for (const row of items) group.append(entry(row)); results.append(group);
    }
    inspector.hidden = true;
    if (list.includes(selected)) pick(selected);
    else if (list.length && (!toolTree || search)) pick(list[0]);
    if (!list.length) results.append(node("p",rows.length ? "No matching entries." : ({skills:"No skills installed.",tools:"No tools registered.",catalog:"No catalog entries."})[page]));
  };
  query.oninput = format.onchange = draw;
  draw();
}
function runtimeCards(data) {
  const cards = box("div","runtime-cards"), runtime = box("section","runtime"), upgrade = box("section","upgrade panel");
  const caption = box("div","caption","Managed runtime"); caption.prepend(icon("server"));
  const state = box("h2","runtime-state",data.status === "Running" ? "Connected" : data.status);
  state.dataset.connected = String(data.status === "Running");
  const glyph = icon("server"); glyph.classList.add("runtime-glyph");
  runtime.append(caption,state,glyph);
  const hello = data.hello;
  if (hello) {
    const facts = box("dl","facts");
    for (const [label,value] of [["Build",hello.build?.serverVersion],["Pi SDK",hello.piVersion],["Protocol","v"+hello.protocolVersion]]) {
      const cell = node("div"); cell.append(node("dt",label),node("dd",value ?? "Unavailable")); facts.append(cell);
    }
    runtime.append(facts);
    sessionStorage.setItem("console-last-handshake",JSON.stringify({at:data.observedAt,instance:hello.instanceId}));
  } else {
    if (data.status === "Stopped") runtime.append(button("Start server",()=>overview("console_start")));
    const last = JSON.parse(sessionStorage.getItem("console-last-handshake") || "null");
    if (last) runtime.append(node("p","Last connected " + clock(last.at)));
  }
  const label = box("div","caption","Runtime upgrade"); label.prepend(icon("upload"));
  const phase = data.upgrade?.phase;
  const heading = data.upgradeError || !hello ? "Unavailable" : phase === "ready" ? "Ready" : phase === "prepared" ? "Waiting for idle" : phase ? phase[0].toUpperCase()+phase.slice(1) : "No upgrade recorded";
  upgrade.append(label,node("h2",heading));
  const message = data.upgradeError || data.upgrade?.reason || (phase === "ready" && data.upgrade.desiredBuild?.serverVersion ? "Activated build " + data.upgrade.desiredBuild.serverVersion : "");
  if (message) upgrade.append(node("p",message));
  for (const blocker of data.upgrade?.blockers ?? []) {
    const item = node("p",blocker.reason || blocker.kind || JSON.stringify(blocker));
    const row = data.sessions?.find(r => r.sessionId === blocker.sessionId || r.sessionId === blocker.id);
    if (row) item.append(" · ",link(row.name || row.sessionId,"/sessions/"+encodeURIComponent(row.sessionId)));
    upgrade.append(item);
  }
  upgrade.append(link("View sessions →","/sessions")); cards.append(runtime,upgrade); controls.append(cards);
  const details = box("details","panel disclosure"); details.append(node("summary","Connection details"));
  const list = box("dl","metadata");
  for (const [k,v] of Object.entries({Status:data.status,Directory:data.dir,Socket:data.serverDir,Instance:hello?.instanceId,Build:hello?.build?.contentId,Observed:data.observedAt})) {
    if (v) list.append(node("dt",k),node("dd",v));
  }
  details.append(list); el("connection").replaceChildren(details);
}
const sessionList = !sessionId && ["sessions","server"].includes(page) ? sessions() : undefined;
const supervisorLocalSessions = page === "supervisor-settings" ? localScopeInventory() : undefined;
const inspect = ["catalog","mcp","skills","tools"].includes(page);
const requestReview = (op, fields) => api("supervisor_reviews", {op,...fields});
let refreshSupervisorEvent;
function observeSession(info) {
  const observe = observeSupervisorSession(info, requestReview, loadReviews);
  let currentId, fetching, lastEvent;
  refreshSupervisorEvent = async () => {
    if (!currentId || fetching === currentId) return;
    const requested = fetching = currentId;
    try {
      const event = await requestReview("event", {sessionId: requested});
      if (currentId === requested) {
        lastEvent = event;
        observe(requested, event);
      }
    } catch { /* Keep the last verified event while the daemon is unavailable. */ }
    finally { if (fetching === requested) fetching = undefined; }
  };
  return (id, event) => {
    if (id !== currentId) {
      currentId = id;
      lastEvent = undefined;
      if (id && !event) void refreshSupervisorEvent();
    }
    if (event) lastEvent = event;
    observe(id, lastEvent);
  };
}
const {setSupervisorPending} = mountShell(sessionList ?? supervisorLocalSessions, observeSession);
if (token) observeSupervisorPending(() => {
  void refreshSupervisorEvent?.();
  return requestReview("pending");
}, setSupervisorPending);
let reviewObservation = 0;
async function loadReviews(cursor) {
  const request = ++reviewObservation;
  try {
    const result = await requestReview(page === "supervisor-pending" ? "pending-list" : "list", cursor ? {cursor} : {});
    if (request === reviewObservation) {
      setSupervisorPending(result.pendingCount);
      if (page === "sessions") sessionList?.updateReviews(result.reviews, result.nextCursor);
    }
    return result;
  } catch (error) {
    if (request === reviewObservation) {
      setSupervisorPending();
      sessionList?.updateReviews([]);
    }
    throw error;
  }
}
let observation = 0;
async function overview(action = "console_status") {
  const request = ++observation;
  if (sessionId?.startsWith("local-")) return;
  supervisorLocalSessions?.observe(undefined);
  controls.replaceChildren(); if (!sessionList) content.replaceChildren(); el("notice").textContent = "";
  el("connection").replaceChildren();
  if (sessionId) return detail();
  const refresh = button("Refresh",()=>{ if (token) loadReviews().catch(() => {}); return overview(); }); refresh.prepend(icon("refresh-cw"));
  el("actions").replaceChildren(refresh);
  if (inspect) return inventory();
  if (page === "supervisor-settings") return supervisorSettings();
  const data = await api(action);
  if (request !== observation) return;
  agentDirectory(data.dir);
  if (page === "server") runtimeCards(data);
  sessionList?.updateDaemon(data);
  if (data.status !== "Running" && !inspect) { el("notice").textContent = data.reason || data.status; return; }
}
if (archivedSession) {
  mountHistoricalConversation({content, api, sessionId, title:el("title"), subtitle:el("subtitle")}).catch(report);
} else if (page === "experiments" || page === "supervisor-profiles") {
  if (token) loadReviews().catch(() => {});
  import("/experiments-ui.mjs").then(({mountExperiments, mountProfiles}) =>
    (page === "experiments" ? mountExperiments : mountProfiles)({content, controls, api, status:el("notice")})).catch(report);
} else if (page === "settings") {
  const appearance = box("section", "settings-appearance");
  appearance.setAttribute("aria-labelledby", "settings-appearance-title");
  const heading = node("h2", "Appearance"); heading.id = "settings-appearance-title";
  const row = box("div", "settings-theme-row"), label = node("span", "Theme"), mount = node("div");
  const status = node("p"); status.setAttribute("role", "status");
  row.append(label, mount);
  appearance.append(heading, row, status);
  content.append(appearance);
  import("/session-chat.mjs").then(({ mountThemeMenu }) => mountThemeMenu(mount, themePreference))
    .catch(() => { status.textContent = "Could not load theme settings. Reload the page to try again."; });
} else if (page === "supervisor-events") {
  mountSupervisorEvents({request:requestReview,content,actions:el("actions"),status:el("notice")});
} else if (page === "supervisor" || page === "supervisor-pending") {
  mountSupervisor({request:requestReview,loadList:loadReviews,content,actions:el("actions"),status:el("notice")});
} else {
  if (token && page !== "supervisor-settings") {
    loadReviews().catch(() => {});
    addEventListener("pageshow", event => { if (event.persisted) loadReviews().catch(() => {}); });
  }
  overview().catch(report);
}
