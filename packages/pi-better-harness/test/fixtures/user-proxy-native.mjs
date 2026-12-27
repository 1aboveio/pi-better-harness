import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createAssistantMessageEventStream, InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { createAgentSession, DefaultResourceLoader, initTheme, InteractiveMode, ModelRuntime,
  SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { KeybindingsManager, TUI_KEYBINDINGS, TuiMainScreen } from "@earendil-works/pi-tui";
import { ASK_USER_ANSWER_EVENT, ASK_USER_ANSWER_RESULT_EVENT,
  ASK_USER_BLOCKED_EVENT, ASK_USER_PROMPT_EVENT } from "@juicesharp/rpiv-ask-user-question/events";
import goalExtension from "pi-better-goal/src/index.ts";
import { createGoalSnapshot, currentGoalSnapshot, goalSetEntry } from "pi-better-goal/src/goal-state.ts";
import { EVENT_REGISTER_PROVIDER, EXTENSION_NAME as goalEntryType } from "pi-better-goal/src/types.ts";
import { changeCallbackSetting, getCallbackBatcher } from "pi-better-background-tasks/src/shared-callback-batcher.ts";
import { registerTools } from "pi-better-background-tasks/src/tools.ts";

const auditEntryType = "harness-user-proxy";
const rpivExtensionPath = fileURLToPath(import.meta.resolve("@juicesharp/rpiv-ask-user-question"));

export const intent = "Implement pagination in the existing local report. Keep the public response shape and use the existing test runner.";
export const question = {
  header: "Pagination",
  question: "How should the local report page through rows?",
  options: [
    { label: "Keyset (Recommended)", description: "Reuse the existing stable row key." },
    { label: "Offset", description: "Reuse the page-number helper." },
  ],
};
export const questionCallId = "pagination-question";
const toolName = "ask_user_question";

export function textOf(content) {
  return typeof content === "string" ? content : content.filter(part => part.type === "text").map(part => part.text).join("\n");
}

export async function nativeQuestionSession(t, { questions = [question], extensions = [], activeGoal = false, instruction = intent, prior = [], mirrorTerminal = false, observeTranscript = false } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "user-proxy-native-")));
  const cwd = join(root, "workspace");
  const agentDir = join(root, "agent");
  const configHome = join(root, "config");
  const env = { PI_CODING_AGENT_DIR: agentDir, XDG_CONFIG_HOME: configHome };
  const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  let pi, session, running, toolCallId, closeDialog;
  t.after(async () => {
    try {
      if (running && session.isStreaming) {
        if (toolCallId) pi.events.emit(ASK_USER_ANSWER_EVENT, { toolCallId, cancel: true });
        closeDialog?.();
      }
      try { await running; } catch { /* The test observes the original prompt failure. */ }
      if (session) await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    } finally {
      session?.dispose();
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
      rmSync(root, { recursive: true, force: true });
    }
  });
  mkdirSync(cwd);
  mkdirSync(agentDir);
  const rpivConfig = join(configHome, "rpiv-ask-user-question");
  mkdirSync(rpivConfig, { recursive: true });
  writeFileSync(join(rpivConfig, "config.json"), "{}");

  const settingsManager = SettingsManager.inMemory({ retry: { enabled: false }, compaction: { enabled: false },
    cacheWarming: { enabled: false } });
  settingsManager.setProjectTrusted(true);
  const modelRuntime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), refreshOnCreate: false,
    modelsPath: join(agentDir, "models.json"), modelsStorePath: join(agentDir, "models-store.json") });
  const requests = [];
  let currentQuestion;
  const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  modelRuntime.registerProvider("user-proxy-native", {
    api: "openai-completions", apiKey: "test", baseUrl: "https://offline.invalid",
    models: [{ id: "owner", name: "Fixture owner", reasoning: false, input: ["text"], contextWindow: 16000, maxTokens: 1024, cost }],
    streamSimple(model, context) {
      const stream = createAssistantMessageEventStream();
      const first = requests.length === 0;
      const { id, questions } = currentQuestion;
      requests.push(structuredClone(context.messages));
      const result = context.messages.findLast(message => message.role === "toolResult" && message.toolCallId === id);
      const stopReason = first ? "toolUse" : "stop";
      const message = { role: "assistant", api: model.api, provider: model.provider, model: model.id, stopReason,
        timestamp: Date.now(), usage: { ...cost, totalTokens: 0, cost: { ...cost, total: 0 } },
        content: first ? [{ type: "toolCall", id, name: toolName, arguments: { questions } }]
          : [{ type: "text", text: `Owner continued with ${result ? textOf(result.content) : "no answer"}` }] };
      stream.push({ type: "start", partial: message });
      stream.push({ type: "done", reason: stopReason, message });
      stream.end();
      return stream;
    },
  });

  let prompt, blocked, mounted, auditAppended;
  const lifecycle = [];
  const receipts = [];
  const reviewEvents = [];
  const notifications = [];
  const results = [];
  const errors = [];
  const resources = new DefaultResourceLoader({ cwd, agentDir, settingsManager, noExtensions: true, noSkills: true,
    additionalExtensionPaths: [rpivExtensionPath],
    noPromptTemplates: true, noThemes: true, noContextFiles: true, extensionFactories: [api => {
      pi = api;
      pi.events.on(ASK_USER_PROMPT_EVENT, event => {
        toolCallId = event.toolCallId;
        lifecycle.push(["prompt", event.toolCallId]);
        prompt.resolve(event);
      });
      pi.events.on(ASK_USER_BLOCKED_EVENT, event => {
        lifecycle.push([event.active ? "blocked" : "unblocked", event.toolCallId]);
        if (event.active) blocked.resolve(event);
      });
      pi.events.on(ASK_USER_ANSWER_RESULT_EVENT, event => receipts.push(event));
      pi.events.on("harness-user-proxy:recorded", event => reviewEvents.push(event));
      // Observe the delivered result in an extension registered after the one under test.
    }, ...(activeGoal ? [goalExtension] : []), ...extensions, api => {
      api.on("tool_result", event => { if (event.toolName === toolName) results.push(event); });
    }] });
  await resources.reload();
  assert.deepEqual(resources.getExtensions().errors, []);
  const manager = SessionManager.create(cwd, join(agentDir, "sessions"));
  for (const content of prior) manager.appendMessage({ role: "user", content, timestamp: Date.now() });
  // Resume from the same native entry that /goal writes on a running session.
  if (activeGoal) manager.appendCustomEntry(goalEntryType, goalSetEntry(createGoalSnapshot(intent, null), "command"));
  ({ session } = await createAgentSession({ cwd, agentDir, settingsManager, resourceLoader: resources, modelRuntime,
    sessionManager: manager, model: modelRuntime.getModel("user-proxy-native", "owner"), noTools: "builtin" }));

  // Supply a terminal surface to the SDK; rpiv constructs the dialog and handles its keys.
  const terminal = { rows: 40, columns: 120, write() {}, hideCursor() {}, showCursor() {}, stop() {} };
  const tui = new TuiMainScreen(terminal);
  t.after(() => tui.stop());
  initTheme("dark", false);
  const ui = session.extensionRunner.getUIContext();
  const keys = new KeybindingsManager(TUI_KEYBINDINGS);
  await session.bindExtensions({ mode: "tui", onError: error => errors.push(error.message ?? error.error),
    uiContext: { ...ui, ...(mirrorTerminal && { setWidget(_id, factory) { factory?.(tui); } }),
      notify(message) { notifications.push(message); }, async custom(factory) {
      const dialog = Promise.withResolvers();
      closeDialog = () => dialog.resolve(undefined);
      try {
        const component = await factory(tui, ui.theme, keys, dialog.resolve);
        mounted.resolve(component);
        return await dialog.promise;
      } finally { closeDialog = undefined; }
    } } });
  const ctx = session.extensionRunner.createContext();
  assert.equal(ctx.mode, "tui");
  assert.equal(ctx.sessionManager.getSessionId(), manager.getSessionId());
  const goal = () => currentGoalSnapshot(ctx);
  const originalGoalId = goal()?.goalId;
  if (activeGoal) assert.equal(goal()?.status, "active");
  else assert.equal(goal(), null);

  let transcript;
  if (observeTranscript) {
    transcript = new InteractiveMode({ session, setBeforeSessionInvalidate() {}, setRebindSession() {} }, { terminal });
    // The fixture already binds rpiv's keyboard dialog to its own terminal surface.
    // Feed the real transcript renderer only the events that add or update a tool row.
    transcript.isInitialized = true;
    const unsubscribeTranscript = session.subscribe(event => {
      if (event.type === "tool_execution_start" || event.type === "tool_execution_end" ||
          (event.type === "entry_appended" && event.entry.type === "custom")) {
        void transcript.handleEvent(event).catch(error => errors.push(error.message));
      }
    });
    t.after(() => { unsubscribeTranscript(); transcript.ui.stop(); });
  }

  const auditRows = [];
  const unsubscribe = session.subscribe(event => {
    if (event.type === "entry_appended" && event.entry.customType === auditEntryType) {
      auditRows.push(event.entry.data);
      auditAppended.resolve(event.entry.data);
    }
  });
  t.after(unsubscribe);

  const instructions = [...prior];
  function appendUserInstruction(content) {
    instructions.push(content);
    manager.appendMessage({ role: "user", content, timestamp: Date.now() });
  }
  function start({ text = instruction, ask = questions, id = questionCallId } = {}) {
    currentQuestion = { id, questions: ask };
    prompt = Promise.withResolvers();
    blocked = Promise.withResolvers();
    mounted = Promise.withResolvers();
    auditAppended = Promise.withResolvers();
    for (const events of [requests, lifecycle, receipts, results, auditRows, notifications, reviewEvents]) events.length = 0;
    instructions.push(text);
    running = session.prompt(text);
    // Several assertions can run before finish() observes the original rejection.
    void running.catch(() => {});
  }

  async function duringQuestion(promise, step) {
    let timer;
    try {
      return await Promise.race([
        promise,
        running.then(() => assert.fail(`Owner settled before ${step}. Tool results: ${JSON.stringify(results)}. Extension errors: ${errors.join("; ")}`)),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error(`Timed out waiting for ${step}. Events: ${JSON.stringify(lifecycle)}. ` +
            `User Proxy audit: ${JSON.stringify(auditRows)}. Extension errors: ${errors.join("; ")}`)), 4000);
        }),
      ]);
    } finally { clearTimeout(timer); }
  }

  async function pending() {
    const questionPrompt = await duringQuestion(prompt.promise, "rpiv prompt");
    assert.equal(questionPrompt.toolCallId, currentQuestion.id);
    assert.deepEqual(await duringQuestion(blocked.promise, "rpiv blocked event"), { active: true, toolCallId: currentQuestion.id });
    return questionPrompt;
  }

  async function manualAnswer(keys = ["\x1b[B", "\r"]) {
    const dialog = await duringQuestion(mounted.promise, "rpiv dialog mount");
    for (const key of keys) dialog.handleInput(key);
  }

  function assertPending(extraEvents = []) {
    assert.equal(session.isStreaming, true);
    assert.equal(requests.length, 1, "the owner has made no additional model request");
    assert.deepEqual(results, [], "no question result reached the owner");
    assert.deepEqual(receipts, [], "no event-bus answer was attempted");
    assert.deepEqual(lifecycle, [["prompt", currentQuestion.id], ["blocked", currentQuestion.id], ...extraEvents]);
  }

  async function finish(expected, extraEvents = []) {
    const { id } = currentQuestion;
    await running;
    assert.deepEqual(errors, []);
    assert.deepEqual(lifecycle, [["prompt", id], ["blocked", id], ...extraEvents, ["unblocked", id]]);
    assert.equal(results.length, 1);
    assert.equal(results[0].toolCallId, id);
    assert.equal(results[0].isError, false);
    assert.equal(results[0].details.cancelled, false);
    assert.deepEqual(results[0].details.answers.map(({ questionIndex, kind, answer, selected }) =>
      ({ questionIndex, kind, answer, ...(selected && { selected }) })), expected);
    assert.equal(requests.length, 2);
    const delivered = requests[1].find(message => message.role === "toolResult" && message.toolCallId === id);
    assert.ok(delivered, "the same owner receives the tool result on its next model request");
    for (const { answer, selected } of expected) {
      for (const choice of [...(selected ?? []), ...(answer ? [answer] : [])]) {
        assert.ok(textOf(delivered.content).includes(choice), `the delivered answer names ${choice}`);
      }
    }
    const entries = SessionManager.open(manager.getSessionFile()).getBranch();
    const messages = entries.filter(entry => entry.type === "message").map(entry => entry.message);
    assert.deepEqual(messages.filter(message => message.role === "user").map(({ content }) => textOf(content)), instructions);
    assert.equal(messages.filter(message => message.role === "toolResult" && message.toolCallId === id).length, 1);
    assert.ok(messages.some(message => message.role === "assistant" && message.model === "owner" && message.stopReason === "stop" &&
      textOf(message.content) === `Owner continued with ${textOf(delivered.content)}`));
    if (activeGoal) {
      assert.equal(goal()?.goalId, originalGoalId);
      assert.equal(goal()?.status, "active");
    }
    return { result: results[0], entries, delivered,
      audit: entries.filter(entry => entry.type === "custom" && entry.customType === auditEntryType).map(entry => entry.data) };
  }

  return { pi, session, manager, ctx, requests, receipts, results, notifications, reviewEvents, transcript, appendUserInstruction, start, duringQuestion, pending, manualAnswer, assertPending, finish,
    waitForAudit: () => duringQuestion(auditAppended.promise, "User Proxy audit entry") };
}

