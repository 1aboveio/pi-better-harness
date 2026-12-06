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
  for (const [label, value] of fields) {
    const detail = element("dd"); detail.append(value || "Unavailable"); facts.append(element("dt", label), detail);
  }
  panel.append(element("h2", review.reason || "Supervisor review"), facts);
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

export function mountSupervisor({request, loadList, content, actions, status}) {
  const params = new URLSearchParams(location.search);
  const id = params.get("review"), session = params.get("sessionId");
  let reviews = new Map(), nextCursor;
  const refresh = button("Refresh", () => load());
  refresh.prepend(icon("refresh-cw")); actions.replaceChildren(refresh);
  const back = link(id ? "Back to Supervisor" : "View all reviews", "/supervisor");
  back.className = "detail-back";
  if (id || session) content.before(back);

  function drawList() {
    const panel = element("section", undefined, "panel supervisor-list");
    const list = element("ul", undefined, "supervisor-rows");
    list.setAttribute("aria-label", "Supervisor reviews");
    for (const review of reviews.values()) {
      if (session && session !== review.sessionId) continue;
      const row = element("li");
      const headline = element("div", undefined, "supervisor-row-head");
      const decision = element("span", state(review.decision, review.kind === "missed-trigger" ? "Missed trigger" : "Unavailable"), "pill");
      decision.classList.toggle("attention", review.decision === "pending");
      headline.append(link(review.reason || "Open review", reviewHref(review.id)), decision);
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
