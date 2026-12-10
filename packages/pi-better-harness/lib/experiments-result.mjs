import { details, experimentHref, link, node, select } from "/experiments-ui.mjs";

function provenance(refs) {
  const area = node("details", undefined, "experiment-detail");
  area.append(node("summary", `Evidence references (${refs.length})`));
  const items = node("ul");
  for (const { id, kind, source } of refs) {
    const row = node("li");
    row.append(link(`${kind} · ${id}`, experimentHref("replay", {...source, run:null, eventId:null, collection:null})),
      node("p", `${source.sessionId} · ${source.branchId} / ${source.entryId} · ${source.cutoff}`, "muted"));
    items.append(row);
  }
  area.append(items);
  return area;
}

function decision(value) {
  const out = node("div");
  if (!value) { out.append(node("p", "Decision unavailable")); return out; }
  if (value.text !== undefined) {
    out.append(node("p", value.text || "No text response"));
    if (value.calls?.length) out.append(details("Tool intent", value.calls));
    if (value.finish) out.append(node("p", `Finish: ${value.finish}`, "muted"));
    if (value.usage) out.append(details("Model usage", value.usage));
  } else out.append(node("pre", JSON.stringify(value, null, 2)));
  return out;
}

function trace(output) {
  return (output?.turns ?? []).flatMap((turn, index) => {
    const calls = turn.replies.flatMap(reply => reply.calls ?? []);
    const rows = [];
    let tool = 0;
    for (const reply of turn.replies) {
      rows.push({ key:`${index}:decision`, label:`Turn ${index + 1} · Decision`, body:decision(reply) });
      for (const call of reply.calls ?? []) {
        const recorded = turn.tools[tool++];
        rows.push({ key:`${index}:tool:${call.name}`, label:`Turn ${index + 1} · ${call.name}`,
          body:details("Arguments and observed result", {arguments:call.args, ...(recorded?.name === call.name && {result:recorded})}) });
      }
    }
    for (const extra of turn.tools.slice(calls.length)) rows.push({ key:`${index}:tool:${extra.name}`, label:`Turn ${index + 1} · ${extra.name}`, body:details("Observed result", extra) });
    return rows;
  });
}

function aligned(left, right) {
  const a = left.slice(0, 160), b = right.slice(0, 160);
  const lengths = Array.from({length:a.length + 1}, () => new Uint16Array(b.length + 1));
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) {
    lengths[i][j] = a[i].key === b[j].key ? 1 + lengths[i + 1][j + 1] : Math.max(lengths[i + 1][j], lengths[i][j + 1]);
  }
  const rows = [];
  for (let i = 0, j = 0; i < a.length || j < b.length;) {
    if (a[i] && b[j] && a[i].key === b[j].key) rows.push([a[i++], b[j++]]);
    else if (a[i] && (!b[j] || lengths[i + 1][j] >= lengths[i][j + 1])) rows.push([a[i++], undefined]);
    else rows.push([undefined, b[j++]]);
  }
  return rows;
}

function timelineRows(left, right) {
  // Pair matching observations in occurrence order, including repeated signals at the same time.
  const groups = new Map();
  for (const [arm, steps] of [left?.timeline ?? [], right?.timeline ?? []].entries()) {
    for (const step of steps) {
      const key = JSON.stringify([step.at, step.trigger, step.kind ?? "gate"]);
      if (!groups.has(key)) groups.set(key, [[], []]);
      groups.get(key)[arm].push(step);
    }
  }
  return [...groups.values()].sort((a,b) => (a[0][0] ?? a[1][0]).at - (b[0][0] ?? b[1][0]).at)
    .flatMap(([a, b]) => Array.from({length:Math.max(a.length, b.length)}, (_, i) => [a[i], b[i]]));
}

function timelineCell(step) {
  const kind = step.kind ?? "gate";
  const result = step.gate?.result ?? step.decision?.disposition ?? step.reason ?? kind;
  const body = node("div");
  body.append(node("p", result), details("Observation and decision evidence", step));
  if (step.evidence?.length) body.append(provenance(step.evidence));
  return {label:`${step.trigger} · ${kind}`, body};
}

