import { resultActions } from "/actions.js";

const heading = document.querySelector("h1");
const label = document.querySelector("#instance-label");
const controls = document.querySelector("#controls");
const filter = document.querySelector("#filter");
const apply = document.querySelector("#apply");
const clear = document.querySelector("#clear");
const status = document.querySelector("#status");
const results = document.querySelector("#results");
const head = results.querySelector("thead");
const body = results.querySelector("tbody");
const interactive = document.querySelector("#interactive");
const interactiveStatus = document.querySelector("#interactive-status");
const reset = document.querySelector("#reset");

let release = () => {};
let mount;
let closed = false;

function unavailable(message = "This link is missing, expired, or no longer available.") {
  closed = true;
  release();
  release = () => {};
  mount?.dispose();
  mount = undefined;
  reset.onclick = null;
  interactive.hidden = interactiveStatus.hidden = reset.hidden = true;
  heading.textContent = document.title = "Local Pi result";
  label.hidden = controls.hidden = results.hidden = true;
  label.textContent = filter.value = "";
  filter.oninput = null;
  controls.onsubmit = null;
  clear.onclick = null;
  delete status.dataset.selectionVersion;
  head.replaceChildren();
  body.replaceChildren();
  status.hidden = false;
  status.textContent = message;
}

function renderInteractive(jsx, columns, render, available, onReady, props) {
  const showFallback = () => {
    controls.hidden = status.hidden = !columns.length;
    if (columns.length) render();
  };
  apply.hidden = clear.hidden = true;
  filter.oninput = () => { if (available()) render(); };
  interactiveStatus.hidden = false;
  showFallback();
  if (jsx.failure) {
    interactiveStatus.textContent = "The interactive view could not be prepared. Use the terminal answer or any public table below.";
    return;
  }

  interactiveStatus.textContent = "Starting interactive view…";
  const runtime = import("/runtime/host.js");
  async function start() {
    reset.hidden = true;
    try {
      const { mountJsx } = await runtime;
      if (!available()) return;
      mount?.dispose();
      mount = mountJsx(interactive, {
        code: jsx.code, data: props(),
        onStatus(result) {
          if (result.state === "disposed") return;
          const ready = result.state === "ready";
          const failed = result.state === "failed";
          interactive.hidden = !ready;
          interactiveStatus.hidden = ready;
          interactiveStatus.textContent = failed
            ? `The interactive view stopped (${result.reason}) and its state was reset. Try again or use the terminal answer or public table.`
            : "Starting interactive view…";
          if (ready) controls.hidden = results.hidden = status.hidden = true;
          else showFallback();
          reset.hidden = !failed && !(ready && jsx.reset);
          onReady(ready);
        },
      });
    } catch {
      if (!available()) return;
      interactiveStatus.textContent = "The interactive engine is unavailable. Use the terminal answer or any public table below.";
      showFallback();
    }
  }
  reset.onclick = start;
  void start();
}

