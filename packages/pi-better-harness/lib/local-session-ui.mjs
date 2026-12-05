function element(tag, text) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  return node;
}

const observedSessionId = row => row.sessionId || (/^[a-f0-9-]{36}$/i.test(row.name) ? row.name : undefined);

export function sessionDetail(interactive, observeSession) {
  const back = element("a","Back to sessions");
  const previous = JSON.parse(sessionStorage.getItem("console-back") || "null");
  back.href = previous?.path || "/sessions";
  if (previous?.path?.startsWith("/server")) back.textContent = "Back to Server";
  back.className = "detail-back";
  document.querySelector(".page-head").before(back);
  const grid = element("div"), panel = element("section"), bar = element("header"), info = element("aside");
  grid.className = "detail-grid"; panel.className = "detail-terminal"; info.className = "panel detail-info";
  const caption = element("b","Pi TUI");
  const icon = document.createElementNS("http://www.w3.org/2000/svg","svg");
  icon.setAttribute("class","icon"); icon.setAttribute("aria-hidden","true");
  const use = document.createElementNS(icon.namespaceURI,"use"); use.setAttribute("href","/console-icons.svg#square-terminal"); icon.append(use);
  const expand = element("button","Expand terminal");
  function resize(expanded) {
    grid.classList.toggle("expanded",expanded); expand.setAttribute("aria-expanded",String(expanded));
    expand.textContent = expanded ? "Restore terminal" : "Expand terminal";
  }
  resize(false); expand.onclick = () => resize(!grid.classList.contains("expanded"));
  document.addEventListener("keydown", event => { if (event.key === "Escape" && !event.target.closest?.(".xterm") && grid.classList.contains("expanded")) { resize(false); expand.focus(); } });
  bar.append(icon,caption,expand);
  const screen = element(interactive ? "div" : "pre");
  screen.className = "detail-screen"; screen.tabIndex = 0;
  const foot = element("div"), status = element("span");
  status.setAttribute("role","status"); foot.className = "detail-footer"; foot.append(status);
  panel.append(bar,screen,foot);
  const meta = element("dl"); info.append(element("h2","Session details"),meta); grid.append(panel,info);
  document.getElementById("content").append(grid);
  const observe = observeSession?.(info);
  function describe(row) {
    const id = observedSessionId(row);
    const folder = row.cwd?.split("/").filter(Boolean).at(-1);
    const title = row.name && row.name !== id ? row.name : folder ? "Session in " + folder : "Session";
    document.getElementById("title").textContent = title;
    document.getElementById("subtitle").textContent = interactive ? "Interactive session" : "Read-only terminal";
    const fields = [["Working directory",row.cwd],["Branch",row.branch],["Session ID",id],["Updated",row.updatedAt && new Date(row.updatedAt).toLocaleTimeString()]];
    for (const q of row.questions || []) fields.push(["Needs input",q.question || q.title || JSON.stringify(q)]);
    meta.replaceChildren(...fields.filter(([,v])=>v).flatMap(([label,v])=>[element("dt",label),element("dd",v)]));
    observe?.(id, row.supervisorEvent);
  }
  return { screen, panel, foot, status, describe, meta, observe };
}

