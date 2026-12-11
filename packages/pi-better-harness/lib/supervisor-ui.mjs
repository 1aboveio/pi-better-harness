import { icon } from "/console-shell.mjs";

const timingOptions = [["too_early", "Too early"], ["right_time", "Right time"], ["too_late", "Too late"], ["unnecessary", "Unnecessary"]];
const adviceOptions = [["use_as_written", "Use as written"], ["edit", "Edit"], ["reject", "Reject"]];

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function link(label, href) {
  const node = element("a", label);
  node.href = href;
  return node;
}

function button(label, handler, primary = false) {
  const node = element("button", label, primary ? "primary" : undefined);
  node.type = "button";
  node.onclick = handler;
  return node;
}

function instant(value, fallback = "Unavailable") {
  const date = new Date(value ?? NaN);
  if (!Number.isFinite(date.getTime())) return element("span", fallback);
  const time = element("time", date.toLocaleString([], {dateStyle:"medium", timeStyle:"short"}));
  time.dateTime = date.toISOString();
  return time;
}

function state(value, fallback) {
  if (typeof value !== "string" || !value) return fallback;
  return value[0].toUpperCase() + value.slice(1).replace(/[_-]/g, " ");
}

export const reviewHref = id => "/supervisor?" + new URLSearchParams({review:id});
export const historyHref = id => "/supervisor?" + new URLSearchParams({sessionId:id});
const eventsHref = ({sessionId, workspace, eventId}) => "/supervisor/events?" + new URLSearchParams({sessionId, workspace, eventId});
const sessionHref = id => "/sessions/" + encodeURIComponent(id);

function ratings(review, save) {
  const form = element("fieldset", undefined, "supervisor-ratings");
  form.append(element("legend", "Feedback"));
  const fields = new Map();
  for (const [key, label, options] of [["timing", "Timing", timingOptions], ["advice", "Advice", adviceOptions]]) {
    const input = element("select"), field = element("label", label);
    input.append(...[["", "Unrated"], ...options].map(([value, text]) => new Option(text, value)));
    const current = review[key] ?? "";
    if (![...input.options].some(option => option.value === current)) input.append(new Option(state(current, "Unavailable"), current));
    input.value = current;
    fields.set(key, input);
    field.append(input); form.append(field);
  }
  function changes() {
    return Object.fromEntries([...fields].flatMap(([key, input]) => input.value === (review[key] ?? "") ? [] : [[key, input.value || null]]));
  }
  const submit = button("Save feedback", () => save("rate", changes(), "Feedback saved."));
  submit.disabled = true;
  form.onchange = () => { submit.disabled = !Object.keys(changes()).length; };
  form.append(submit);
  return form;
}

function confirmation({message, label, cancel, submit, draft}) {
  const form = element("fieldset", undefined, "supervisor-confirmation");
  form.append(element("legend", message));
  let input;
  if (draft !== undefined) {
    const field = element("label", "Steering message");
    input = element("textarea"); input.rows = 6; input.value = draft;
    field.append(input); form.append(field);
  }
  const actions = element("div", undefined, "actions");
  const confirm = button(label, () => submit(input?.value), true);
  if (input) {
    input.oninput = () => { confirm.disabled = !input.value.trim(); };
    input.oninput();
  }
  const back = button("Cancel", cancel);
  actions.append(confirm, back); form.append(actions);
  return {form, focus: () => (input || back).focus()};
}

function recordValue(value) {
  if (typeof value === "string") {
    if (/^https?:\/\/\S+$/i.test(value) && URL.canParse(value)) {
      const anchor = link(value, value);
      anchor.target = "_blank";
      anchor.rel = "noopener noreferrer";
      return anchor;
    }
    return element("span", value);
  }
  if (Array.isArray(value)) {
    const list = element("ul");
    for (const item of value) {
      const line = element("li"); line.append(recordValue(item)); list.append(line);
    }
    return list;
  }
  if (value && typeof value === "object") {
    const list = element("dl", undefined, "metadata");
    for (const [key, item] of Object.entries(value)) {
      const detail = element("dd"); detail.append(recordValue(item)); list.append(element("dt", key), detail);
    }
    return list;
  }
  return element("span", value == null ? "Unavailable" : String(value));
}

function appendRecord(panel, title, value, collapsible = false) {
  if (value == null || value === "" || (Array.isArray(value) && !value.length)) return;
  const section = element(collapsible ? "details" : "section", undefined, "supervisor-record");
  section.append(element(collapsible ? "summary" : "h3", title), recordValue(value));
  panel.append(section);
}

