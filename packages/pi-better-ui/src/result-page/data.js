const section = document.querySelector("#bound-data");
const title = section.querySelector("h2");
const scope = section.querySelector("#data-scope");
const read = section.querySelector("#read-data");
const status = section.querySelector("#data-status");
const content = section.querySelector("#data-content");
const scroll = section.querySelector("#data-scroll");
const filter = section.querySelector("#data-filter");
const version = section.querySelector("#data-version");
const head = section.querySelector("thead");
const body = section.querySelector("tbody");

const sampleLabels = {
  species: "Species", petal_length_cm_rounded: "Rounded petal length", sample_id: "Redacted sample ID",
};
const failures = {
  unavailable: "The source did not return data.", incomplete: "The source returned an incomplete snapshot.",
  changed: "The source version changed during refresh.", declined: "The read was declined in Pi.",
};

export function resultData(path, headers, signal, binding, address, onSnapshot) {
  const sample = binding.action === "sample";
  let ready = false;
  let pending;
  let snapshot;
  let selected;
  let indexed = [];
  const expanded = new Set();

  title.textContent = sample ? "Authorized sample" : "Issue relationships";
  scope.textContent = binding.scope;
  read.textContent = sample ? "View sample" : "Refresh data";

  function complete(message) {
    pending = undefined;
    read.disabled = !ready;
    status.textContent = message;
    if (snapshot && message) version.textContent = `Previous snapshot: ${snapshot.version} · ${snapshot.readAt}`;
  }

  function clear() {
    snapshot = selected = undefined;
    expanded.clear();
    indexed = [];
    head.replaceChildren();
    body.replaceChildren();
    version.textContent = "";
    content.hidden = true;
  }

  function applyFilter() {
    const query = filter.value.trim().toLocaleLowerCase();
    for (const { row, text } of indexed) row.hidden = !text.includes(query);
  }

  function render(data) {
    const rows = document.createDocumentFragment();
    const header = document.createElement("tr");
    const columns = sample ? data.fields.map(field => `${sampleLabels[field]}${data.units[field] ? ` (${data.units[field]})` : ""}`) :
      ["Issue", "Status", `Estimate (${data.units.estimateHours})`, "Relationships"];
    for (const name of columns) {
      const cell = document.createElement("th");
      cell.scope = "col";
      cell.textContent = name;
      header.append(cell);
    }
    const appendRow = cells => {
      const row = document.createElement("tr");
      for (const cell of cells) row.insertCell().textContent = cell ?? "—";
      rows.append(row);
      return row;
    };
    if (sample) {
      for (const row of data.rows) appendRow(data.fields.map(field => row[field]));
    } else {
      const issues = new Map(data.issues.map(issue => [issue.id, issue]));
      const statuses = new Map(data.statuses.map(status => [status.id, status.label]));
      const links = new Map(data.issues.map(issue => [issue.id, []]));
      for (const { blocker, blocked } of data.blocks) {
        links.get(blocker).push(`Blocks ${blocked}`);
        links.get(blocked).push(`Blocked by ${blocker}`);
      }
      if (!issues.has(selected)) selected = undefined;
      for (const id of expanded) if (!issues.has(id)) expanded.delete(id);
      for (const { id, title, statusId, estimateHours } of data.issues) {
        const row = appendRow([`${id} ${title}`, statuses.get(statusId), estimateHours]);
        const select = document.createElement("input");
        select.type = "radio";
        select.name = "active-issue";
        select.setAttribute("aria-label", `Select ${id}`);
        select.checked = selected === id;
        select.onchange = () => { selected = id; };
        row.cells[0].prepend(select, " ");
        const details = document.createElement("details");
        details.open = expanded.has(id);
        details.ontoggle = () => {
          if (!row.isConnected) return;
          if (details.open) expanded.add(id);
          else expanded.delete(id);
        };
        const summary = document.createElement("summary");
        const relationships = links.get(id);
        summary.textContent = `${relationships.length} ${relationships.length === 1 ? "link" : "links"}`;
        const list = document.createElement("ul");
        for (const relationship of relationships) {
          const item = document.createElement("li");
          item.textContent = relationship;
          list.append(item);
        }
        details.append(summary, list);
        row.insertCell().append(details);
      }
    }
    indexed = [...rows.children].map(row => ({ row, text: row.textContent.toLocaleLowerCase() }));
    applyFilter();
    const { scrollLeft, scrollTop } = scroll;
    head.replaceChildren(header);
    body.replaceChildren(rows);
    content.hidden = false;
    scroll.scrollTo(scrollLeft, scrollTop);
    version.textContent = `${data.completeness === "sample" ? "Sample only" : "Complete snapshot"}: ${data.version} · ${data.readAt}`;
  }

  filter.oninput = applyFilter;
  read.onclick = async event => {
    if (!event.isTrusted || !ready || pending || signal.aborted) return;
    const request = { ...address(), action: binding.action };
    pending = request;
    read.disabled = true;
    status.textContent = "Waiting for authorization in Pi…";
    try {
      const response = await fetch(`${path}/action`, {
        method: "POST", credentials: "omit", signal, headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify(request),
      });
      if (pending === request && response.status !== 202) {
        complete(response.status === 423 ? "Pi is busy. Try again when the session is idle." : "This read is no longer available.");
      }
    } catch {
      if (pending === request && !signal.aborted) complete("Read unconfirmed.");
    }
  };
  signal.addEventListener("abort", () => {
    section.hidden = true;
    filter.oninput = read.onclick = null;
    scope.textContent = filter.value = "";
    ready = false;
    clear();
    complete("");
  }, { once: true });

  return {
    available(value) { ready = value; read.disabled = !ready || !!pending; },
    connected() { section.hidden = false; },
    disconnected() { ready = false; clear(); onSnapshot(undefined); complete("Connection interrupted."); },
    selectionChanged(version) {
      if (pending && (version === undefined || pending.selectionVersion < version)) {
        complete("Selection changed. Submit again to read.");
      }
    },
    receive(event) {
      if (!pending || event.component !== pending.component || event.requestId !== pending.requestId ||
          event.connectionVersion !== pending.connectionVersion || event.selectionVersion !== pending.selectionVersion) return;
      if (event.failure) return complete(failures[event.failure] ?? failures.unavailable);
      snapshot = event.data;
      render(snapshot);
      complete(onSnapshot(snapshot) === false ? "The snapshot is available in this table. The interactive view was not updated." : "");
    },
  };
}
