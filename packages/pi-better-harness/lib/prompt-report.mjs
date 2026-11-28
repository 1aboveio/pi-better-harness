export function replyComparison(record, source = "historical") {
  const reference = record.reference;
  const parts = Array.isArray(reference) ? reference : [];
  const historical = typeof reference === "string" ? reference : parts.filter(p => p?.type === "text").map(p=>p.text).join("");
  const calls = parts.filter(p=>p?.type === "toolCall").map(p=>({name:p.name,arguments:p.arguments}));
  const observed = historical || (reference ? "Historical reply has no text." : "Historical reply unavailable.");
  const before = source === "historical" ? historical : record.baselineOutput.text;
  const after = record.candidateOutput.text;
  const lines = text => text.split("\n");
  const left = lines(before), right = lines(after);
  let start = 0, suffix = 0;
  while (start < Math.min(left.length,right.length) && left[start] === right[start]) start++;
  while (suffix < Math.min(left.length,right.length)-start && left.at(-1-suffix) === right.at(-1-suffix)) suffix++;
  const diff = [...left.slice(start,left.length-suffix).map(s=>"- "+s),...right.slice(start,right.length-suffix).map(s=>"+ "+s)].join("\n");
  return {historical:observed,calls,baseline:record.baselineOutput.text,candidate:after,
    difference:source === "historical" && !historical ? observed : diff || "Identical text."};
}

export function comparisonReport(record, source = "historical") {
  const lines = ["Baseline " + record.active, "Candidate " + record.candidate];
  if (record.compositions) {
    for (const [arm, comp] of Object.entries(record.compositions)) {
      lines.push("", arm + " package " + comp.bundle, ...comp.bundled.map(r => r.id + " " + (r.enabled ? "On " : "Off ") + (r.effectiveDigest ?? r.version) + (Object.hasOwn(r,"override") ? " local override" : "")),
        "Ordered user modules", ...comp.users.map(r => r.id + " " + r.version), "Upstream scope: " + (comp.packageEvidence?.scope ?? "No matching evidence."));
      if (comp.packageEvidence) lines.push(comp.packageEvidence.url);
    }
    lines.push("", "Local composition comparison");
  }
  if (record.results) {
    lines.push(record.suite ?? "Case suite", "Samples per case: " + record.sampleCount);
    const scored = record.results.filter(row => ["Improved","Regressed","Tied"].includes(caseOutcome(row,record.sampleCount)));
    lines.push(scored.length + " scored / " + (record.inputs?.length ?? record.results.length) + " total");
    for (const row of record.results) {
      const frozen = record.scope === "complete sessions" ? record.inputs?.find(input => input.plan.id === row.id)?.plan : null;
      lines.push("", row.id + " / " + caseOutcome(row,record.sampleCount), "Model: " + (row.config?.model ?? frozen?.model ?? record.model ?? "unavailable"),
        ...(row.rubric ? ["Required: " + row.rubric.required.join(", "), "Forbidden: " + row.rubric.forbidden.join(", ")] : []));
      if (row.source) lines.push("Session: " + row.session, "Expectation source: " + row.source);
      if (frozen) lines.push("Starting checkpoint: "+frozen.start.head);
      if (row.expected) lines.push("Expected: " + (typeof row.expected === "string" ? row.expected : JSON.stringify(row.expected,null,2)));
      if (row.input) lines.push("Input", JSON.stringify(row.input, null, 2));
      if (row.counterexample) lines.push("Counterexample: " + row.counterexample);
      if (row.error) lines.push(row.error);
      for (const [index, sample] of row.samples.entries()) {
        lines.push("Sample " + (index + 1));
        for (const arm of ["baseline", "candidate"]) {
          const result = sample[arm];
          lines.push(arm + " / " + (result?.status ?? "incomplete"), result?.text ?? "");
          if (result?.checks) lines.push("File checks",JSON.stringify(result.checks,null,2),"Changes",JSON.stringify(result.diff,null,2));
        }
      }
    }
  } else if (record.baselineOutput && record.candidateOutput) {
    const comparison = replyComparison(record,source);
    if (record.entry) lines.push("Fork entry: "+record.entry+" · Turn "+record.turn);
    else if (record.sourceEntry) lines.push("User entry: "+record.sourceEntry);
    lines.push("Replay scope: "+(record.scope ?? "Captured response only"));
    lines.push("Model: " + record.provider + "/" + record.model, "Samples per revision: 1",
      "Source session: " + (record.session ?? "Unavailable"),"Captured request: " + (record.caseId ?? "Unavailable"),
      "Request", JSON.stringify(record.input, null, 2), "Historical reply",comparison.historical,
      ...comparison.calls.map(call=>JSON.stringify(call)), "Baseline rerun",comparison.baseline,"Candidate rerun",comparison.candidate,
      source === "historical" ? "Historical reply / Candidate rerun" : "Baseline rerun / Candidate rerun",comparison.difference);
    if (record.requiresTurnReplay) lines.push("Tool requested; response comparison incomplete.");
  }
  if (record.rubric) lines.push("", "Rubric", record.rubric);
  if (record.judgment) lines.push("", "Judgment", record.judgment);
  return lines.join("\n");
}
export function caseOutcome(row, count) {
  if (row.status === "unsupported") return "Unsupported";
  if (row.status !== "scored" || row.samples.length !== count || row.samples.some(s =>
    [s.baseline,s.candidate].some(a=>!["pass","fail"].includes(a?.status)))) return "Incomplete";
  const change = row.samples.reduce((sum,s)=>sum + Number(s.candidate.status === "pass") - Number(s.baseline.status === "pass"),0);
  return change > 0 ? "Improved" : change < 0 ? "Regressed" : "Tied";
}