function messageComposer(view, send) {
  const form = element("form"), input = element("textarea"), button = element("button","Send");
  form.className = "detail-composer";
  input.placeholder = "Message Pi…"; input.setAttribute("aria-label","Message Pi");
  input.rows = 2; input.maxLength = 32000;
  button.type = "submit"; button.disabled = true;
  form.append(input,button); view.foot.before(form);
  const feedback = element("span");
  feedback.setAttribute("role","status"); view.foot.append(feedback);
  let connected = false, pending;
  function update() {
    button.disabled = !connected || pending !== undefined || !input.value.trim();
  }
  input.oninput = update;
  input.onkeydown = event => {
    if (event.key !== "Enter" || event.shiftKey || event.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    if (!event.repeat) form.requestSubmit();
  };
  form.onsubmit = event => {
    event.preventDefault();
    if (button.disabled || !send(input.value)) return;
    pending = input.value;
    feedback.textContent = "Sending…"; update(); input.focus();
  };
  function finish(error) {
    if (pending === undefined) return;
    if (!error && input.value === pending) input.value = "";
    pending = undefined;
    feedback.textContent = error || ""; update();
  }
  return {
    setConnected(value) {
      if (connected === value) return;
      connected = value;
      if (!value && pending !== undefined) finish("Delivery unconfirmed. Check the terminal before sending again.");
      else update();
    },
    finish
  };
}

export function mountLocalSessions(list, observeSession) {
  const token = location.hash.slice(1) || sessionStorage.getItem("prompt-token");
  if (!token) return;
  const [, page, selected] = location.pathname.split("/");
  const detail = page === "sessions" && selected?.startsWith("local-");
  if (!list && !detail) return;
  const focus = list ? "list" : detail ? selected.slice(6) : "";
  let socket, retry, active = true, terminal, loading, lastFrame, lastRow;
  const view = detail ? sessionDetail(true, observeSession) : null;
  const composer = view && messageComposer(view, text => {
    if (socket?.readyState !== WebSocket.OPEN) return false;
    socket.send(JSON.stringify({type:"send",text}));
    return true;
  });
  const status = view?.status || element("p");
  if (detail) {
    const css = document.createElement("link");
    css.rel = "stylesheet"; css.href = "/xterm.css"; document.head.append(css);
    status.textContent = "Connecting…";
  }
  function draw(msg) {
    composer.setConnected(true);
    lastFrame = msg.screen;
    if (!lastRow || lastRow.updatedAt !== msg.row.updatedAt || lastRow.name !== msg.row.name || lastRow.sessionId !== msg.row.sessionId) view.describe(msg.row);
    else view.observe?.(observedSessionId(msg.row), msg.row.supervisorEvent);
    lastRow = msg.row;
    status.textContent = msg.row.running ? "Running" : "Connected";
    if (terminal) return terminal.draw(lastFrame);
    loading ??= import("/terminal-view.mjs").then(({terminalView}) => {
      terminal = terminalView(view.screen,data => {
        if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify({type:"input",data}));
      });
      terminal.draw(lastFrame);
      if (document.activeElement === document.body) terminal.focus();
    }).catch(() => { status.textContent = "Terminal renderer unavailable. Reload the page."; });
  }
  function receive(msg) {
    if (msg.type === "setting" && msg.enabled === false) {
      // A still-running preview launcher may require the old opt-in handshake after a UI update.
      socket.send(JSON.stringify({ type: "setting", enabled: true }));
    } else if (list && msg.type === "row") {
      list.updateLocal(msg.row);
    } else if (list && msg.type === "remove") {
      list.removeLocal(msg.id);
    } else if (detail && msg.type === "tui") {
      draw(msg);
    } else if (detail && msg.type === "frame") {
      composer.setConnected(true);
      view.describe(msg.row); status.textContent = "Run /reload in this Pi terminal to share its screen.";
    } else if (detail && msg.type === "result") {
      composer.finish(msg.error);
    } else if (detail && msg.type === "remove") {
      composer.setConnected(false);
      view.observe?.();
      status.textContent = "Local terminal disconnected.";
    }
  }
  function connect() {
    if (!active || socket) return;
    const ws = new WebSocket("ws://" + location.host + "/local-viewer");
    socket = ws;
    ws.onopen = () => ws.send(JSON.stringify({ token, focus }));
    ws.onmessage = event => receive(JSON.parse(event.data));
    ws.onclose = event => {
      if (socket !== ws) return;
    socket = undefined;
    composer?.setConnected(false);
    view?.observe?.();
      list?.clearLocal();
      status.textContent = "Disconnected";
      if (active && event.code !== 1008) retry = setTimeout(connect, 1000);
    };
  }
  window.addEventListener("pagehide", event => {
    active = false; clearTimeout(retry); socket?.close();
    if (!event.persisted) terminal?.close();
  });
  window.addEventListener("pageshow", () => { active = true; connect(); });
  connect();
}
