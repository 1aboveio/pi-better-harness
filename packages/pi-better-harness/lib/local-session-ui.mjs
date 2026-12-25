function element(tag, text) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  return node;
}

const observedSessionId = row => row.sessionId || (/^[a-f0-9-]{36}$/i.test(row.name) ? row.name : undefined);

// Earlier terminals reported the session UUID as their name when the session was unnamed.
export const localInventorySessionId = row => row.sessionId || (/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(row.name) ? row.name : undefined);

export async function mountHistoricalConversation({content, api, sessionId, title, subtitle}) {
  title.textContent = "Original session";
  subtitle.textContent = "Read-only native conversation";
  const page = new URLSearchParams(location.search);
  const draft = page.get("draft") === "1";
  const back = element("a", draft ? "Back to dataset draft" : "Back to Discover cases");
  back.href = "/experiments/datasets?view=discover" + (draft ? "&draft=1" : "");
  back.className = "detail-back";
  content.append(back);
  const branchId = page.get("branchId"), entryId = page.get("entryId");
  const record = await api("experiments", {op:"discover-original", source:{ sessionId, branchId, entryId }});
  const meta = element("p", `${record.workspace} · Session ${sessionId} · Branch ${branchId} · Entry ${entryId}`);
  meta.className = "discovery-identity";
  const css = element("link"); css.rel = "stylesheet"; css.href = "/session-chat.css";
  document.head.append(css);
  const transcript = element("section"); transcript.className = "session-chat archived-conversation";
  content.append(meta, transcript);
  const { mountSessionChat } = await import("/session-chat.mjs");
  mountSessionChat(transcript).draw({ limited:record.truncated, selectedEntry:entryId, entries:record.entries.map(row =>
    row.role === "toolResult" ? { id:row.id, role:"tool", name:row.tool ?? "Tool result", status:row.error ? "error" : "completed",
      output:row.text, outputClipped:row.truncated } : row) });
}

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
  const heading = element("div"); heading.className = "detail-terminal-label";
  heading.append(icon,caption);
  bar.append(heading,expand);
  const screen = element(interactive ? "div" : "pre");
  screen.className = "detail-screen"; screen.tabIndex = 0;
  const foot = element("div"), status = element("span");
  status.setAttribute("role","status"); foot.className = "detail-footer"; foot.append(status);
  panel.append(bar,screen,foot);
  const meta = element("dl"); info.append(element("h2","Session details"),meta); grid.append(panel,info);
  const replay = element("a", "Replay from here");
  replay.hidden = true;
  info.append(replay);
  document.getElementById("content").append(grid);
  const observe = observeSession?.(info);
  function describe(row) {
    const id = observedSessionId(row);
    replay.hidden = !id;
    if (id) {
      const selection = new URLSearchParams({target:"instruction", sessionId:id});
      const page = new URLSearchParams(location.search);
      for (const key of ["branchId", "entryId"]) {
        const value = page.get(key) || row[key];
        if (value) selection.set(key, value);
      }
      replay.href = "/experiments/replay?" + selection;
    }
    const folder = row.cwd?.split("/").filter(Boolean).at(-1);
    const title = row.name && row.name !== id ? row.name : folder ? "Session in " + folder : "Session";
    document.getElementById("title").textContent = title;
    document.getElementById("subtitle").textContent = interactive ? "Interactive session" : "Read-only terminal";
    const fields = [["Working directory",row.cwd],["Branch",row.branch],["Session ID",id],["Updated",row.updatedAt && new Date(row.updatedAt).toLocaleTimeString()]];
    for (const q of row.questions || []) fields.push(["Needs input",q.question || q.title || JSON.stringify(q)]);
    meta.replaceChildren(...fields.filter(([,v])=>v).flatMap(([label,v])=>[element("dt",label),element("dd",v)]));
    observe?.(id, row.supervisorEvent);
  }
  return { screen, panel, foot, status, describe, meta, observe, back, grid, info, expand, resize };
}

