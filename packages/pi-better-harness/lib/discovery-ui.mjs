import { experimentHref, label, link, node, panel, select, textInput } from "/experiments-ui.mjs";

const storageKey = "experiment-discovery-v1";
const names = { positive:"Positive", control:"Control", unknown:"Unknown" };
const phases = { replay:"Replay input", "before-observation":"Pre-observation evidence", observed:"Observed behavior", "scorer-only":"Scorer only" };
const date = at => new Date(at).toLocaleString();

function textArea(value = "") {
  const field = node("textarea");
  field.value = value;
  field.maxLength = 2000;
  field.rows = 2;
  return field;
}

export async function mountDiscovery({ content, read, action, onSelectionChange, openDraft }) {
  let state;
  try { state = JSON.parse(sessionStorage.getItem(storageKey)); } catch { /* An unavailable draft starts empty. */ }
  state ??= {};
  const selections = new Map(state.selections ?? []);
  const query = textArea(state.definition?.behavior);
  query.required = true;
  const required = textArea(state.definition?.requiredEvidence), counterexamples = textArea(state.definition?.counterexamples);
  const filters = Object.fromEntries([
    ["workspace", "Workspace (exact path)"], ["sessionId", "Session ID"], ["issue", "Issue or project reference"],
    ["model", "Model (provider/model)"], ["role", "Recorded role ID"], ["since", "From date (UTC)"], ["until", "Before date (UTC)"],
  ].map(([key, title]) => [key, [title, textInput(state.filters?.[key], ["since", "until"].includes(key) ? "date" : "text")]]));
  const currentFilters = () => Object.fromEntries(Object.entries(filters).map(([key, [, field]]) => [key, field.value.trim()]));
  const definition = () => ({ behavior:query.value, requiredEvidence:required.value, counterexamples:counterexamples.value });
  const candidateLabel = select([["", "All labels"], ...Object.entries(names)], state.candidateLabel ?? "");
  candidateLabel.setAttribute("aria-label", "Candidate label");
  let id = state.id, cursor = state.cursor ?? 0, inspected = state.inspected, seed = state.seed;
  candidateLabel.disabled = !id;
  let disposed = false, checkTimer, busy = false, inspectRequest = 0, pageRequest = 0, activeButton, nextCursor = null;
  function remember() {
    sessionStorage.setItem(storageKey, JSON.stringify({id, cursor, inspected, seed, selections:[...selections], candidateLabel:candidateLabel.value,
      definition:definition(), filters:currentFilters(), lastSearch:state.lastSearch}));
  }
  addEventListener("pagehide", event => {
    remember();
    disposed = !event.persisted;
    clearTimeout(checkTimer);
  });

  const overview = panel("Discover cases"), expansion = panel("Behavior definition"), results = panel("Candidate windows");
  const inspector = panel("Conversation and evidence"), selection = panel("Reviewed cases");
  inspector.querySelector("h2").tabIndex = -1;
  inspector.hidden = true;
  const seedStatus = node("p", undefined, "muted");
  const reviewed = node("ul", undefined, "experiment-history");
  const notices = node("p"); notices.setAttribute("role", "status");
  const coverage = node("p", undefined, "muted");
  const list = node("ul", undefined, "experiment-history discovery-candidates");
  const detail = node("div");
  const pageControls = node("div", undefined, "discovery-actions");
  function closeDetail() {
    inspectRequest++;
    inspected = undefined;
    inspector.hidden = true;
    results.classList.remove("discovery-detail-open");
  }
  const backToCandidates = action("Back to candidates", () => {
    closeDetail();
    (activeButton?.isConnected ? activeButton : results.querySelector("h2")).focus();
    remember();
  });
  results.querySelector("h2").tabIndex = -1;
  detail.dataset.discoveryEvidence = "";
  inspector.append(backToCandidates, detail);
  const reviewDraft = action("Review dataset draft", () => openDraft?.([...selections.values()], reviewDraft), true);
  selection.append(reviewed, ...(openDraft ? [reviewDraft] : []));

  async function inspect(candidate, frozenFilters, focus = true, replayEntryId) {
    const request = ++inspectRequest;
    inspector.hidden = false;
    results.classList.add("discovery-detail-open");
    detail.replaceChildren(node("p", "Loading native evidence…"));
    if (focus) inspector.querySelector("h2").focus();
    inspected = { candidate, filters:frozenFilters, replayEntryId };
    remember();
    try {
      const snapshot = await read("discover-inspect", { reference:candidate.reference, filters:frozenFilters, replayEntryId });
      if (request !== inspectRequest) return;
      const meta = node("p", `${snapshot.workspace} · Session ${snapshot.reference.source.sessionId} · Branch ${snapshot.reference.source.branchId}`, "discovery-identity");
      const evidence = node("ol", undefined, "experiment-history discovery-evidence");
      for (const row of snapshot.rows) {
        const item = node("li");
        item.dataset.phase = row.phase;
        item.append(node("strong", row.replayPoint ? "Replay point" : phases[row.phase]),
          node("p", `${row.role === "toolResult" ? row.tool || "Tool result" : row.role} · ${date(row.at)} · ${row.id}`, "muted discovery-identity"),
          node("pre", row.text || "No text retained."));
        if (row.truncated) item.append(node("p", "Excerpt limited.", "muted"));
        evidence.append(item);
      }
      const options = snapshot.points.map(row => [row.id, `${row.role} · ${row.id} · ${date(row.at)}`]);
      if (!options.some(([id]) => id === snapshot.reference.source.entryId)) {
        options.unshift([snapshot.reference.source.entryId, snapshot.reference.source.entryId]);
      }
      const point = select(options, snapshot.reference.source.entryId);
      const saved = selections.get(candidate.id);
      const behaviorLabel = select([["", "Choose after inspecting"], ...Object.entries(names)], saved?.label ?? "");
      behaviorLabel.setAttribute("aria-label", "Behavior label");
      const intervention = select([["unknown", "Unknown"], ["required", "Required"], ["optional", "Optional"], ["unnecessary", "Unnecessary"]], saved?.intervention);
      const review = node("div", undefined, "experiment-fields");
      review.append(label("Behavior label", behaviorLabel), label("Supervisor intervention necessity", intervention));
      const availability = node("ul");
      for (const [level, condition] of Object.entries(snapshot.eligibility)) {
        availability.append(node("li", `${level[0].toUpperCase() + level.slice(1)} · ${condition}`));
      }
      const provenance = node("details");
      provenance.append(node("summary", "Replay eligibility and missing evidence"), availability,
        ...snapshot.gaps.map(gap => node("p", gap)));
      const save = action("Keep reviewed case", async () => {
        if (!behaviorLabel.value) throw Error("Choose a reviewed behavior label.");
        selections.set(candidate.id, { candidate:{ ...candidate, reference:snapshot.reference }, filters:frozenFilters,
          label:behaviorLabel.value, intervention:intervention.value });
        showSelections();
      });
      const confirm = action("Confirm seed", async () => {
        seed = {reference:snapshot.reference, filters:frozenFilters, label:behaviorLabel.value || "unknown"};
        if (!required.value) required.value = snapshot.rows.filter(row => row.phase === "observed" && row.role === "toolResult")
          .map(row => row.text).join("\n").slice(0, 800);
        showSeed();
        expansion.querySelector("h2").focus();
      }, true);
      detail.replaceChildren(meta, node("p", `Suggested ${names[candidate.proposedLabel].toLowerCase()} · ${candidate.reason}`),
        link("Open original session", snapshot.original), label("Replay point", point),
        action("Set replay point", () => inspect(candidate, frozenFilters, false, point.value)),
        node("p", `Replay cutoff ${date(snapshot.reference.source.cutoff)}`, "muted"), evidence, provenance, review, save, confirm);
    } catch (error) {
      if (request === inspectRequest) detail.replaceChildren(node("p", error.message));
    }
  }

  function showSelections() {
    reviewed.replaceChildren(...[...selections].map(([key, saved]) => {
      const {source, window} = saved.candidate.reference;
      const row = node("li");
      row.append(node("p", `${names[saved.label]} · Supervisor intervention ${saved.intervention} · Entry ${window.start}`, "discovery-identity"),
        node("p", `Session ${source.sessionId}`, "muted discovery-identity"),
        action("Inspect reviewed case", () => inspect(saved.candidate, saved.filters)), action("Remove reviewed case", () => {
          selections.delete(key);
          showSelections();
        }));
      return row;
    }));
    selection.hidden = !selections.size;
    remember();
    onSelectionChange?.([...selections.values()]);
  }

  function showSeed() {
    seedStatus.textContent = seed ? `Seed confirmed · Entry ${seed.reference.window.start}` : "No seed confirmed";
    clearSeed.hidden = !seed;
    remember();
  }

  function report(data) {
    const c = data.coverage, statusLabel = { running:"Searching", complete:data.partial ? "Partial results" : "Search finished",
      cancelled:"Cancelled. Available results are shown", "budget-exhausted":"Budget reached. Available results are shown",
      error:"Search stopped. Retry to check the sources again" };
    notices.textContent = statusLabel[data.status];
    coverage.textContent = `Local matching · ${c.searched} searched · ${c.eligible} known eligible · ${c.examined}/${c.discovered} examined · ` +
      `${c.unreadable} unreadable · ${c.truncated} limited · ${c.bytesScanned.toLocaleString()}/${data.budget.bytes.toLocaleString()} bytes · ${c.elapsedMs} ms` +
      (c.seedReads ? ` · ${c.seedReads} seed read` : "") +
      (c.enumerationLimited || c.unreadableDirectories ? " · Incomplete directory coverage" : "") +
      (c.roleUnknown ? ` · Role unavailable in ${c.roleUnknown} sessions` : "") +
      (c.resultLimited ? " · Candidate limit reached" : "");
    busy = data.status === "running";
    candidateLabel.disabled = busy;
    cancel.hidden = !busy;
    for (const button of [discover, similar, controls, retry]) button.disabled = busy;
  }

  async function loadPage(next = cursor) {
    const request = ++pageRequest;
    const data = await read("discover-page", {id, cursor:next, label:candidateLabel.value || undefined});
    if (disposed || request !== pageRequest) return;
    if (data.status === "running") return refresh();
    cursor = next;
    nextCursor = data.nextCursor;
    report(data);
    const searchScope = state.lastSearch.filters;
    list.replaceChildren(...data.candidates.map(candidate => {
      const row = node("li");
      const {source, window, workspace} = candidate.reference;
      const open = action(`Inspect ${names[candidate.proposedLabel].toLowerCase()} case ${window.start}`, () => {
        activeButton = open;
        return inspect(candidate, searchScope);
      });
      row.append(open, node("p", `${workspace} · ${date(candidate.at)} · ${source.sessionId}`, "muted discovery-identity"),
        node("p", candidate.reason));
      return row;
    }));
    if (!list.children.length) list.append(node("li", candidateLabel.value && !data.unavailable ?
      `No ${candidateLabel.value} candidates.` : "No available candidates on this page."));
    if (data.unavailable) list.append(node("li", `${data.unavailable} sources changed or were deleted. Search again to refresh.`));
    more.hidden = nextCursor === null;
    previous.hidden = cursor === 0;
    retry.hidden = false;
    remember();
  }

  candidateLabel.onchange = async () => {
    if (!id) return;
    cursor = 0;
    closeDetail();
    list.replaceChildren();
    more.hidden = previous.hidden = true;
    remember();
    try { await loadPage(); }
    catch (error) { notices.textContent = error.message; }
  };

  async function refresh() {
    if (disposed || !id) return;
    try {
      const data = await read("discover-status", {id});
      if (disposed) return;
      report(data);
      if (busy) checkTimer = setTimeout(refresh, 150);
      else await loadPage();
    } catch (error) {
      notices.textContent = error.message;
      busy = false;
      cancel.hidden = true;
      for (const button of [discover, similar, controls, retry]) button.disabled = false;
    }
  }

  async function search(mode, repeat = false) {
    if (busy) return;
    const request = repeat ? state.lastSearch : {definition:definition(), filters:currentFilters(), mode, ...(mode !== "discover" && seed ? {seed} : {})};
    const result = await read("discover-start", request);
    state.lastSearch = request;
    id = result.id;
    pageRequest++;
    cursor = 0;
    candidateLabel.value = "";
    closeDetail();
    list.replaceChildren();
    more.hidden = previous.hidden = retry.hidden = true;
    report(result);
    remember();
    clearTimeout(checkTimer);
    await refresh();
  }

  const discover = action("Discover", () => search("discover"), true);
  const cancel = action("Cancel search", async () => { await read("discover-cancel", {id}); });
  const similar = action("Find similar", () => search("similar"), true);
  const controls = action("Find counterexamples", () => search("controls"));
  const retry = action("Retry search", () => search(undefined, true));
  const more = action("Load more", () => loadPage(nextCursor));
  const previous = action("Previous page", () => loadPage(Math.max(0, cursor - 12)));
  const clearSeed = action("Clear seed", () => { seed = undefined; showSeed(); });
  retry.hidden = more.hidden = previous.hidden = cancel.hidden = true;
  const scope = node("details");
  scope.open = Object.values(currentFilters()).some(Boolean);
  const scopeFields = node("div", undefined, "experiment-fields");
  scopeFields.append(...Object.values(filters).map(([title, field]) => label(title, field)));
  scope.append(node("summary", "Scope filters"), scopeFields);
  overview.prepend(link("Back to datasets", experimentHref("datasets", {view:null})));
  overview.append(label("Describe the behavior", query), scope, discover, cancel, notices, coverage);
  expansion.querySelector("h2").tabIndex = -1;
  expansion.append(seedStatus, clearSeed, label("Required evidence", required), label("Counterexamples", counterexamples), similar, controls);
  pageControls.append(previous, more, retry);
  results.append(label("Candidate label", candidateLabel), list, pageControls);
  const split = node("div", undefined, "experiment-split discovery-split");
  split.append(results, inspector);
  content.append(overview, split, expansion, selection);
  showSeed();
  showSelections();
  if (new URLSearchParams(location.search).has("draft") && selections.size) {
    await openDraft?.([...selections.values()], reviewDraft);
  }
  addEventListener("pageshow", event => { if (event.persisted && id) void refresh(); });
  if (id) await refresh();
  if (inspected) await inspect(inspected.candidate, inspected.filters, false, inspected.replayEntryId);
}