function reviewDetail(review, request, refresh, refreshButton, status) {
  const panel = element("article", undefined, "panel inspector supervisor-detail");
  const recipient = review.sessionId;
  const facts = element("dl", undefined, "metadata");
  const fields = [
    ["Workspace", review.workspace], ["Repository", review.repo],
    ["Intended recipient", recipient ? link(recipient, sessionHref(recipient)) : "Unavailable"],
    ["Triggered", instant(review.triggeredAt)], ["Decision", state(review.decision, review.kind === "missed-trigger" ? "Missed trigger" : "Unavailable")],
    ["Delivery", state(review.delivery, "No delivery recorded")],
    ["Read", review.readAt == null ? "Unread" : instant(review.readAt)]
  ];
  if (review.handoff) fields.push(
    ["Handoff", state(review.handoff)], ["Transcript", state(review.transcript)], ["Model request inclusion", state(review.modelInclusion)],
  );
  for (const [label, value] of fields) {
    const detail = element("dd"); detail.append(value || "Unavailable"); facts.append(element("dt", label), detail);
  }
  panel.append(element("h2", review.reason || "Supervisor review"), facts);
  if (review.eventId) panel.append(link("View source event", eventsHref(review)));
  appendRecord(panel, "Original draft", review.draft);
  appendRecord(panel, "Approved text", review.approvedText);
  appendRecord(panel, "Expected verification", review.expected);
  appendRecord(panel, "Evidence snapshot", review.evidence, true);

  let locked = false;
  const decision = element("div", undefined, "actions supervisor-decisions");
  const feedback = ratings(review, save);
  const confirmSlot = element("div");
  async function save(op, fields, message) {
    if (locked) return;
    locked = true;
    refreshButton.disabled = true;
    feedback.disabled = true;
    confirmSlot.querySelector("fieldset")?.setAttribute("disabled", "");
    status.textContent = "Saving…";
    try {
      const updated = await request(op, {id:review.id, expectedRevision:review.revision, ...fields});
      if (op === "confirm" && updated?.decision === "stale") message = "The Outcome or evidence changed. The review is stale.";
    } catch (error) {
      status.textContent = error.message + " Refresh the review to check its current status.";
      return;
    } finally { refreshButton.disabled = false; }
    await refresh(message);
  }

  function ask(op, source, edited = false) {
    decision.hidden = true;
    feedback.disabled = true;
    const sending = op === "confirm";
    const confirm = confirmation({
      message: sending ? "Send steering to " + recipient + "?" : "Dismiss this review?",
      label: sending ? "Send to session" : "Dismiss review",
      draft: edited ? review.draft : undefined,
      cancel() { confirmSlot.replaceChildren(); decision.hidden = false; feedback.disabled = false; source.focus(); },
      submit(text) {
        const fields = sending ? {evidenceRevision:review.evidenceRevision} : {};
        if (edited) fields.editedText = text;
        save(op, fields, sending ? "Confirmation recorded." : "Review dismissed.");
      }
    });
    confirmSlot.append(confirm.form); confirm.focus();
  }

  if (review.decision === "pending" && review.revision != null) {
    const confirm = button("Confirm & send", () => ask("confirm", confirm), true);
    const edit = button("Edit & send", () => ask("confirm", edit, true));
    confirm.disabled = edit.disabled = !recipient || review.delivery === "stale" || review.evidenceRevision == null || typeof review.draft !== "string" || !review.draft.trim();
    const dismiss = button("Dismiss", () => ask("dismiss", dismiss));
    decision.append(confirm, edit, dismiss);
    panel.append(decision, confirmSlot);
  }
  appendRecord(panel, "Recipient receipt", review.receipt, true);
  appendRecord(panel, "Delivery attempts", review.attempts, true);
  feedback.disabled = review.revision == null;
  panel.append(feedback);
  return panel;
}

function authorizationRow(record, request, reload, status) {
  const row = element("li");
  const details = element("details");
  details.append(element("summary", `Authorize an operation · ${record.scope.operation}`, "supervisor-event-heading"));
  const fields = element("dl", undefined, "metadata");
  for (const [label, value] of Object.entries({
    "Trusted workspace": record.workspace, "Affected owners": record.owners.join(", "),
    "Operation": record.scope.operation, "Host": record.scope.host, "Resource": record.scope.resource,
    "Side effect": record.scope.effect, "Reference": record.scope.reference,
    "Decision expires": instant(record.expires), "Answer valid for": `${record.durationMinutes} minutes`,
  })) {
    const field = element("dd");
    field.append(value);
    fields.append(element("dt", label), field);
  }
  const controls = element("fieldset", undefined, "actions supervisor-action-controls");
  const decide = answer => async () => {
    controls.disabled = true;
    try {
      await request("authorization-answer", {requestId:record.id, answer});
      await reload(answer === "approved" ? "Operation authorized." : "Operation denied.");
    } catch (error) {
      status.textContent = error.message;
      controls.disabled = false;
    }
  };
  controls.append(button("Authorize exact operation", decide("approved"), true), button("Deny operation", decide("denied")));
  details.append(fields, controls);
  row.append(details);
  return row;
}