function comparison(title, names, rows, timed = false) {
  const area = node("section", undefined, "experiment-comparison");
  area.append(node("h3", title));
  const rendered = node("div");
  function draw(page) {
    const fragment = document.createDocumentFragment();
    for (const pair of page) {
      if (timed) fragment.append(node("time", new Date((pair[0] ?? pair[1]).at).toISOString()));
      const row = node("div", undefined, "experiment-pair");
      for (const [index, value] of pair.entries()) {
        const item = timed && value ? timelineCell(value) : value;
        const cell = node("div");
        cell.append(node("span", names[index], "experiment-mobile-label"),
          item ? node("h4", item.label) : node("p", "Unmatched · no retained step", "muted"));
        if (item) cell.append(item.body);
        row.append(cell);
      }
      fragment.append(row);
    }
    rendered.replaceChildren(fragment);
  }
  const pageSize = 80;
  if (timed && rows.length > pageSize) {
    const previous = node("button", "Previous timeline page"), next = node("button", "Next timeline page");
    const status = node("p", undefined, "muted"); status.setAttribute("role", "status");
    let start = 0;
    function page(offset) {
      start = offset;
      draw(rows.slice(start, start + pageSize));
      status.textContent = `Rows ${start + 1}–${Math.min(start + pageSize, rows.length)} of ${rows.length}`;
      const active = document.activeElement;
      previous.disabled = start === 0;
      next.disabled = start + pageSize >= rows.length;
      if (active === next && next.disabled) previous.focus();
      if (active === previous && previous.disabled) next.focus();
    }
    previous.onclick = () => page(start - pageSize);
    next.onclick = () => page(start + pageSize);
    area.append(status, previous, next);
    page(0);
  } else draw(rows);
  const header = node("div", undefined, "experiment-pair experiment-comp-head");
  header.append(...names.map(name => node("strong", name)));
  area.append(header, rendered);
  return area;
}

function countSummary(run) {
  const area = node("section", undefined, "panel experiment-panel");
  area.append(node("h2", "Before vs After"), node("p", `${run.spec.target} · ${run.spec.level} · ${run.status}`),
    node("p", `Run ${run.id}`), ...(run.reason ? [node("p", run.reason)] : []));
  const result = run.summary;
  if (result) {
    area.append(node("h3", "Eval · matched Baseline vs Candidate"),
      node("p", `${result.improved} improved · ${result.tied} unchanged · ${result.regressed} regressed · ${result.planned - result.scored} unknown`),
      node("p", `${result.scored}/${result.planned} scored · ${result.completed}/${result.planned} completed pairs · ${result.attempted}/${result.planned} attempted`),
      node("p", `${result.modelCalls} model calls · ${result.toolCalls} tool calls`, "muted"));
  }
  area.append(details("Run, dataset, rubric and adapter versions", {id:run.id, spec:run.spec, adapters:run.adapters, repeatedFrom:run.repeatedFrom}));
  return area;
}

