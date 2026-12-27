const actions = document.querySelector("#actions");
const explain = document.querySelector("#explain");
const cancel = document.querySelector("#cancel-reply");
const question = document.querySelector("#question");
const questionText = document.querySelector("#question-text");
const answerRow = document.querySelector("#answer-row");
const submit = question.querySelector("button");
const scope = document.querySelector("#action-scope");
const status = document.querySelector("#action-status");
const explanation = document.querySelector("#explanation");
const explainQuestion = document.querySelector("#explain-question");
const clearSelection = document.querySelector("#clear-selection");
const update = document.querySelector("#update-view");
const instruction = document.querySelector("#update-instruction");
const updateButton = update.querySelector("button");

export function resultActions(path, headers, signal, label, table, currentTarget) {
  let pending, questionId;
  let accepted = false;
  let nextRequest = 0;
  let ready = false;
  let visibleCount = 0;
  let registered;

  function controls() {
    explain.disabled = submit.disabled = !ready || !!pending || visibleCount === 0;
    updateButton.disabled = !ready || !!pending;
    clearSelection.disabled = !ready;
    cancel.hidden = pending?.action !== "explain" || !accepted;
  }

  function clear(message = "") {
    pending = undefined;
    accepted = false;
    status.textContent = message;
    explanation.textContent = "";
    explanation.hidden = true;
    controls();
  }

  const post = request => fetch(`${path}/action`, {
    method: "POST", credentials: "omit", signal, headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify(request),
  });

  async function start(action, args) {
    if (!ready || pending || (action !== "update" && !visibleCount) || signal.aborted) return;
    const request = { ...currentTarget(), component: "table", requestId: ++nextRequest, action, ...args };
    clear("Waiting for Pi…");
    pending = request;
    controls();
    try {
      const reply = await post(request);
      if (pending !== request) return;
      if (reply.status === 202) {
        accepted = true;
        controls();
        return;
      }
      if (reply.status === 204 || reply.status === 410) question.hidden = true;
      clear({ 204: "Answer submitted to Pi.", 410: "The question is no longer available.",
        423: "Pi is busy. Try again when the session is idle.",
        422: "Narrow the filter before asking for an explanation." }[reply.status] ?? "This action is no longer available.");
    } catch {
      if (pending === request && !signal.aborted) clear("Action unconfirmed.");
    }
  }

  explain.onclick = event => { if (event.isTrusted) void start("explain"); };
  question.onsubmit = event => {
    event.preventDefault();
    if (event.isTrusted && questionId && !question.hidden && answerRow.value !== "") {
      void start("answer", { questionId, row: Number(answerRow.value) });
    }
  };
  update.onsubmit = event => {
    event.preventDefault();
    if (event.isTrusted && instruction.value.trim()) void start("update", { instruction: instruction.value.trim() });
  };
  cancel.onclick = () => {
    if (pending?.action !== "explain" || !accepted) return;
    const request = { ...pending, action: "cancel" };
    clear("Page reply cancelled.");
    void post(request).catch(() => {});
  };

  signal.addEventListener("abort", () => {
    actions.hidden = question.hidden = true;
    explain.onclick = cancel.onclick = clearSelection.onclick = question.onsubmit = update.onsubmit = null;
    questionText.textContent = scope.textContent = "";
    answerRow.replaceChildren();
    clear();
  }, { once: true });

  return {
    connected(detail, reconnect = true) {
      if (reconnect) nextRequest = 0;
      questionId = detail?.id;
      questionText.textContent = detail?.text ?? "";
      question.hidden = !questionId || !!registered && !registered.includes("answer");
      actions.hidden = !!registered && !registered.some(action => ["select", "explain", "answer", "update"].includes(action));
    },
    view(rows, allowed, onClear) {
      table = rows;
      registered = allowed;
      clear();
      explain.hidden = explainQuestion.hidden = !allowed.includes("explain");
      clearSelection.hidden = !allowed.includes("select");
      clearSelection.onclick = event => { if (event.isTrusted) onClear(); };
      update.hidden = !allowed.includes("update");
      instruction.value = "";
    },
    message(text) { clear(text); },
    hidden() { actions.hidden = true; },
    canSelect() {
      return ready && registered?.includes("select");
    },
    disconnected() {
      ready = false;
      clear();
    },
    available(value) { ready = value; controls(); },
    selection(positions, changed) {
      if (changed) clear();
      visibleCount = positions.length;
      scope.textContent = `${label} · ${visibleCount} visible ${visibleCount === 1 ? "row" : "rows"}`;
      if (questionId && !question.hidden) {
        const selected = answerRow.value;
        answerRow.replaceChildren(new Option("Choose one visible row", ""),
          ...positions.map(row => new Option(table[row].join(" · "), String(row))));
        answerRow.value = selected;
      }
      controls();
    },
    receive(event) {
      if (!pending || event.component !== pending.component || event.requestId !== pending.requestId ||
          event.connectionVersion !== pending.connectionVersion || event.selectionVersion !== pending.selectionVersion) return;
      if (event.status === "capacity") return clear("The interactive result limit has been reached. Close an interactive result tab and try again.");
      if (event.status === "memory") return clear("The local result session memory budget has been reached. Close a result tab and try again.");
      clear(event.status === "timeout" ? "Pi did not reply in time." : event.status === "text" ? "" : pending.action === "update"
        ? "The result view could not be updated." : "Pi could not return an explanation.");
      if (event.status === "text" && typeof event.text === "string") {
        explanation.textContent = event.text;
        explanation.hidden = false;
      }
    },
  };
}