function conversationView(view, subscribe, send) {
  const switcher = element("div"), terminal = element("button", "Terminal"), conversation = element("button", "Conversation");
  switcher.className = "detail-view-switch";
  switcher.setAttribute("role", "group"); switcher.setAttribute("aria-label", "Session view");
  switcher.append(terminal, conversation);
  switcher.hidden = true;
  const page = document.querySelector("main.console"), head = page.querySelector(".page-head");
  const header = element("div"); header.className = "session-page-header";
  view.back.before(header); header.append(view.back, head);
  view.back.title = view.back.textContent;
  const arrow = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  arrow.setAttribute("class", "icon"); arrow.setAttribute("aria-hidden", "true");
  const arrowUse = document.createElementNS(arrow.namespaceURI, "use");
  arrowUse.setAttribute("href", "/console-icons.svg#arrow-right"); arrow.append(arrowUse);
  view.back.replaceChildren(arrow, element("span", view.back.textContent));

  const details = element("button", "Details"); details.className = "chat-details-toggle";
  view.info.id = "session-details";
  details.setAttribute("aria-controls", view.info.id);
  details.setAttribute("aria-expanded", "false");
  details.onclick = () => details.setAttribute("aria-expanded", String(view.grid.classList.toggle("chat-details-open")));
  const toolbar = element("div"); toolbar.className = "session-view-toolbar";
  toolbar.append(switcher, details);
  document.getElementById("actions").append(toolbar);

  const chat = element("section"), transcript = element("div");
  chat.className = "session-chat";
  chat.setAttribute("aria-label", "Conversation");
  transcript.className = "session-chat-body";
  chat.append(transcript);
  view.panel.before(chat);
  const form = view.foot.previousElementSibling;

  let selected, instance, loading, frame, closed;
  let available, present, opening, pending, notice, error;
  const drawSelection = immediately => instance?.drawSelection(selected === "conversation"
    ? { available, present, opening, pending: !!pending, notice, error, open, answer, failed }
    : undefined, immediately);
  const unconfirmed = "Selection unconfirmed. Check the conversation before trying again.";
  function clearSelection(immediately = false) {
    notice = pending || notice === unconfirmed ? unconfirmed : undefined;
    available = present = opening = pending = error = undefined;
    drawSelection(immediately);
  }
  function open() {
    if (opening || available?.status !== "available") return;
    if (!send({ type: "ui.open", view: available.view })) return;
    opening = available.view;
    notice = error = undefined;
    drawSelection();
  }
  function answer(action, row, fields) {
    if (!present || pending) return;
    const { view, epoch } = present;
    const message = { type: "ui.answer", view, epoch, action };
    if (action === "continue") Object.assign(message, { ids: [row.key], fields });
    const sent = send(message);
    if (sent === "too-large") {
      error = "Selection is too large. Choose fewer fields and try again.";
      drawSelection();
      return;
    }
    if (!sent) { clearSelection(); return; }
    pending = { action, summary: row && [row.cells[0], row.key, ...fields].join(" · ") };
    error = undefined;
    drawSelection();
  }
  function failed() {
    if (!present) return;
    send({ type: "ui.release", view: present.view, epoch: present.epoch });
    clearSelection();
    error = "Could not display the selection. Continue in the terminal.";
    drawSelection();
  }
  function receiveSelection(msg) {
    if (selected !== "conversation") return;
    if (msg.type === "ui.available") {
      available = msg.available?.version === "pi-ui/1" ? msg.available : undefined;
      if (opening && opening !== available?.view) opening = undefined;
      if (present && (available?.view !== present.view || available.status !== "claimed")) {
        notice = pending ? unconfirmed : "Pi closed or reclaimed this selection.";
        present = pending = error = undefined;
      }
    } else if (msg.type === "ui.present") {
      if (msg.present?.version !== "pi-ui/1" || msg.present.view !== opening) {
        if (msg.present) send({ type: "ui.release", view: msg.present.view, epoch: msg.present.epoch });
        return;
      }
      present = msg.present;
      opening = undefined;
    } else if (msg.type === "ui.error") {
      if (msg.epoch ? present?.epoch !== msg.epoch || present.view !== msg.view : opening !== msg.view) return;
      opening = pending = undefined;
      error = msg.error;
    } else if (msg.type === "ui.closed") {
      if (present?.view !== msg.view || present.epoch !== msg.epoch || pending?.action !== msg.action) return;
      notice = msg.action === "cancel" ? "Selection cancelled." : `Selected ${pending.summary}`;
      present = pending = available = error = undefined;
      form.querySelector("textarea").focus();
    }
    drawSelection();
  }
  function loadChat() {
    if (loading) return;
    const css = element("link"); css.rel = "stylesheet"; css.href = "/session-chat.css";
    document.head.append(css);
    transcript.textContent = "Loading conversation…";
    loading = import("/session-chat.mjs").then(({ mountSessionChat }) => {
      if (closed) return;
      transcript.replaceChildren();
      instance = mountSessionChat(transcript);
      instance.draw(frame);
      drawSelection();
    }).catch(() => { transcript.textContent = "Could not load the conversation. Reload the page to try again."; });
  }
  function select(mode) {
    if (selected === mode) return;
    selected = mode;
    const chatting = mode === "conversation";
    if (!chatting) clearSelection(true);
    page.classList.toggle("conversation-page", chatting);
    terminal.setAttribute("aria-pressed", String(!chatting));
    conversation.setAttribute("aria-pressed", String(chatting));
    if (chatting) {
      view.resize(false);
      loadChat();
    }
    view.panel.hidden = chatting; chat.hidden = !chatting;
    const host = chatting ? chat : view.panel;
    if (form.parentElement !== host) host.append(form, view.foot);
    subscribe(mode);
  }
  terminal.onclick = () => select("terminal"); conversation.onclick = () => select("conversation");
  select("terminal");

  return {
    draw(value) { frame = value; instance?.draw(frame); },
    receiveSelection,
    clearSelection,
    close() { closed = true; instance?.close(); },
    setAvailable(value) { switcher.hidden = !value; if (!value) select("terminal"); },
    get selected() { return selected; }
  };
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
  function sendSelection(frame) {
    if (socket?.readyState !== WebSocket.OPEN) return false;
    const serialized = JSON.stringify(frame);
    // pi-ui/1 caps the complete UTF-8 answer frame at 16 KiB.
    if (frame.type === "ui.answer" && new TextEncoder().encode(serialized).byteLength > 16 * 1024) return "too-large";
    socket.send(serialized);
    return true;
  }
  const chat = view && conversationView(view, mode => {
    if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: "view", view: mode }));
  }, sendSelection);
  const status = view?.status || element("p");
  if (detail) {
    const css = document.createElement("link");
    css.rel = "stylesheet"; css.href = "/xterm.css"; document.head.append(css);
    status.textContent = "Connecting…";
  }
  function updateDetail(row) {
    composer.setConnected(true);
    if (!lastRow || lastRow.updatedAt !== row.updatedAt || lastRow.name !== row.name || lastRow.sessionId !== row.sessionId) view.describe(row);
    else view.observe?.(observedSessionId(row), row.supervisorEvent);
    lastRow = row;
    chat.setAvailable(row.conversation === true);
    status.textContent = row.running ? "Running" : "Connected";
  }
  function draw(msg) {
    updateDetail(msg.row);
    lastFrame = msg.screen;
    if (terminal) return terminal.draw(lastFrame);
    loading ??= import("/terminal-view.mjs").then(({terminalView}) => {
      terminal = terminalView(view.screen,data => {
        if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify({type:"input",data}));
      });
      terminal.draw(lastFrame);
      if (chat.selected === "terminal" && document.activeElement === document.body) terminal.focus();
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
    } else if (detail && msg.type === "tui" && chat.selected === "terminal") {
      draw(msg);
    } else if (detail && msg.type === "conversation" && chat.selected === "conversation") {
      updateDetail(msg.row); chat.draw(msg);
    } else if (detail && msg.type === "frame" && chat.selected === "terminal") {
      updateDetail(msg.row); status.textContent = "Run /reload in this Pi terminal to share its screen.";
    } else if (detail && msg.type === "result") {
      composer.finish(msg.error);
    } else if (detail && ["ui.available", "ui.present", "ui.closed", "ui.error"].includes(msg.type)) {
      chat.receiveSelection(msg);
    } else if (detail && msg.type === "remove") {
      composer.setConnected(false);
      chat.clearSelection();
      view.observe?.();
      status.textContent = "Local terminal disconnected.";
    }
  }
  function connect() {
    if (!active || socket) return;
    const ws = new WebSocket("ws://" + location.host + "/local-viewer");
    socket = ws;
    ws.onopen = () => ws.send(JSON.stringify({ token, focus, view: chat?.selected, ui: chat ? "pi-ui/1" : undefined }));
    ws.onmessage = event => { if (active && socket === ws) receive(JSON.parse(event.data)); };
    ws.onclose = event => {
      if (socket !== ws) return;
      socket = undefined;
      composer?.setConnected(false);
      if (active) chat?.clearSelection();
      view?.observe?.();
      list?.clearLocal();
      status.textContent = "Disconnected";
      if (active && event.code !== 1008) retry = setTimeout(connect, 1000);
    };
  }
  window.addEventListener("pagehide", event => {
    active = false; clearTimeout(retry); socket?.close();
    chat?.clearSelection(true);
    if (!event.persisted) { terminal?.close(); chat?.close(); }
  });
  window.addEventListener("pageshow", () => { active = true; connect(); });
  connect();
}