export function renderExperimentResult(content, run) {
  content.append(countSummary(run));
  const area = node("section", undefined, "panel experiment-panel");
  area.append(node("h2", "Case comparison")); content.append(area);
  const focused = run.cases.find(item => item.samples.some(sample => sample.score?.baseline === "pass" && sample.score.candidate === "fail")) ?? run.cases[0];
  if (!focused) return area.append(node("p", "No cases retained."));
  const cases = select(run.cases.map(item => [item.id, `${item.id} · ${item.reconstruction?.fidelity ?? "not reached"}`]), focused.id);
  const samples = select([]), mode = select([]), body = node("div");
  const fields = node("div", undefined, "experiment-fields");
  for (const [text, control] of [["Case", cases], ["Sample", samples], ["Comparison", mode]]) {
    const label = node("label", text); label.append(control); fields.append(label);
  }
  area.append(fields, body);
  function draw() {
    const item = run.cases.find(row => row.id === cases.value);
    const sample = item.samples.find(row => String(row.number) === samples.value);
    const historical = item.reconstruction?.historical;
    const isHistorical = mode.value === "historical";
    const left = isHistorical ? historical : sample?.baseline;
    const right = sample?.candidate;
    const names = [isHistorical ? "Historical" : "Baseline", "Candidate"];
    body.replaceChildren(node("p", `${item.reconstruction?.fidelity ?? "Not reached"} · ${item.source.sessionId} · ${item.source.entryId}`));
    if (item.reconstruction?.gaps.length) body.append(node("p", item.reconstruction.gaps.join("; ")));
    if (item.reconstruction?.evidence.length) body.append(provenance(item.reconstruction.evidence));
    if (!sample) body.append(node("p", "No paired sample was retained for this case."));
    else if (sample.score?.status === "scored") body.append(node("p", `Matched Eval · Baseline ${sample.score.baseline} · Candidate ${sample.score.candidate}`));
    else body.append(node("p", `Eval unknown · ${sample.score?.reason ?? "Score unavailable"}`));
    const expectation = run.rubric?.expectations.find(entry => entry.caseId === item.id);
    if (expectation) body.append(details("Reviewed expectation", expectation.criteria), provenance(expectation.evidence));
    if (sample?.score?.evidence?.length) body.append(provenance(sample.score.evidence));
    const arms = node("div", undefined, "experiment-pair");
    for (const [index, arm] of [left, right].entries()) {
      const slot = node("div");
      const revision = run.spec.change[index ? "candidate" : "baseline"];
      slot.append(node("h3", names[index]), node("p", arm ? arm.status ?? "Recorded original" : "Arm did not run"));
      if (!(isHistorical && index === 0)) slot.append(details("Revision and sample", {run:run.id, sample:sample?.number, revision, usage:arm?.usage}));
      if (run.revisions?.[index]) slot.append(details("Instruction text", isHistorical && !index ? run.revisions[index].before : run.revisions[index].after));
      if (arm?.reason) slot.append(node("p", arm.reason));
      if (arm?.evidence?.length) slot.append(provenance(arm.evidence));
      if (arm?.output?.profile) slot.append(details("Resolved shadow profile", arm.output.profile));
      arms.append(slot);
    }
    body.append(arms);
    if (run.spec.level === "request") {
      const row = [left, right].map(arm => ({label:"Decision", body:decision(arm?.output?.decision ?? arm?.output)}));
      body.append(comparison("Request decisions", names, [row]), node("p", "Zero tools executed. Task completion is unknown.", "muted"));
    } else if (run.spec.target === "supervisor") {
      const rows = timelineRows(left?.output, right?.output);
      body.append(rows.length ? comparison("Shadow observations on common time", names, rows, true) : node("p", "No retained shadow timeline."),
        node("p", "Proposals are counterfactual. Recovery attribution is unknown.", "muted"));
    } else {
      if (isHistorical && left?.output && !left.output.turns) body.append(details("Historical decision at the selected entry", left.output));
      const a = trace(left?.output), b = trace(right?.output);
      const rows = aligned(a, b);
      if (rows.length) body.append(comparison("Aligned trace", names, rows));
      else body.append(node("p", "No retained execution trace."));
      if (a.length > 160 || b.length > 160) body.append(node("p", "Showing up to 160 steps per arm. Export JSON for the complete trace."));
      if (run.spec.level === "session") {
        const artifacts = [left, right].map(arm => ({ label:"Task artifacts", body:arm?.output?.diff ? details("Retained checkpoint and artifact differences", {
          checkpoint:arm.output.checkpoint, diff:arm.output.diff, files:arm.output.files,
        }) : node("p", "Independent artifact evidence unavailable") }));
        body.append(comparison("Session artifacts and independent checks", names, [artifacts]));
      }
    }
  }
  function selectCase() {
    const item = run.cases.find(row => row.id === cases.value);
    samples.replaceChildren(...item.samples.map(sample => new Option(String(sample.number), sample.number)));
    mode.replaceChildren(...(item.reconstruction?.historical ? [new Option("Historical vs Candidate", "historical")] : []),
      new Option("Baseline vs Candidate", "paired"));
    draw();
  }
  cases.onchange = selectCase; samples.onchange = mode.onchange = draw;
  selectCase();
}