// Inject background status at Goal's public activity-provider boundary and let Goal do the actual harvest.
export function goalQuestionCompletion(owner) {
  const goal = currentGoalSnapshot(owner.ctx);
  assert.equal(goal?.status, "active");
  const id = "pagination-scan";
  let complete = false;
  let notify;
  owner.pi.events.emit(EVENT_REGISTER_PROVIDER, {
    id: "fixture-scan", activityVersion: 1,
    getActivity(ctx) {
      assert.equal(ctx.sessionManager.getSessionId(), owner.manager.getSessionId());
      return { providerId: "fixture-scan", nextDeadline: null, coverage: "verified", items: [{ id, label: "pagination index scan",
        status: complete ? "completed" : "running", active: !complete,
        ...(complete && { terminal: true, terminalResult: { id: "scan-result", goalId: goal.goalId, callback: false } }) }] };
    },
    onActivityChanged(listener) {
      notify = listener;
      return () => { if (notify === listener) notify = undefined; };
    },
  });
  return {
    complete() { complete = true; assert.ok(notify, "Goal subscribed to the work provider"); notify(); },
    assertDelivered(entries) {
      const harvests = entries.filter(entry => entry.type === "custom_message" && entry.details?.kind === "question-harvest");
      assert.equal(harvests.length, 1);
      assert.equal(harvests[0].details.toolCallId, questionCallId);
      assert.deepEqual(harvests[0].details.finished, [{ id, status: "completed" }]);
      assert.ok(owner.requests[1].some(message => message.role === "user" && textOf(message.content).includes(id)),
        "the owner receives the completion on the first request after the answer");
    },
  };
}

export function callbackQuestionCompletion() {
  const id = "pagination-check";
  const receiptId = "check-completed";
  let api, batcher, delivered = 0;
  return {
    extension(pi) {
      api = pi;
      registerTools(pi, undefined, undefined, { resumeLocal: false });
    },
    prepare(owner) {
      changeCallbackSetting(api, owner.ctx, "steer");
      batcher = getCallbackBatcher(api);
    },
    async complete() {
      assert.equal(batcher.enqueue({ id, receiptId, source: "background-task", label: "pagination index check",
        status: "completed", detailTool: "bg_task_status", onDelivered: () => { delivered++; } }), true);
      await batcher.flush();
      assert.equal(batcher.pendingCount(), 1, "the pending question holds the completion");
      assert.equal(delivered, 0);
    },
    assertDelivered(owner, entries) {
      assert.equal(delivered, 1);
      const callbacks = entries.filter(entry => entry.type === "custom_message" && entry.customType === "background-completion-batch");
      assert.deepEqual(callbacks.map(entry => entry.details?.completionEventIds), [[receiptId]]);
      assert.ok(owner.requests[1].some(message => message.role === "user" && textOf(message.content).includes(id)),
        "the owner receives the callback on the first request after the answer");
    },
  };
}
