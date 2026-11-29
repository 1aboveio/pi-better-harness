import { agentDirectory, icon, mountShell } from "/console-shell.mjs";
const el = id => document.getElementById(id);
const token = location.hash.slice(1) || sessionStorage.getItem("prompt-token");
if (token) sessionStorage.setItem("prompt-token",token);
history.replaceState(null,"",location.pathname + location.search);
const [,page,sessionId] = location.pathname.split("/");
mountShell();
const pages = {
  server: ["Server overview", "Local daemon and hosted sessions"],
  sessions: ["Sessions", "Hosted sessions by workspace"],
  catalog: ["Agent Catalog", "Roles and named agents"],
  mcp: ["MCP", "Configured servers and connection status"],
  skills: ["Skills", "Discovered skills in the selected session"],
  tools: ["Tools", "Registered tools and the active session tool set"]
};
const [title, subtitle] = sessionId ? ["Session TUI", "Read-only terminal"] : pages[page];
el("title").textContent = title;
el("subtitle").textContent = subtitle;
function node(tag,text) {
  const n = document.createElement(tag);
  if (text !== undefined) n.textContent = text;
  return n;
}
async function api(action,args = {}) {
  const res = await fetch("/api",{method:"POST",headers:{authorization:"Bearer " + token,"content-type":"application/json"},body:JSON.stringify({action,...args})});
  if (res.status === 403) throw Error("Open the private URL printed by the launcher.");
  const data = await res.json();
  if (!res.ok) throw Error(data.error);
  return data.result;
}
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
function sessions(data) {
  const panel = box("section","panel sessions-panel");
  const head = box("div","panel-head");
  head.append(node("h2","Hosted sessions"),box("span","count",data.sessions.length));
  if (page === "server") head.append(link("View all →","/sessions"));
  const filters = box("div","filters"), table = node("table"), tbody = table.createTBody();
  const header = table.createTHead().insertRow();
  for (const text of ["Session","Workspace","Status","Updated"]) header.append(node("th",text));
  const foot = box("div","panel-foot"), updated = node("span","Last check  " + clock(data.observedAt)), total = node("span");
  foot.append(updated,total);
  panel.append(head,filters,table,foot); content.append(panel);
  const params = new URLSearchParams(location.search);
  let selected = params.has("needsInput") ? "Needs input" : params.get("status") || "All";
  function setFilter(value) {
    selected = value;
    const url = new URL(location.href);
    url.searchParams.delete("needsInput"); url.searchParams.delete("status");
    if (value === "Needs input") url.searchParams.set("needsInput","");
    else if (value !== "All") url.searchParams.set("status",value);
    history.replaceState(null,"",url); draw();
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
  function draw() {
    chips.forEach((control,i) => {
      if (control.tagName === "LABEL") control.querySelector("input").checked = selected === states[i];
      else control.setAttribute("aria-pressed",String(selected === states[i]));
    });
    const rows = data.sessions.filter(row => selected === "All" || statusOf(row).toLowerCase() === selected.toLowerCase());
    tbody.replaceChildren();
    const groups = page === "sessions" ? Object.entries(Object.groupBy(rows,r=>r.cwd)) : [["",rows]];
    for (const [cwd,items] of groups) {
      if (cwd) { const group = tbody.insertRow().insertCell(); group.colSpan = 4; group.className = "group"; group.textContent = cwd; }
      for (const row of items) {
        const tr = tbody.insertRow(), a = link(row.name || row.sessionId,"/sessions/"+encodeURIComponent(row.sessionId));
        a.id = "session-"+row.sessionId; a.prepend(icon("square-terminal"));
        a.onclick = () => sessionStorage.setItem("console-back",JSON.stringify({path:location.pathname+location.search,id:a.id}));
        tr.insertCell().append(a);
        const folder = tr.insertCell(); folder.textContent = row.cwd?.split("/").filter(Boolean).at(-1) || row.cwd; folder.title = row.cwd;
        const status = statusOf(row); tr.insertCell().append(box("span","pill "+(status==="Needs input" ? "attention" : ""),status));
        tr.insertCell().textContent = clock(row.lastActivityAt || row.updatedAt || row.createdAt);
      }
    }
    if (!rows.length) {
      const empty = tbody.insertRow().insertCell(); empty.colSpan = 4; empty.className = "empty";
      empty.append(icon("panels-top-left"),node("p",data.sessions.length ? "No matching sessions." : "No hosted sessions."));
    }
    total.textContent = rows.length+" of "+data.sessions.length+" sessions";
  }
  draw();
  const back = JSON.parse(sessionStorage.getItem("console-back") || "null");
  if (back?.path === location.pathname+location.search) el(back.id)?.focus();
}
function detail() {
  const back = JSON.parse(sessionStorage.getItem("console-back") || "null");
  controls.append(link("Back to sessions",back?.path || "/sessions"));
  const screen = box("pre","terminal"), meta = box("dl","metadata"), info = box("aside","panel inspector");
  const layout = box("div","terminal-grid");
  info.append(node("h2","Session details"),meta); layout.append(screen,info); content.append(layout);
  let generation = 0, timer, previous;
  const read = async () => {
    const request = generation;
    try {
      const frame = await api("console_frame",{sessionId});
      if (request !== generation) return;
      const encoded = JSON.stringify(frame);
      if (encoded !== previous) {
        el("notice").textContent = frame.kind === "companion" ? "Companion terminal · Read only" : "Hosted session · Passive TUI";
        if (frame.cursor) {
          const lines = frame.screen.split("\n"), y = frame.cursor.y, x = frame.cursor.x;
          const line = Array.from(lines[y] ?? "");
          const cursor = node("mark",line[x] ?? " ");
          screen.replaceChildren(lines.slice(0,y).map(l=>l+"\n").join("")+line.slice(0,x).join(""),cursor,line.slice(x+1).join("")+"\n"+lines.slice(y+1).join("\n"));
        } else screen.textContent = frame.screen;
        meta.replaceChildren();
        for (const [name,value] of Object.entries({Name:frame.name,Workspace:frame.cwd,Branch:frame.branch,Session:frame.sessionId,Leaf:frame.leaf})) {
          if (value) meta.append(node("dt",name),node("dd",value));
        }
        for (const q of frame.questions) meta.append(node("dt","Needs input"),node("dd",q.question || q.title || JSON.stringify(q)));
        previous = encoded;
      }
    } catch (error) {
      if (request !== generation) return;
      previous = undefined; screen.textContent = ""; meta.textContent = ""; report(error);
    }
    timer = setTimeout(read,750);
  };
  addEventListener("pagehide",()=>{ generation++; clearTimeout(timer); });
  addEventListener("pageshow",e=>{ if(e.persisted) read(); });
  read();
}
async function inventory(data) {
  const catalog = page === "catalog";
  const catalogState = catalog ? await api("state") : null;
  if (catalogState) agentDirectory(catalogState.agentDir);
  const choices = catalog ? catalogState.connections.map(r=>[r.id,r.name]) : data.sessions.filter(r=>r.live).map(r=>[r.sessionId,r.name || r.sessionId]);
  const scope = select([["","Select session"],...choices]), query = node("input");
  query.type = "search"; controls.append(field("Session",scope),field("Search",query));
  const format = select([["Tree","Tree"],["Flat","Flat"]]), status = select([["","All"],["Active","Active"],["Registered","Registered"]]);
  format.id = "tools-view";
  if (page === "tools") controls.append(field("View",format),field("Status",status));
  const access = select([["project","Host context"],["personal","Personal only"]]);
  if (catalog) controls.append(field("Scope",access));
  let rows = [], selected, generation = 0;
  const draw = () => {
    content.replaceChildren();
    const list = rows.filter(r=>(!status.value || r.status === status.value) && [r.name,r.description,r.source].join(" ").toLowerCase().includes(query.value.toLowerCase()));
    const layout = box("div","inventory-grid"), results = box("section","panel inventory-list"), inspector = box("aside","panel inspector");
    layout.append(results,inspector); content.append(layout);
    const pick = row => {
      selected = row; inspector.replaceChildren(box("span","caption","Details"),node("h2",row.name),node("p",row.description || ""));
      const facts = box("dl","metadata");
      for (const [title,value] of Object.entries({Source:row.source,Status:row.status})) {
        if (value) facts.append(node("dt",title),node("dd",value));
      }
      const raw = node("details"); raw.append(node("summary","Full record"),node("pre",JSON.stringify(row,null,2)));
      inspector.append(facts,raw);
      for (const item of results.querySelectorAll("button")) item.setAttribute("aria-pressed",String(item.dataset.name === row.name));
    };
    const entry = row => { const item = button(row.name,()=>pick(row)); item.dataset.name = row.name; return item; };
    if (page === "tools" && format.value === "Flat") {
      const table = node("table"), head = node("tr"); head.append(...["Tool","Source","Session status","Description"].map(s=>node("th",s))); table.append(head);
      for (const row of list) { const tr = node("tr"), name = node("td"); name.append(entry(row)); tr.append(name,...[row.source,row.status,row.description].map(s=>node("td",s))); table.append(tr); }
      results.append(table);
    } else for (const [source,items] of Object.entries(Object.groupBy(list,r=>r.source || "Unknown source"))) {
      const group = node("details"); group.open = true; group.append(node("summary",source));
      for (const row of items) group.append(entry(row)); results.append(group);
    }
    if (list.length) pick(list.includes(selected) ? selected : list[0]);
    else { inspector.hidden = true; results.append(node("p","No matching entries.")); }
  };
  const load = async () => {
    const request = ++generation;
    rows = []; selected = null; content.replaceChildren(); el("notice").textContent = "";
    if (!scope.value) return;
    try {
      const next = catalog ? await api("catalog_read",{session:scope.value,personal:access.value==="personal"}) :
        await api("console_inventory",{sessionId:scope.value,inventory:page});
      if (request !== generation) return;
      rows = next.map(row=>({...row,source:row.source === "builtin" ? "Built-in" : row.source || "Unknown source"})); draw();
    } catch (error) { if (request === generation) report(error); }
  };
  scope.onchange = access.onchange = load;
  query.oninput = format.onchange = status.onchange = draw;
  if (choices.length) { scope.value = choices[0][0]; await load(); }
  else el("notice").textContent = catalog ? "Connect a Pi session with a catalog host." : "No live session available.";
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
let observation = 0;
async function overview(action = "console_status") {
  const request = ++observation;
  controls.replaceChildren(); content.replaceChildren(); el("notice").textContent = "";
  el("connection").replaceChildren();
  if (sessionId) return detail();
  const refresh = button("Refresh",()=>overview()); refresh.prepend(icon("refresh-cw"));
  el("actions").replaceChildren(refresh);
  if (page === "catalog") return inventory();
  const data = await api(action);
  if (request !== observation) return;
  agentDirectory(data.dir);
  if (page === "server") runtimeCards(data);
  if (data.status !== "Running") { el("notice").textContent = data.reason || data.status; return; }
  if (["server","sessions"].includes(page)) sessions(data); else await inventory(data);
}
overview().catch(report);