export function mountSupervisor({request, loadList, content, actions, status}) {
  const params = new URLSearchParams(location.search);
  const id = params.get("review"), session = params.get("sessionId");
  let reviews = new Map(), nextCursor, authorizations = [];
  const refresh = button("Refresh", () => load());
  refresh.prepend(icon("refresh-cw")); actions.replaceChildren(refresh);
  const back = link(id ? "Back to Pending" : "View all reviews", id ? "/supervisor/pending" : "/supervisor");
  back.className = "detail-back";
  if (id || session) content.before(back);

  function drawList() {
    const panel = element("section", undefined, "panel supervisor-list");
    const list = element("ul", undefined, "supervisor-rows");
    list.setAttribute("aria-label", authorizations.length ? "Supervisor decisions" : "Supervisor reviews");
    for (const record of authorizations) list.append(authorizationRow(record, request, load, status));
    for (const review of reviews.values()) {
      if (session && session !== review.sessionId) continue;
      const row = element("li");
      const headline = element("div", undefined, "supervisor-row-head");
      const decision = element("span", state(review.decision, review.kind === "missed-trigger" ? "Missed trigger" : "Unavailable"), "pill");
      decision.classList.toggle("attention", review.decision === "pending");
      headline.append(link(review.decision === "pending" ? `Send steering · ${review.reason || "Open review"}` : review.reason || "Open review", reviewHref(review.id)), decision);
      const meta = element("div", undefined, "supervisor-row-meta");
      if (review.workspace) meta.append(element("span", review.workspace));
      if (review.repo && review.repo !== review.workspace) meta.append(element("span", review.repo));
      if (review.sessionId) meta.append(link(review.sessionId, sessionHref(review.sessionId)));
      meta.append(instant(review.triggeredAt));
      row.append(headline, meta, element("p", `${review.readAt == null ? "Unread" : "Read"} · ${state(review.delivery, "No delivery recorded")}`, "supervisor-row-meta"));
      list.append(row);
    }
    if (list.childElementCount) panel.append(list);
    else panel.append(element("p", session && nextCursor ? "No reviews for this session on the loaded pages." : session ? "No reviews for this session." : "No Supervisor reviews.", "empty"));
    if (nextCursor) {
      const footer = element("div", undefined, "panel-foot");
      footer.append(button("Load more", event => load("", nextCursor, event.currentTarget)));
      panel.append(footer);
    }
    content.replaceChildren(panel);
  }

  async function load(message = "", cursor, more) {
    if (refresh.disabled) return;
    refresh.disabled = true;
    if (more) more.disabled = true;
    status.textContent = message || "Loading Supervisor reviews…";
    if (!cursor) content.replaceChildren();
    try {
      if (id) {
        const [review] = await Promise.all([request("open", {id}), loadList().catch(() => {})]);
        const panel = reviewDetail(review, request, load, refresh, status);
        content.replaceChildren(panel);
        if (message) { panel.tabIndex = -1; panel.focus(); }
      } else {
        const result = await loadList(cursor);
        if (!cursor) reviews = new Map();
        authorizations = result.authorizations ?? [];
        for (const review of result.reviews) reviews.set(review.id, review);
        nextCursor = result.nextCursor;
        drawList();
        if (more) { content.tabIndex = -1; content.focus(); }
      }
      status.textContent = message;
    } catch (error) {
      status.textContent = [message, error.message].filter(Boolean).join(" ");
    } finally {
      refresh.disabled = false;
      if (more) more.disabled = false;
    }
  }

  load();
  addEventListener("pageshow", event => { if (event.persisted) load(); });
}