async function openResult() {
  const link = /^#([a-f0-9-]{36})\.([A-Za-z0-9_-]{43})$/.exec(location.hash);
  if (!link) return unavailable();
  const [, resultId, token] = link;
  const route = `/result/${resultId}/instances`;
  const requestStarted = performance.now();
  const response = await fetch(route, {
    method: "POST", headers: { Authorization: `Bearer ${token}` }, credentials: "omit", cache: "no-store",
  });
  if (response.status === 429) {
    const { limit } = await response.json();
    if (limit === "tabs") return unavailable("The local result tab limit has been reached. Close a result tab and reload this page.");
    if (limit === "workers") return unavailable("The local interactive result tab limit has been reached. Close an interactive result tab and reload this page.");
    if (limit === "memory") return unavailable("The local result session memory budget has been reached. Close a result tab and reload this page.");
  }
  if (!response.ok) return unavailable();
  const { instance, expiresIn, controlled, binding, jsx, table: { title, columns, rows } } = await response.json();
  const deadline = requestStarted + expiresIn;
  const path = `${route}/${instance.instanceId}`;
  const headers = { Authorization: `Bearer ${instance.token}` };
  const lifetime = new AbortController();
  let version = instance.selectionVersion;
  let viewVersion = instance.viewVersion;
  let connectionVersion = 0;
  let sendingEpoch = 0;
  let committedFilter = "";
  let submitted;
  let preview = null;
  let committed = null;
  let queued;
  let data;
  let candidate;
  let selected = null;
  let presented = { title, columns, rows };
  let registered = jsx?.actions ?? [];
  let generated = false;
  let question;
  let publicSnapshot;
  const props = (table, selection, includeSelection = true, snapshot = publicSnapshot) =>
    table.columns.length || includeSelection || snapshot ? JSON.stringify({ columns: table.columns, rows: table.rows,
      ...(includeSelection ? { selectedRows: selection } : {}), ...(snapshot ? { snapshot } : {}) }) : undefined;
  let nextRequest = 0;
  const address = () => ({
    resultId, instanceId: instance.instanceId, viewVersion, selectionVersion: version, connectionVersion,
    component: "table", requestId: ++nextRequest,
  });
  const actions = controlled ? undefined : resultActions(path, headers, lifetime.signal, instance.label, rows, address);
  const updateActions = () => {
    const matches = preview === committed || (preview !== null && committed !== null &&
      preview.length === committed.length && preview.every((row, i) => row === committed[i]));
    const connected = !!connectionVersion && sendingEpoch !== connectionVersion && queued === undefined;
    const ready = connected && (generated || matches);
    reset.disabled = !!candidate?.acknowledging;
    actions?.available((generated ? connected : ready && !jsx) && !candidate?.acknowledging);
    data?.available(ready && (!jsx || generated) && !candidate?.acknowledging);
  };
  const showSelection = changed => actions.selection(selected ?? presented.rows.map((_, i) => i), changed);
  function setSelectionVersion(next) {
    version = next;
    status.dataset.selectionVersion = String(version);
  }
  function advanceSelection(next) {
    if (next <= version) return;
    setSelectionVersion(next);
    data?.selectionChanged(version);
  }
  function select(rows) {
    if (!actions?.canSelect()) return false;
    queued = { text: "", rows };
    void send();
    return true;
  }
  interactive.addEventListener("click", event => {
    if (!event.isTrusted || !generated || !registered.includes("select")) return;
    const button = event.target.closest("button[data-pi-row]");
    if (!button || button.disabled) return;
    const row = Number(button.dataset.piRow);
    if (!Number.isSafeInteger(row) || row < 0 || row >= presented.rows.length || !select([row])) {
      // A row click that Pi cannot accept must not change the generated selection either.
      event.preventDefault();
      event.stopImmediatePropagation();
    }
  }, { capture: true, signal: lifetime.signal });
  function discardCandidate() {
    const staged = candidate;
    candidate = undefined;
    staged?.mount?.dispose();
    interactive.inert = false;
    updateActions();
  }
  function commitCandidate(frame) {
    const staged = candidate;
    if (!staged?.acknowledging || staged.frame.updateId !== frame.updateId || frame.viewVersion !== viewVersion + 1) return false;
    candidate = undefined;
    mount?.dispose();
    controls.hidden = results.hidden = status.hidden = true;
    filter.oninput = controls.onsubmit = clear.onclick = null;
    head.replaceChildren();
    body.replaceChildren();
    interactive.replaceChildren(staged.surface);
    mount = staged.mount;
    staged.committed = true;
    interactive.hidden = interactive.inert = false;
    viewVersion = frame.viewVersion;
    setSelectionVersion(frame.selectionVersion);
    queued = undefined;
    sendingEpoch = 0;
    presented = staged.frame.table;
    registered = staged.frame.jsx.actions ?? [];
    selected = staged.frame.rows;
    question = undefined;
    heading.textContent = document.title = presented.title;
    generated = true;
    reset.hidden = !staged.frame.jsx.reset;
    reset.onclick = () => {
      mount?.dispose();
      mount = staged.start(selected);
    };
    actions.view(presented.rows, registered, () => select(null));
    actions.connected();
    showSelection(false);
    data?.selectionChanged();
    interactiveStatus.hidden = false;
    interactiveStatus.textContent = staged.frame.cleared ? "The new view cleared an incompatible selection." : "View updated.";
    updateActions();
    return true;
  }
  async function prepareCandidate(frame) {
    if (candidate || frame.selectionVersion !== version || frame.connectionVersion !== connectionVersion) return;
    const surface = document.createElement("div");
    const staged = candidate = { frame, surface, mount: undefined, acknowledging: false, committed: false };
    const current = () => candidate === staged && !lifetime.signal.aborted && frame.connectionVersion === connectionVersion;
    const acknowledge = async ready => {
      if (!current()) return;
      staged.acknowledging = ready;
      interactive.inert = ready;
      updateActions();
      try {
        const receipt = await fetch(`${path}/replacement`, { method: "POST", credentials: "omit", signal: lifetime.signal,
          headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify({ updateId: frame.updateId, ready }) });
        if (!receipt.ok && current()) {
          discardCandidate();
          actions.message("The result view could not be updated.");
        }
      } catch {
        // A lost receipt can follow a commit. Ready/abort frames reconcile the same candidate.
      }
    };
    try {
      const { mountJsx } = await import("/runtime/host.js");
      if (!current()) return;
      const start = (selection, onStatus) => mountJsx(surface, {
        code: frame.jsx.code, data: props(frame.table, selection), onStatus,
      });
      const installed = result => {
        if (result.state === "disposed") return;
        generated = result.state === "ready";
        interactive.inert = !generated;
        interactiveStatus.hidden = generated;
        const failed = result.state === "failed";
        interactiveStatus.textContent = failed ? "The updated view stopped and its state was reset. Try again or use the terminal answer." : "Starting interactive view…";
        reset.hidden = !failed && !(generated && frame.jsx.reset);
        if (generated) actions.connected();
        else actions.hidden();
        updateActions();
      };
      staged.start = selection => start(selection, installed);
      staged.mount = start(frame.rows, result => {
        if (staged.committed) return installed(result);
        if (result.state === "ready") void acknowledge(true);
        if (result.state === "failed") void acknowledge(false);
      });
    } catch { void acknowledge(false); }
  }
  const deadlineTimer = setTimeout(() => unavailable(), Math.max(0, deadline - performance.now()));
  let socket, retryTimer, connectTimer;
  release = () => {
    if (lifetime.signal.aborted) return;
    lifetime.abort();
    discardCandidate();
    clearTimeout(deadlineTimer);
    clearTimeout(retryTimer);
    clearTimeout(connectTimer);
    if (socket) {
      socket.onmessage = socket.onclose = null;
      socket.close(4000);
      socket = undefined;
    }
    void fetch(path, { method: "DELETE", headers, credentials: "omit", keepalive: true }).catch(() => {});
  };
  if (closed || !Number.isFinite(expiresIn) || performance.now() >= deadline) return unavailable();
  if (binding) {
    const { resultData } = await import("/data.js");
    if (lifetime.signal.aborted) return;
    data = resultData(path, headers, lifetime.signal, binding, address, snapshot => {
      if (binding.publicView !== "linked-issues" || (snapshot && snapshot.type !== "linked-issues")) return;
      if (!snapshot) publicSnapshot = undefined;
      if (!mount?.setData(props(presented, selected, true, snapshot ?? null) ?? "null")) return false;
      publicSnapshot = snapshot;
    });
  }

  heading.textContent = document.title = title;
  label.textContent = instance.label;
  label.hidden = false;
  const columnsRow = head.insertRow();
  let sortColumn = -1;
  let descending = false;
  const collator = new Intl.Collator(undefined, { numeric: true });
  for (const [index, column] of columns.entries()) {
    const cell = document.createElement("th");
    const sort = document.createElement("button");
    sort.type = "button";
    sort.textContent = column;
    sort.setAttribute("aria-label", `Sort by ${column}`);
    sort.onclick = () => {
      columnsRow.cells[sortColumn]?.removeAttribute("aria-sort");
      descending = index === sortColumn && !descending;
      sortColumn = index;
      cell.setAttribute("aria-sort", descending ? "descending" : "ascending");
      const ordered = indexed.slice().sort((a, b) => (descending ? -1 : 1) * collator.compare(a.cells[index], b.cells[index]));
      body.append(...ordered.map(entry => entry.row));
    };
    cell.scope = "col";
    cell.append(sort);
    columnsRow.append(cell);
  }

  // Index the displayed rows once. Only their positions leave this document on input.
  const indexed = rows.map(cells => {
    const row = body.insertRow();
    for (const cell of cells) row.insertCell().textContent = cell;
    return { row, cells, text: cells.join(" ").toLocaleLowerCase() };
  });
  let lastVisible;
  const render = () => {
    const query = filter.value.trim().toLocaleLowerCase();
    const visible = [];
    indexed.forEach(({ row, text }, index) => {
      row.hidden = !text.includes(query);
      if (!row.hidden) visible.push(index);
    });
    results.hidden = visible.length === 0;
    status.textContent = controlled && !rows.length ? "" : `${visible.length} of ${indexed.length} rows`;
    const changed = !lastVisible || lastVisible.length !== visible.length || visible.some((row, i) => row !== lastVisible[i]);
    lastVisible = visible;
    actions?.selection(visible, changed);
    if (changed) data?.selectionChanged();
    return visible.length === indexed.length ? null : visible;
  };

  async function send() {
    const epoch = connectionVersion;
    if (!epoch || sendingEpoch === epoch || queued === undefined || lifetime.signal.aborted) return;
    const sendingView = viewVersion;
    const current = () => connectionVersion === epoch && viewVersion === sendingView && !lifetime.signal.aborted;
    const { text, rows } = queued;
    queued = undefined;
    sendingEpoch = epoch;
    submitted = { text, baseVersion: version };
    updateActions();
    try {
      const response = await fetch(`${path}/selection`, {
        method: "POST", headers: { ...headers, "Content-Type": "application/json" }, credentials: "omit", signal: lifetime.signal,
        body: JSON.stringify({ viewVersion: sendingView, selectionVersion: version, connectionVersion: epoch, rows }),
      });
      if (!current()) return;
      if (!response.ok) return unavailable();
      if (response.status !== 204) {
        const { selectionVersion } = await response.json();
        if (!current()) return;
        advanceSelection(selectionVersion);
      }
      committedFilter = text;
      submitted = undefined;
      committed = rows;
      if (current() && generated) {
        selected = rows;
        showSelection(response.status !== 204);
      }
    } catch {
      if (current()) unavailable();
    } finally {
      if (current()) {
        sendingEpoch = 0;
        updateActions();
        void send();
      }
    }
  }

  filter.oninput = () => {
    if (performance.now() >= deadline) return unavailable();
    preview = render();
    updateActions();
  };
  const commit = () => {
    if (performance.now() >= deadline) return unavailable();
    if (!connectionVersion) return;
    queued = { text: filter.value, rows: preview };
    void send();
  };
  controls.onsubmit = event => { event.preventDefault(); if (!jsx) commit(); };
  clear.onclick = () => {
    filter.value = "";
    preview = render();
    commit();
  };

  let retries = 0;
  let interactiveStarted = false;
  const connect = () => {
    if (lifetime.signal.aborted || performance.now() >= deadline) return unavailable();
    const ws = socket = new WebSocket(`ws://${location.host}${path}/events`, ["pi-result-v1", `tab.${instance.token}`]);
    connectTimer = setTimeout(() => ws.close(), 2000);
    ws.onmessage = ({ data: payload }) => {
      if (lifetime.signal.aborted || socket !== ws) return;
      if (performance.now() >= deadline) return unavailable();
      const event = JSON.parse(payload);
      if (event.resultId !== resultId || event.instanceId !== instance.instanceId) return unavailable();
      if (event.kind === "ready") {
        clearTimeout(connectTimer);
        nextRequest = 0;
        connectionVersion = event.connectionVersion;
        if (event.viewVersion !== viewVersion && !commitCandidate(event)) return unavailable();
        if (candidate) discardCandidate();
        setSelectionVersion(event.selectionVersion);
        if (Object.hasOwn(event, "rows")) selected = event.rows;
        retries = 0;
        question = event.question;
        data?.connected();
        if (generated) {
          actions.connected(question);
          showSelection(false);
          updateActions();
          return;
        }
        if (jsx) {
          filter.disabled = false;
          if (!interactiveStarted) {
            interactiveStarted = true;
            renderInteractive(jsx, columns, render, () => {
              if (lifetime.signal.aborted) return false;
              if (performance.now() < deadline) return true;
              unavailable();
              return false;
            }, ready => {
              generated = ready;
              if (!ready) {
                actions?.hidden();
                updateActions();
                return;
              }
              actions.view(presented.rows, registered, () => select(null));
              actions.connected(question);
              showSelection(false);
              updateActions();
            }, () => props(presented, selected, publicSnapshot !== undefined));
          }
          return;
        }
        // Only the last in-flight edit could have committed without a receipt.
        if (submitted && version > submitted.baseVersion) committedFilter = submitted.text;
        submitted = queued = undefined;
        filter.value = committedFilter;
        filter.disabled = apply.disabled = clear.disabled = false;
        controls.hidden = controlled && !rows.length;
        committed = event.rows;
        actions?.connected(event.question);
        preview = render();
        updateActions();
      } else if (event.connectionVersion !== connectionVersion) return unavailable();
      else if (event.kind === "commit-ui") {
        if (!commitCandidate(event)) return unavailable();
      } else if (event.viewVersion !== viewVersion) return unavailable();
      else if (event.kind === "prepare-ui") return void prepareCandidate(event);
      else if (event.kind === "abort-ui") {
        if (candidate?.frame.updateId !== event.updateId) return;
        discardCandidate();
        return actions.message("The result view could not be updated.");
      }
      else if (event.kind === "action") return actions?.receive(event);
      else if (event.kind === "data") return data?.receive(event);
      else if (event.kind === "selection") advanceSelection(event.selectionVersion);
      else return unavailable();
    };
    ws.onclose = ({ code }) => {
      if (lifetime.signal.aborted || socket !== ws) return;
      clearTimeout(connectTimer);
      connectionVersion = 0;
      actions?.disconnected();
      data?.disconnected();
      queued = undefined;
      filter.disabled = apply.disabled = clear.disabled = true;
      if (!candidate?.acknowledging) discardCandidate();
      if (code === 4001 || retries === 3) return unavailable();
      retryTimer = setTimeout(connect, 200 * 2 ** retries++);
    };
  };
  connect();
}

window.addEventListener("pagehide", () => unavailable());
window.addEventListener("pageshow", event => { if (event.persisted) location.reload(); });
window.addEventListener("hashchange", () => { unavailable(); location.reload(); });
openResult().catch(() => unavailable());
