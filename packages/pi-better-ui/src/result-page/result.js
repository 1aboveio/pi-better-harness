const heading = document.querySelector("h1");
const controls = document.querySelector("#controls");
const filter = document.querySelector("#filter");
const status = document.querySelector("#status");
const results = document.querySelector("#results");
const head = document.querySelector("thead");
const body = document.querySelector("tbody");

function unavailable() {
  heading.textContent = document.title = "Local Pi result";
  controls.hidden = results.hidden = true;
  filter.value = "";
  filter.oninput = null;
  head.replaceChildren();
  body.replaceChildren();
  status.textContent = "This link is missing, expired, or no longer available.";
}

async function openResult() {
  const link = /^#([a-f0-9-]{36})\.([A-Za-z0-9_-]{43})$/.exec(location.hash);
  if (!link) return unavailable();
  const [, id, token] = link;
  const response = await fetch(`/result/${id}`, {
    headers: { Authorization: `Bearer ${token}` },
    credentials: "omit",
    cache: "no-store",
  });
  if (!response.ok) return unavailable();
  const remaining = Number(response.headers.get("X-Result-Expires-In"));
  const deadline = performance.now() + remaining;
  const { title, columns, rows } = await response.json();
  if (!Number.isFinite(remaining) || performance.now() >= deadline) return unavailable();

  heading.textContent = document.title = title;
  const headers = head.insertRow();
  for (const column of columns) {
    const cell = document.createElement("th");
    cell.scope = "col";
    cell.textContent = column;
    headers.append(cell);
  }

  // Build each row and its search index once, then update only this page on input.
  const indexed = rows.map(cells => {
    const row = body.insertRow();
    for (const cell of cells) row.insertCell().textContent = cell;
    return { row, text: cells.join(" ").toLocaleLowerCase() };
  });
  filter.oninput = () => {
    if (performance.now() >= deadline) return unavailable();
    const query = filter.value.trim().toLocaleLowerCase();
    let visible = 0;
    for (const { row, text } of indexed) {
      row.hidden = !text.includes(query);
      if (!row.hidden) visible++;
    }
    results.hidden = visible === 0;
    status.textContent = `${visible} of ${indexed.length} rows`;
  };
  controls.hidden = false;
  filter.oninput();
  setTimeout(unavailable, Math.max(0, deadline - performance.now()));
}

openResult().catch(unavailable);