export function observeSupervisorSession(info, request, loadList) {
  const section = element("section", undefined, "supervisor-session");
  info.append(section);
  let currentSession, currentEvent;
  let action;
  const reporting = new Set(), reported = new Set();

  return (sessionId, event) => {
    // The host supplies this event. Session leaf IDs and frame timestamps alone do not verify an event.
    const valid = sessionId && event && (event.sessionId === undefined || event.sessionId === sessionId) &&
      typeof event.branchAnchor === "string" && event.branchAnchor.trim() &&
      typeof event.eventId === "string" && event.eventId.trim() &&
      typeof event.at === "string" && Number.isFinite(Date.parse(event.at));
    const key = valid ? JSON.stringify([sessionId, event.branchAnchor, event.eventId, event.at]) : undefined;
    if (sessionId !== currentSession) {
      currentSession = sessionId;
      currentEvent = undefined;
      section.replaceChildren();
      action = undefined;
      if (sessionId) {
        action = element("div");
        section.append(link("Supervisor history", historyHref(sessionId)), action);
      }
    }
    if (key === currentEvent) return;
    currentEvent = key;
    action?.replaceChildren();
    if (!key) return;
    if (reported.has(key)) { action.append(element("p", "Missed trigger recorded.")); return; }
    const {branchAnchor, eventId, at} = event;
    const target = element("p", "Event " + eventId + " · "); target.append(instant(at));
    const status = element("p"); status.setAttribute("role", "status");
    const start = button("Should have notified here", () => {
      start.hidden = true;
      const confirm = confirmation({
        message: "Record a missed trigger for this event?",
        label: "Record missed trigger",
        cancel() { confirm.form.remove(); start.hidden = false; start.focus(); },
        async submit() {
          if (reporting.has(key) || reported.has(key)) return;
          confirm.form.disabled = true;
          reporting.add(key);
          try {
            await request("missed", {sessionId, branchAnchor, eventId, at});
            reported.add(key);
            confirm.form.remove(); start.remove();
            status.textContent = "Missed trigger recorded.";
            loadList().catch(() => {});
          } catch (error) {
            status.textContent = error.message;
            confirm.form.disabled = false;
          } finally { reporting.delete(key); }
        }
      });
      action.append(confirm.form); confirm.focus();
    });
    action.append(target, start, status);
  };
}

function ownerActions(request, panel, status) {
  let version = 0;
  let timers = [];

  return async function load(scope) {
    const current = ++version;
    for (const timer of timers) clearTimeout(timer);
    timers = [];
    panel.replaceChildren();
    panel.hidden = !scope.workspace || !scope.sessionId;
    if (panel.hidden) return;
    const owner = {workspace:scope.workspace, sessionId:scope.sessionId};
    const recovery = element("div"), progress = element("div");
    panel.append(recovery, progress);
    async function show(list, op, title, draw) {
      list.append(element("h2", title));
      const pending = element("p", "Loading…");
      list.append(pending);
      try {
        const data = await request(op, owner);
        if (version !== current) return;
        pending.remove();
        draw(list, data);
      } catch (error) {
        pending.textContent = error.message;
      }
    }
    function form(label, type, action, options, submit) {
      const form = element("form", undefined, "supervisor-owner-form");
      const controls = element("fieldset", undefined, "supervisor-action-controls"), field = element("label", label), input = element("input");
      input.type = type;
      input.required = true;
      Object.assign(input, options);
      field.append(input);
      const save = element("button", action, "primary");
      controls.append(field, save);
      form.append(controls);
      form.onsubmit = async event => {
        event.preventDefault();
        controls.disabled = true;
        try {
          status.textContent = await submit(input.value);
          if (version === current) void load(scope);
        } catch (error) {
          status.textContent = error.message;
          controls.disabled = false;
        }
      };
      return form;
    }
    await Promise.all([
      show(recovery, "recovery-list", "Recovery commitments", (list, data) => {
        if (!data.commitments.length) list.append(element("p", data.available ? "No recorded recovery commitments." : "Recovery history unavailable."));
        for (const item of data.commitments) {
          const section = element("details", undefined, "supervisor-record");
          section.append(element("summary", `${state(item.status)} · ${item.action}`), element("p", item.verification));
          for (const update of item.history) {
            const text = element("p", `${state(update.status)} · `);
            text.append(instant(update.at));
            if (update.observed) text.append(` · ${update.observed}`);
            if (update.evidence) text.append(` · Tool result ${update.evidence}`);
            section.append(text);
          }
          if (item.reminder) {
            const date = instant(item.reminder.due), reminder = element("p");
            const draw = label => reminder.replaceChildren(label, " · ", date);
            draw({scheduled:"Reminder scheduled", due:"Recovery reminder due", retired:"Reminder retired"}[item.reminder.status]);
            if (item.reminder.status === "scheduled") timers.push(setTimeout(() => void load(scope), Math.max(0, item.reminder.due - Date.now())));
            if (item.reminder.status === "due") section.open = true;
            section.append(reminder);
          }
          if (item.canRemind) section.append(form("Remind in minutes", "number", "Schedule reminder", {min:1, max:1440, value:30}, async minutes => {
            await request("recovery-remind", {...owner, commitmentId:item.id, commitmentEntry:item.entry, minutes:Number(minutes)});
            return "Recovery reminder scheduled.";
          }));
          list.append(section);
        }
      }),
      show(progress, "progress-open", "Record verified PR progress", (list, item) => {
        if (!item) { list.append(element("p", "No tracked PR head bound to this owner’s active Outcome.")); return; }
        const fields = element("dl", undefined, "metadata");
        for (const [label, value] of Object.entries({Owner:item.sessionId, "Bound PR":`${item.target.repository}#${item.target.pullRequest}`,
          "Full head SHA":item.head, "Outcome criterion":item.criterion})) fields.append(element("dt", label), element("dd", value));
        list.append(fields);
        if (item.verified) appendRecord(list, "Verified PR progress", {Evidence:item.verified.evidenceUrl, "Verified at":new Date(item.verified.verifiedAtMs).toISOString()});
        list.append(form("Evidence link", "url", "Record verified progress", {maxLength:1024}, async evidenceUrl => {
          const result = await request("progress-record", {...owner, head:item.head, binding:item.scope, evidenceUrl});
          return result.status === "duplicate" ? "This verification was already recorded." : "Verified PR progress recorded.";
        }));
      }),
    ]);
  };
}

