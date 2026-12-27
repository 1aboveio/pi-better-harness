const heading = document.querySelector("h1");
const label = document.querySelector("#instance-label");
const controls = document.querySelector("#controls");
const filter = document.querySelector("#filter");
const apply = document.querySelector("#apply");
const clear = document.querySelector("#clear");
const status = document.querySelector("#status");
const results = document.querySelector("#results");
const head = document.querySelector("thead");
const body = document.querySelector("tbody");

let release = () => {};

function unavailable() {
  release();
  heading.textContent = document.title = "Local Pi result";
  label.hidden = controls.hidden = results.hidden = true;
  label.textContent = filter.value = "";
  filter.oninput = null;
  controls.onsubmit = null;
  clear.onclick = null;
  delete status.dataset.selectionVersion;
  head.replaceChildren();
  body.replaceChildren();
  status.textContent = "This link is missing, expired, or no longer available.";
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
  const { instance, expiresIn, table: { title, columns, rows } } = await response.json();
  const deadline = requestStarted + expiresIn;
  const path = `${route}/${instance.instanceId}`;
  const headers = { Authorization: `Bearer ${instance.token}` };
  const lifetime = new AbortController();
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
  if (!Number.isFinite(expiresIn) || performance.now() >= deadline) return unavailable();

  heading.textContent = document.title = title;
  label.textContent = instance.label;
  label.hidden = false;
  const columnsRow = head.insertRow();
  for (const column of columns) {
    const cell = document.createElement("th");
    cell.scope = "col";
    cell.textContent = column;
    columnsRow.append(cell);
  }

  // Index the displayed rows once. Only their positions leave this document on input.
  const indexed = rows.map(cells => {
    const row = body.insertRow();
    for (const cell of cells) row.insertCell().textContent = cell;
    return { row, text: cells.join(" ").toLocaleLowerCase() };
  });
  const render = () => {
    const query = filter.value.trim().toLocaleLowerCase();
    const visible = [];
    indexed.forEach(({ row, text }, index) => {
      row.hidden = !text.includes(query);
      if (!row.hidden) visible.push(index);
    });
    results.hidden = visible.length === 0;
    status.textContent = `${visible.length} of ${indexed.length} rows`;
    return visible.length === indexed.length ? null : visible;
  };

  let version = instance.selectionVersion;
  let connectionVersion = 0;
  let sending = false;
  let preview = null;
  let queued;
  async function send() {
    if (sending || queued === undefined || !connectionVersion || lifetime.signal.aborted) return;
    const rows = queued;
    queued = undefined;
    sending = true;
    const connection = connectionVersion;
    try {
      const response = await fetch(`${path}/selection`, {
        method: "POST", headers: { ...headers, "Content-Type": "application/json" }, credentials: "omit", signal: lifetime.signal,
        body: JSON.stringify({ viewVersion: instance.viewVersion, selectionVersion: version, connectionVersion, rows }),
      });
      if (connectionVersion !== connection) return;
      if (response.status === 409) return;
      if (!response.ok) return unavailable();
      if (response.status !== 204) version = Math.max(version, (await response.json()).selectionVersion);
    } catch {
      if (connectionVersion === connection && !lifetime.signal.aborted) unavailable();
    } finally {
      sending = false;
      void send();
    }
  }

  filter.oninput = () => {
    if (performance.now() >= deadline) return unavailable();
    preview = render();
  };
  const commit = () => {
    if (performance.now() >= deadline) return unavailable();
    if (!connectionVersion) return;
    queued = preview;
    void send();
  };
  controls.onsubmit = event => { event.preventDefault(); commit(); };
  clear.onclick = () => {
    filter.value = "";
    preview = render();
    commit();
  };

  let retries = 0;
  const connect = () => {
    if (lifetime.signal.aborted || performance.now() >= deadline) return unavailable();
    const ws = socket = new WebSocket(`ws://${location.host}${path}/events`, ["pi-result-v1", `tab.${instance.token}`]);
    connectTimer = setTimeout(() => ws.close(), 2000);
    ws.onmessage = ({ data }) => {
      if (lifetime.signal.aborted || socket !== ws) return;
      if (performance.now() >= deadline) return unavailable();
      const event = JSON.parse(data);
      if (event.resultId !== resultId || event.instanceId !== instance.instanceId || event.viewVersion !== instance.viewVersion) return unavailable();
      if (event.kind === "ready") {
        clearTimeout(connectTimer);
        connectionVersion = event.connectionVersion;
        version = event.selectionVersion;
        retries = 0;
        filter.disabled = apply.disabled = clear.disabled = false;
        controls.hidden = false;
        preview = render();
      } else if (event.kind !== "selection" || event.connectionVersion !== connectionVersion) return unavailable();
      else if (event.selectionVersion <= Number(status.dataset.selectionVersion)) return;
      version = Math.max(version, event.selectionVersion);
      status.dataset.selectionVersion = String(event.selectionVersion);
    };
    ws.onclose = ({ code }) => {
      if (lifetime.signal.aborted || socket !== ws) return;
      clearTimeout(connectTimer);
      connectionVersion = 0;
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
