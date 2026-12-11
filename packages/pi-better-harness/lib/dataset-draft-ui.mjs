import { experimentHref, label, link, node, panel, select, textInput } from "/experiments-ui.mjs";

const storageKey = "experiment-reviewed-draft-v1";
const labels = [["positive", "Positive"], ["control", "Control"], ["unknown", "Unknown"]];
const interventions = [["required", "Required"], ["optional", "Optional"], ["unnecessary", "Unnecessary"], ["unknown", "Unknown"]];
const splits = [["train", "Development"], ["validation", "Validation"], ["holdout", "Holdout"]];

export async function mountDatasetDraft({content, read, action, selections, back}) {
  const view = panel("Review dataset draft");
  view.classList.add("reviewed-draft");
  content.replaceChildren(view);
  const heading = view.querySelector("h2"); heading.tabIndex = -1; heading.focus();
  let previous;
  try { previous = JSON.parse(sessionStorage.getItem(storageKey)); } catch { /* Start with the discovery selections. */ }
  const destination = select([["", "New dataset"]]); destination.disabled = true;
  const name = textInput(previous?.name), reviewer = textInput(previous?.reviewer);
  const destinationFields = node("div", undefined, "experiment-fields");
  const nameField = label("Dataset name", name);
  destinationFields.append(label("Destination", destination), nameField, label("Reviewer", reviewer));
  const list = node("ol", undefined, "experiment-history");
  const progress = node("p"); progress.setAttribute("role", "status");
  const frozen = node("div");
  const rows = new Map();
  let revision = 0;
  function remember() {
    sessionStorage.setItem(storageKey, JSON.stringify({name:name.value, reviewer:reviewer.value, previous:destination.value,
      rows:Object.fromEntries([...rows].map(([id, {value}]) => [id, value()])),
      removed:selections.filter(({candidate}) => !rows.has(candidate.id)).map(({candidate}) => candidate.id)}));
  }
  function invalidate() {
    revision++;
    frozen.replaceChildren();
    progress.textContent = "";
    remember();
  }
  const returnButton = action("Back to discovery", () => { remember(); back(); });
  const check = action("Check draft sources", async () => {
    invalidate();
    if (!rows.size) throw Error("Keep at least one reviewed case.");
    const current = revision;
    progress.textContent = "Checking native sources and splits…";
    const result = await read("review-draft", {name:name.value, reviewer:reviewer.value, previous:destination.value,
      cases:[...rows.values()].map(({value}) => value())}).catch(error => {
      if (current === revision) progress.textContent = error.message;
    });
    if (!result || current !== revision) return;
    for (const [index, {status}] of [...rows.values()].entries()) {
      const row = result.rows[index];
      const coverage = row.coverage;
      status.textContent = row.reason ?? `Source available · ${coverage.observedEntries} observed entries` +
        (coverage.observedToolResult ? "" : " · No observed tool result") + (coverage.laterOutcome ? "" : " · No later outcome");
    }
    progress.textContent = result.id ? `${result.rows.length} cases ready for confirmation.` : (result.errors.join(" ") || "Resolve the case issues before saving.");
    if (!result.id) return;
    if (!result.hasControl) frozen.append(node("p", "This dataset has no reviewed control cases.", "muted"));
    const confirm = node("input"); confirm.type = "checkbox";
    const save = action("Save reviewed version", async () => {
      const saved = await read("save-draft", {id:result.id, confirmed:confirm.checked});
      sessionStorage.removeItem(storageKey);
      location.assign(experimentHref("datasets", {view:null, draft:null, collection:saved.version}));
    }, true);
    save.disabled = true; confirm.onchange = () => { save.disabled = !confirm.checked; };
    frozen.append(label("Confirm these cases and save a dataset version", confirm), save);
    confirm.focus();
  }, true);
  for (const selection of selections) {
    const {candidate, filters} = selection;
    const old = previous?.rows?.[candidate.id];
    const reference = candidate.reference;
    const restored = old?.reference.source.entryId === reference.source.entryId ? old : undefined;
    if (!restored && previous?.removed?.includes(candidate.id)) continue;
    const {source, window, workspace} = reference;
    const row = node("li");
    const title = node("h3", `Case ${window.start}`);
    const behavior = select(labels, restored?.label ?? selection.label);
    const intervention = select(interventions, restored?.intervention ?? selection.intervention);
    const split = select(splits, restored?.split);
    const group = textInput(restored?.taskGroup ?? candidate.taskGroup); group.maxLength = 160;
    const expected = node("textarea"); expected.rows = 2; expected.maxLength = 2000; expected.value = restored?.expected ?? "";
    const contains = textInput(restored?.contains), excludes = textInput(restored?.excludes);
    contains.maxLength = excludes.maxLength = 512;
    const fields = node("div", undefined, "experiment-fields");
    fields.append(label("Behavior label", behavior), label("Supervisor intervention", intervention), label("Task group", group), label("Split", split));
    const checks = node("details");
    checks.append(node("summary", "Instruction Replay rubric"), label("Expected behavior", expected),
      label("Decision must contain", contains), label("Decision must exclude", excludes));
    const status = node("p", "Source check pending", "muted"); status.setAttribute("role", "status");
    const original = `/sessions/${encodeURIComponent(source.sessionId)}?${new URLSearchParams({history:"1",branchId:source.branchId,entryId:window.start,draft:"1"})}`;
    const value = () => ({reference, filters, label:behavior.value, intervention:intervention.value, split:split.value,
      taskGroup:group.value, expected:expected.value, contains:contains.value, excludes:excludes.value});
    rows.set(candidate.id, {value, status});
    const actions = node("div", undefined, "reviewed-case-actions");
    actions.append(link("Open case evidence", original), action("Remove from draft", () => {
      rows.delete(candidate.id);
      row.remove();
      invalidate();
      (rows.size ? check : returnButton).focus();
    }));
    row.append(title, node("p", workspace, "discovery-identity"),
      node("p", `Session ${source.sessionId} | Branch ${source.branchId}`, "discovery-identity muted"),
      node("p", `Replay ${source.entryId} at ${source.cutoff} | Observed ${window.start} through ${window.end}`, "discovery-identity"),
      status, fields, checks, actions);
    row.addEventListener("input", () => { status.textContent = "Source check pending"; invalidate(); });
    list.append(row);
  }
  view.append(returnButton, destinationFields, list, check, progress, frozen);
  check.disabled = true;
  destination.addEventListener("change", () => { nameField.hidden = !!destination.value; invalidate(); });
  name.oninput = reviewer.oninput = invalidate;
  try {
    for (const item of (await read("collections")).filter(item => item.current)) {
      destination.add(new Option(`${item.name} · ${item.version.slice(0, 10)}`, item.version));
    }
    if (previous?.previous) {
      if (![...destination.options].some(option => option.value === previous.previous)) {
        destination.add(new Option(`Previous selection · ${previous.previous.slice(0, 10)} · unavailable for append`, previous.previous));
      }
      destination.value = previous.previous;
    }
    nameField.hidden = !!destination.value;
    check.disabled = false;
  } catch (error) { progress.textContent = error.message; }
  finally { destination.disabled = false; }
}
