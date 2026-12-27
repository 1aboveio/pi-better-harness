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

function unavailable() {
  closed = true;
  release();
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
  status.textContent = "This link is missing, expired, or no longer available.";
}

function renderInteractive(jsx, columns, rows, render, available) {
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
  const data = columns.length ? JSON.stringify({ columns, rows }) : undefined;
  async function start() {
    reset.hidden = true;
    try {
      const { mountJsx } = await runtime;
      if (!available()) return;
      mount?.dispose();
      mount = mountJsx(interactive, {
        code: jsx.code, data,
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
  if (!response.ok) return unavailable();
  const { instance, expiresIn, controlled, binding, jsx, table: { title, columns, rows } } = await response.json();
  const deadline = requestStarted + expiresIn;
  const path = `${route}/${instance.instanceId}`;
  const headers = { Authorization: `Bearer ${instance.token}` };
  const lifetime = new AbortController();
  let version = instance.selectionVersion;
  let connectionVersion = 0;
  let sendingEpoch = 0;
  let committedFilter = "";
  let submitted;
  let preview = null;
  let committed = null;
  let queued;
  const currentTarget = () => ({
    resultId, instanceId: instance.instanceId, viewVersion: instance.viewVersion, selectionVersion: version, connectionVersion,
  });
  const actions = controlled || jsx ? undefined : resultActions(path, headers, lifetime.signal, instance.label, rows, currentTarget);
  let data;
  const updateActions = () => {
    const matches = preview === committed || (preview !== null && committed !== null &&
      preview.length === committed.length && preview.every((row, i) => row === committed[i]));
    const ready = !!connectionVersion && sendingEpoch !== connectionVersion && queued === undefined && matches;
    actions?.available(ready);
    data?.available(ready);
  };
  const deadlineTimer = setTimeout(unavailable, Math.max(0, deadline - performance.now()));
  let socket, retryTimer, connectTimer;
  release = () => {
    if (lifetime.signal.aborted) return;
    lifetime.abort();
    clearTimeout(deadlineTimer);
    clearTimeout(retryTimer);
    clearTimeout(connectTimer);
    socket?.close(4000);
    void fetch(path, { method: "DELETE", headers, credentials: "omit", keepalive: true }).catch(() => {});
  };
  if (closed || !Number.isFinite(expiresIn) || performance.now() >= deadline) return unavailable();
  if (binding) {
    const { resultData } = await import("/data.js");
    if (lifetime.signal.aborted) return;
    data = resultData(path, headers, lifetime.signal, binding, currentTarget);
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
    const current = () => connectionVersion === epoch && !lifetime.signal.aborted;
    const { text, rows } = queued;
    queued = undefined;
    sendingEpoch = epoch;
    submitted = { text, baseVersion: version };
    updateActions();
    try {
      const response = await fetch(`${path}/selection`, {
        method: "POST", headers: { ...headers, "Content-Type": "application/json" }, credentials: "omit", signal: lifetime.signal,
        body: JSON.stringify({ viewVersion: instance.viewVersion, selectionVersion: version, connectionVersion: epoch, rows }),
      });
      if (!current()) return;
      if (!response.ok) return unavailable();
      if (response.status !== 204) {
        const { selectionVersion } = await response.json();
        if (!current()) return;
        version = Math.max(version, selectionVersion);
      }
      committedFilter = text;
      submitted = undefined;
      committed = rows;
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
      if (event.resultId !== resultId || event.instanceId !== instance.instanceId || event.viewVersion !== instance.viewVersion) return unavailable();
      if (event.kind === "ready") {
        clearTimeout(connectTimer);
        connectionVersion = event.connectionVersion;
        version = event.selectionVersion;
        retries = 0;
        if (jsx) {
          filter.disabled = false;
          if (!interactiveStarted) {
            interactiveStarted = true;
            renderInteractive(jsx, columns, rows, render, () => {
              if (lifetime.signal.aborted) return false;
              if (performance.now() < deadline) return true;
              unavailable();
              return false;
            });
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
        data?.connected();
        preview = render();
        updateActions();
      } else if (event.connectionVersion !== connectionVersion) return unavailable();
      else if (event.kind === "action") return actions?.receive(event);
      else if (event.kind === "data") return data?.receive(event);
      else if (event.kind !== "selection") return unavailable();
      else if (event.selectionVersion <= Number(status.dataset.selectionVersion)) return;
      version = Math.max(version, event.selectionVersion);
      status.dataset.selectionVersion = String(event.selectionVersion);
    };
    ws.onclose = ({ code }) => {
      if (lifetime.signal.aborted || socket !== ws) return;
      clearTimeout(connectTimer);
      connectionVersion = 0;
      actions?.disconnected();
      data?.disconnected();
      queued = undefined;
      filter.disabled = apply.disabled = clear.disabled = true;
      if (code === 4001 || retries === 3) return unavailable();
      retryTimer = setTimeout(connect, 200 * 2 ** retries++);
    };
  };
  connect();
}

window.addEventListener("pagehide", unavailable);
window.addEventListener("pageshow", event => { if (event.persisted) location.reload(); });
window.addEventListener("hashchange", () => { unavailable(); location.reload(); });
openResult().catch(unavailable);