export function mountSupervisorEvents({request, content, actions, status}) {
  const params = new URLSearchParams(location.search);
  let subjectId = params.get("subjectId");
  const filters = element("form", undefined, "supervisor-filters");
  const fields = new Map();
  for (const [key, label, choices] of [["workspace", "Workspace"], ["sessionId", "Session"],
    ["trigger", "Trigger", [["", "All triggers"], ["healthy-wait", "Healthy wait"], ["repeated-read", "Repeated read"],
      ["commit-change", "Commit change"], ["tool-outcome", "Tool outcome"], ["no-progress", "No progress"], ["blocker-handoff", "Blocker handoff"],
      ["scope-review", "Scope review"], ["commitment-followup", "Commitment follow-up"], ["outcome-recovery", "Outcome recovery"]]],
    ["result", "Gate result", [["", "All results"], ["skip", "Skip"], ["review", "Review"], ["suppressed", "Suppressed"], ["failure", "Failure"]]]]) {
    const field = element("label", label), input = element(choices ? "select" : "input");
    if (choices) input.append(...choices.map(([value, text]) => new Option(text, value)));
    input.value = params.get(key) || "";
    fields.set(key, input);
    field.append(input); filters.append(field);
  }
  const apply = element("button", "Apply filters", "primary");
  filters.append(apply);
  const coverage = element("p", "Checking observation coverage…", "supervisor-coverage");
  coverage.setAttribute("role", "status");
  const panel = element("section", undefined, "panel supervisor-list");
  const empty = element("p", "No saved events match these filters.", "empty");
  empty.hidden = true;
  const list = element("ul", undefined, "supervisor-rows");
  list.setAttribute("aria-label", "Supervisor events");
  const footer = element("div", undefined, "panel-foot");
  const more = button("Load older events", () => load("older"));
  footer.append(more); footer.hidden = true;
  panel.append(empty, list, footer);
  const ownerPanel = element("section", undefined, "panel supervisor-owner-actions");
  const observation = element("div", undefined, "supervisor-subject-observation");
  const loadOwner = ownerActions(request, ownerPanel, status);
  const metrics = element("div");
  content.replaceChildren(filters, coverage, observation, ownerPanel, metrics, panel);
  const refresh = button("Refresh", () => {
    if (subjectId) return load("refresh");
    void loadOwner(scope);
    return load("live");
  });
  const measure = button("Pilot metrics", async () => {
    if (!scope.workspace || !scope.sessionId) { status.textContent = "Select a workspace and session."; return; }
    const version = generation, through = Date.now();
    try {
      const report = await request("pilot-metrics", { workspace: scope.workspace, sessionId: scope.sessionId, from: through - 7 * 86400000, through });
      if (version !== generation) return;
      metrics.replaceChildren();
      const ratio = (count, total) => `${count} / ${total}`;
      appendRecord(metrics, "Journaled events · last 7 days", {
        "False interruptions / timing-rated deliveries": ratio(report.falseInterruptions.count, report.falseInterruptions.ratedDeliveries),
        "Timing unrated": report.falseInterruptions.unratedDeliveries,
        "Edited suggestions / confirmations": ratio(report.editedSuggestions.count, report.editedSuggestions.confirmations),
        "Repeated suggestions after failure / recovery diagnoses": ratio(report.repeatedSuggestionsAfterFailure.count, report.repeatedSuggestionsAfterFailure.recoveryDiagnoses),
        "Missed reports / recorded observations": ratio(report.missedReports.count, report.missedReports.observations),
        "Unobserved problems": "Unknown",
        "Evidenced recoveries / deliveries": ratio(report.evidencedRecoveries.count, report.evidencedRecoveries.deliveries),
        "Behavior unknown": report.behavior.unknown,
        "Managed attempt elapsed time": `${report.investigationCost.managedElapsedMs} ms across ${ratio(report.investigationCost.timedManagedAttempts, report.investigationCost.managedAttempts)} attempts`,
        "Owner analysis elapsed time": `${report.investigationCost.ownerAnalysisElapsedMs} ms across ${report.investigationCost.timedOwnerAnalyses} timed analyses`,
        "Foreground deliveries": report.foregroundImpact.deliveredMessages, "Added foreground latency": "Unknown",
      });
    } catch (error) { if (version === generation) status.textContent = error.message; }
  });
  refresh.prepend(icon("refresh-cw")); actions.replaceChildren(refresh, measure);

  let scope = values(), after, before, busy = false, timer, generation = 0;
  const rows = new Map();
  function values() {
    return Object.fromEntries([...fields].flatMap(([key, input]) => input.value.trim() ? [[key, input.value.trim()]] : []));
  }
  function put(row) {
    const cached = rows.get(row.id);
    const snapshot = JSON.stringify(row);
    if (cached?.snapshot === snapshot) return;
    const item = cached?.item ?? element("li");
    const details = element("details", undefined, "supervisor-event");
    const selection = {workspace:row.workspace, sessionId:row.sessionId, eventId:row.id};
    const scoped = {...selection, subjectId:row.subjectId, eventBranch:row.branch};
    details.open = cached?.item.firstChild.open ?? params.get("eventId") === row.id;
    const label = row.trigger === "healthy-wait" ? "Healthy wait" : state(row.trigger, "Observation");
    const heading = element("summary", label, "supervisor-event-heading");
    heading.append(element("span", `${row.gate.source} ${state(row.gate.result)}`, "pill"), instant(row.at));
    details.append(heading, element("p", row.gate.reason));
    const experimentSource = new URLSearchParams({target:"supervisor", kind:"profile", sessionId:row.sessionId, eventId:row.id});
    if (row.targetLog?.branchId) experimentSource.set("branchId", row.targetLog.branchId);
    if (row.targetLog?.entryId) experimentSource.set("entryId", row.targetLog.entryId);
    const experimentActions = element("div", undefined, "actions");
    experimentActions.append(link("Replay event", "/experiments/replay?" + experimentSource),
      link("Add to dataset", "/experiments/datasets?" + experimentSource));
    details.append(experimentActions);
    if (row.gate.mode) appendRecord(details, "Gate", {
      Mode: row.gate.mode,
      ...(row.gate.failure && { [row.gate.mode === "Auto" ? "Fallback reason" : "Classifier failure"]: row.gate.failure }),
      ...(row.gate.circuit && { "Classifier circuit at decision": row.gate.circuit.state === "open" ? `Open until ${new Date(row.gate.circuit.until).toLocaleString()}` : "Closed" }),
    });
    appendRecord(details, "Scope", { Workspace: row.workspace, Session: row.sessionId, Branch: row.branch,
      [row.outcomeRevision?.startsWith("subject-v1:") ? "Scope revision" : "Outcome revision"]: row.outcomeRevision });
    appendRecord(details, "Evidence", row.evidence);
    appendRecord(details, "Timing", row.timing);
    for (const [label, check] of [["Investigation request", row.work], ["Next check", row.nextCheck]]) {
      if (!check) continue;
      const status = check.status === "queued" ? check.due <= Date.now() ? "Due" : "Scheduled" : state(check.status);
      appendRecord(details, label, { Reason: check.reason, Question: check.question,
        Due: new Date(check.due).toLocaleString(), Status: status, Detail: check.detail });
    }
    appendRecord(details, "Diagnosis", row.requested ? "Review requested" : row.diagnosis ?? (row.gate.result === "review" ? "Awaiting diagnosis" : "No diagnosis requested"));
    if (row.investigation) {
      const { runId, attemptId, status, decision, evidence } = row.investigation;
      appendRecord(details, "Investigation run", { ID: runId, Attempt: attemptId, Status: state(status) });
      if (decision) appendRecord(details, "Investigation decision", { Disposition: state(decision.disposition), Summary: decision.summary,
        "Intervention type": decision.steering?.intervention, "Expected result": decision.steering?.expectedResult,
        Verification: decision.steering?.verification, "Suggested next check": decision.followUp?.question,
        "Reason for next check": decision.followUp?.reason });
      if (evidence?.length) {
        const references = element("details", undefined, "supervisor-record");
        references.append(element("summary", "Investigation evidence"));
        for (const ref of evidence) {
          const result = element("div");
          const open = button(`Inspect evidence: ${ref.target}`, async () => {
            open.disabled = true;
            try {
              const source = await request("event-evidence", {...scoped, evidenceId:ref.id});
              result.replaceChildren();
              appendRecord(result, "Evidence provenance", { Source: source.source, Target: source.target, Reference: source.id,
                Run: source.runId, Attempt: source.attemptId, "Tool call": source.toolCallId,
                "Scope revision": source.scopeRevision, "Evidence revision": source.evidenceRevision });
              appendRecord(result, source.availability === "retained" ? source.truncated ? "Retained excerpt (truncated)" : "Retained excerpt" : "Evidence unavailable",
                source.excerpt ?? source.reason);
            } catch (error) {
              result.textContent = error.message;
              open.disabled = false;
            }
          });
          references.append(open, result);
        }
        details.append(references);
      }
    }
    appendRecord(details, "Human disposition", state(row.disposition, "No decision recorded"));
    if (row.remedy) appendRecord(details, "Proposed remedy", { Advice: row.remedy.originalText, Verification: row.remedy.verification });
    if (row.feedback?.timing || row.feedback?.advice) appendRecord(details, "Operator feedback", row.feedback);
    if (row.delivery) appendRecord(details, "Delivery", { Status: row.delivery.status === "pending" ? "Confirmed · awaiting recipient receipt" : state(row.delivery.status), ID: row.delivery.id,
      "Approved text": row.delivery.approvedText, Attempts: row.delivery.attempts,
      ...(row.delivery.receipt && { "Recipient receipt": row.delivery.receipt }) });
    if (row.trigger === "blocker-handoff" && row.delivery?.receipt) appendRecord(details, "Recovery", row.progress ?
      { Status: "Verified next step", "Tool result entry": row.progress.entryId } : "Awaiting observed progress");
    if (row.effect) {
      appendRecord(details, "Effect", { Behavior: state(row.effect.behavior), Verification: state(row.effect.verification),
        Attribution: state(row.effect.attribution), "Operator observation": row.effect.operatorFeedback?.evidence });
      if (subjectId) {
        const form = element("form");
        const behaviorLabel = element("label", "Observed behavior"), behavior = element("select");
        behavior.name = "behavior";
        behavior.append(new Option("Unknown", "unknown"), new Option("Changed", "observed"), new Option("Unchanged", "unchanged"));
        behavior.value = row.effect.operatorFeedback?.behavior ?? "unknown";
        behaviorLabel.append(behavior);
        const evidenceLabel = element("label", "Observation evidence"), evidence = element("input");
        evidence.maxLength = 500;
        evidence.value = row.effect.operatorFeedback?.evidence ?? "";
        evidenceLabel.append(evidence);
        const save = element("button", "Save observation");
        form.append(behaviorLabel, evidenceLabel, save);
        form.addEventListener("submit", async event => {
          event.preventDefault();
          const version = generation;
          save.disabled = true;
          try {
            const updated = await request("event-effect", { ...scoped, behavior: behavior.value, effectEvidence: evidence.value.trim() || undefined });
            if (version === generation) { put(updated); status.textContent = "Observation saved."; }
          } catch (error) { if (version === generation) { status.textContent = error.message; save.disabled = false; } }
        });
        details.append(form);
      }
    }
    appendRecord(details, "Record IDs", { Event: row.id, Decision: row.decisionId, ...(row.reviewId && { Review: row.reviewId }) }, true);
    const controls = element("div", undefined, "actions");
    if (!scope.sessionId || !scope.workspace) controls.append(link("Open owner Events", eventsHref(selection)));
    const historyLink = eventsHref(selection) + "&" + new URLSearchParams({subjectId:row.subjectId, eventBranch:row.branch});
    if (row.subjectId && row.subjectId !== "none" && !subjectId) controls.append(link("Open subject history", historyLink));
    if (subjectId) {
      if (params.get("eventId") !== row.id) controls.append(link("Inspect saved event", historyLink));
      const remedies = element("div");
      const open = button("Inspect recovery commitments", async () => {
        open.disabled = true;
        try {
          const data = await request("event-recovery", scoped);
          appendRecord(remedies, "Recovery commitments", data.commitments.length ? data.commitments.map(({ action, verification, history }) => ({
            Action: action, Verification: verification, History: history.map(update => ({ Status: state(update.status), Observation: update.observed, "Tool result": update.evidence })),
          })) : data.available ? "No recorded recovery commitments." : "Recovery history unavailable for this branch.");
        } catch (error) {
          remedies.textContent = error.message;
          open.disabled = false;
        }
      });
      controls.append(open);
      details.append(remedies);
    }
    const invoke = (op, message) => async event => {
      const version = generation;
      const control = event.currentTarget;
      control.disabled = true;
      try {
        const updated = await request(op, subjectId ? scoped : selection);
        if (version !== generation) return;
        put(updated);
        status.textContent = message;
      } catch (error) {
        if (version !== generation) return;
        status.textContent = error.message;
        control.disabled = false;
      }
    };
    if (row.reviewId) controls.append(link("Open steering review", reviewHref(row.reviewId)));
    else if (!row.requested && !["blocker-handoff", "scope-review", "commitment-followup", "outcome-recovery"].includes(row.trigger) && !row.work) controls.append(button("Request review", invoke("event-review", "Scoped review requested.")));
    if (row.missedId) controls.append(link("View missed-trigger report", reviewHref(row.missedId)));
    else controls.append(button("Report missed trigger", invoke("event-missed", "Missed trigger recorded.")));
    details.append(controls);
    item.replaceChildren(details);
    if (!cached) {
      item.dataset.sequence = row.sequence;
      const next = [...list.children].find(child => Number(child.dataset.sequence) < row.sequence);
      list.insertBefore(item, next ?? null);
    }
    rows.set(row.id, {item, snapshot});
  }

  function schedule(delay = 3000) {
    clearTimeout(timer);
    if (!subjectId && !document.hidden) timer = setTimeout(() => load("live"), delay);
  }
  let subjectSnapshot;
  function showSubject(snapshot) {
    const value = JSON.stringify(snapshot);
    if (subjectSnapshot === value) return;
    subjectSnapshot = value;
    observation.replaceChildren();
    if (snapshot?.coverage !== "observed") return;
    const { subject, state: currentState, dependency, evidenceCursor, lastActivity, lastProgress } = snapshot;
    appendRecord(observation, "Current subject", {
      Instruction: subject.instruction || undefined, State: state(currentState),
      Dependency: dependency ? `${dependency.waitId} · generation ${dependency.generation}` : "None observed",
      "Last activity": lastActivity === null ? "Unknown" : new Date(lastActivity).toLocaleString(),
      "Last progress": lastProgress === null ? "Unknown" : new Date(lastProgress).toLocaleString(),
      "Evidence cursor": evidenceCursor,
    });
  }
  async function load(mode) {
    if (busy) return;
    busy = true;
    refresh.disabled = more.disabled = true;
    const version = generation;
    let retryDelay;
    try {
      if (subjectId) {
        if (mode === "live" && rows.size) return;
        const eventId = params.get("eventId"), eventBranch = params.get("eventBranch");
        const owner = {...scope, subjectId, ...(eventBranch && {eventBranch})};
        const [page, selected] = await Promise.all([
          request("event-history", {...owner, ...(mode === "older" && {cursor:before})}),
          mode !== "older" && eventId && eventBranch ? request("event-detail", {...owner, eventId}) : undefined,
        ]);
        if (version !== generation) return;
        if (mode === "refresh") { rows.clear(); list.replaceChildren(); }
        for (const row of page.events) {
          if (mode !== "older" || !rows.has(row.id)) put(row);
        }
        if (selected) put(selected);
        before = page.nextCursor;
        empty.hidden = rows.size > 0;
        footer.hidden = before === undefined;
        coverage.textContent = "Saved subject history";
        return;
      }
      const initial = mode !== "older" && after === undefined;
      const [page, selected] = await Promise.all([
        request("events", {...scope, ...(mode === "older" ? {cursor:before} : {includeSubject:true, ...(after !== undefined && {after})})}),
        initial && params.has("eventId") ? request("event-detail", {...scope, eventId:params.get("eventId")}).catch(error => {
          if (version === generation) status.textContent = error.message;
        }) : undefined,
      ]);
      if (version !== generation) return;
      if (mode !== "older") after = page.cursor;
      if (mode === "older" || page.nextCursor !== undefined) before = page.nextCursor;
      for (const row of page.events) put(row);
      if (selected && !rows.has(selected.id)) put(selected);
      coverage.textContent = page.coverage;
      if (mode !== "older") showSubject(page.subjectObservation);
      empty.hidden = rows.size > 0;
      footer.hidden = before === undefined;
      if (page.hasMore) retryDelay = 100;
    } catch (error) {
      if (version === generation) {
        coverage.textContent = subjectId ? `Subject history unavailable. ${error.message}` : "Events disconnected. Reconnecting from the last saved cursor.";
        showSubject(undefined);
      }
    } finally {
      busy = false;
      refresh.disabled = more.disabled = false;
      if (version !== generation) void load("live");
      else schedule(retryDelay);
    }
  }
  filters.onsubmit = event => {
    event.preventDefault();
    generation++;
    scope = values();
    subjectId = null;
    params.delete("eventId");
    history.replaceState(null, "", location.pathname + "?" + new URLSearchParams(scope));
    before = after = undefined;
    rows.clear(); list.replaceChildren(); metrics.replaceChildren(); footer.hidden = empty.hidden = true;
    showSubject(undefined);
    coverage.textContent = "Checking observation coverage…";
    status.textContent = "";
    void loadOwner(scope);
    void load("live");
  };
  addEventListener("pagehide", () => clearTimeout(timer));
  addEventListener("pageshow", event => { if (event.persisted) void load("live"); });
  document.addEventListener("visibilitychange", () => document.hidden ? clearTimeout(timer) : void load("live"));
  if (subjectId) ownerPanel.hidden = true;
  else void loadOwner(scope);
  void load("live");
}
