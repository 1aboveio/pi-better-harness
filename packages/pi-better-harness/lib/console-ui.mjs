const el = id => document.getElementById(id);
const token = location.hash.slice(1) || sessionStorage.getItem("prompt-token");
if (token) sessionStorage.setItem("prompt-token",token);
history.replaceState(null,"",location.pathname + location.search);
const [,page,sessionId] = location.pathname.split("/");
const current = document.querySelector('header a[href="/' + page + '"]');
current?.setAttribute("aria-current","page");
el("title").textContent = sessionId ? "Session TUI" : current?.textContent;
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
function sessions(data) {
  const filter = node("input"); filter.type = "checkbox";
  filter.checked = new URLSearchParams(location.search).has("needsInput");
  controls.append(field("Needs input ",filter));
  const draw = () => {
    content.replaceChildren();
    const rows = data.sessions.filter(row => !filter.checked || row.needsInput.length);
    for (const [cwd,group] of Object.entries(Object.groupBy(rows,r=>r.cwd))) {
      content.append(node("h2",cwd));
      for (const row of group) {
        const anchor = link(row.name || row.sessionId,"/sessions/"+encodeURIComponent(row.sessionId));
        anchor.id = "session-" + row.sessionId;
        anchor.onclick = () => sessionStorage.setItem("console-back",JSON.stringify({path:location.pathname+location.search,id:anchor.id}));
        const p = node("p"); p.append(anchor," · ",row.needsInput.length ? "Needs input" : row.status); content.append(p);
      }
    }
    if (!rows.length) content.append(node("p","No matching sessions."));
  };
  filter.onchange = () => { history.replaceState(null,"",location.pathname+(filter.checked ? "?needsInput" : "")); draw(); };
  draw();
  const back = JSON.parse(sessionStorage.getItem("console-back") || "null");
  if (back?.path === location.pathname+location.search) el(back.id)?.focus();
}
function detail() {
  const back = JSON.parse(sessionStorage.getItem("console-back") || "null");
  controls.append(link("Back to sessions",back?.path || "/sessions"));
  const screen = node("pre"), meta = node("pre"); screen.className = "terminal";
  content.append(screen,meta);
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
        meta.textContent = [frame.name,frame.sessionId,frame.cwd,frame.branch,frame.leaf,...frame.questions.map(q=>JSON.stringify(q))].filter(Boolean).join("\n");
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
  const choices = catalog ? (await api("state")).connections.map(r=>[r.id,r.name]) : data.sessions.filter(r=>r.live).map(r=>[r.sessionId,r.name || r.sessionId]);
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
    const info = node("pre");
    const pick = row => { selected = row; info.textContent = JSON.stringify(row,null,2); };
    if (list.includes(selected)) pick(selected);
    if (page === "tools" && format.value === "Flat") {
      const table = node("table"), head = node("tr"); head.append(...["Tool","Source","Session status","Description"].map(s=>node("th",s))); table.append(head);
      for (const row of list) { const tr = node("tr"), name = node("td"); name.append(button(row.name,()=>pick(row))); tr.append(name,...[row.source,row.status,row.description].map(s=>node("td",s))); table.append(tr); }
      content.append(table);
    } else for (const [source,items] of Object.entries(Object.groupBy(list,r=>r.source || "Unknown source"))) {
      const group = node("details"); group.open = true; group.append(node("summary",source));
      for (const row of items) group.append(button(row.name,()=>pick(row))); content.append(group);
    }
    if (!list.length && scope.value && !el("notice").textContent) content.append(node("p","No matching entries."));
    content.append(info);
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
async function overview(action = "console_status") {
  controls.replaceChildren(); content.replaceChildren(); el("notice").textContent = "";
  if (sessionId) return detail();
  controls.append(button("Refresh",()=>overview()));
  if (page === "catalog") return inventory();
  const data = await api(action);
  if (page === "server") {
    const hello = data.hello;
    controls.append(node("h2",data.status),node("p",data.dir),node("p","Observed "+data.observedAt));
    if (hello) sessionStorage.setItem("console-last-handshake",JSON.stringify({at:data.observedAt,instance:hello.instanceId}));
    else {
      const last = JSON.parse(sessionStorage.getItem("console-last-handshake") || "null");
      if (last) controls.append(node("p","Last successful handshake (stale): "+last.instance+" · "+last.at));
    }
    if (hello) controls.append(node("pre",JSON.stringify({instance:hello.instanceId,build:hello.build ?? "Unavailable",piSDK:hello.piVersion,protocol:hello.protocolVersion},null,2)),
      node("p",data.upgradeError ? "Upgrade status unavailable · "+data.upgradeError : data.upgrade ? "Upgrade · "+data.upgrade.phase : "No recorded upgrade"));
    if (data.upgrade) {
      if (data.upgrade.reason) controls.append(node("p",data.upgrade.reason));
      for (const blocker of data.upgrade.blockers ?? []) {
        const p = node("p",JSON.stringify(blocker));
        const row = data.sessions.find(r=>r.sessionId === blocker.sessionId || r.sessionId === blocker.id);
        if (row) p.append(" ",link(row.name || row.sessionId,"/sessions/"+encodeURIComponent(row.sessionId)));
        controls.append(p);
      }
    }
    if (data.status === "Stopped") controls.append(button("Start server",()=>overview("console_start")));
  }
  if (data.status !== "Running") { el("notice").textContent = data.reason || data.status; return; }
  if (["server","sessions"].includes(page)) sessions(data); else await inventory(data);
}
overview().catch(report);
