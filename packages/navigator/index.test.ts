import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import {
  CLOSE_CONFIRM_STATUS_KEY,
  MAIN_LIST_WIDGET_KEY,
  NAVIGATOR_STATUS_KEY,
  disposeBackgroundWorkNavigator,
  ensureBackgroundWorkNavigator,
  isNavigatorUiAvailable,
  refreshBackgroundWorkNavigator,
  refreshNavigatorScope,
  registerBackgroundWorkProvider,
  renderRegisteredWorkDetail,
  getNavigatorView,
  setNavigatorView,
  wrapLogText,
  type BackgroundWorkProvider,
  type NavigatorChange,
  type NavigatorScope,
} from "./index.ts";

function provider(id: string, label: string, priority: number, startedAt: number, onClose: (id: string) => void): BackgroundWorkProvider {
  return {
    id,
    label,
    priority,
    visibleCount: () => 1,
    listRows: () => [{
      providerId: id,
      id: `${id}-1`,
      name: `${label} row`,
      status: "running",
      statusTone: "running",
      kind: id,
      elapsed: "1s",
      primary: `${label} primary`,
      sortStartedAt: startedAt,
    }],
    detail: (rowId) => ({
      providerId: id,
      id: rowId,
      title: `${label} detail`,
      status: "running",
      statusTone: "running",
      metadata: [{ label: "provider", value: label }],
      evidence: { label: "output", text: `${label} output` },
    }),
    armCloseLabel: () => "x again to stop",
    close: (rowId) => {
      onClose(rowId);
      return { action: "stopped", providerId: id, id: rowId, status: "cancelled" };
    },
  };
}

it("shows the complete path of a status diagnostic without expanding the detail", () => {
  const sample = provider("diagnostic", "Status sync", 10, 1, () => {});
  const path = "/private/var/folders/" + "a".repeat(64) + "/T/pi-better-subagents/runs/sa_example/meta.json";
  const error = "Error: ENOENT: no such file or directory, stat '" + path + "'";
  const unregister = registerBackgroundWorkProvider({
    ...sample,
    detail: id => ({ providerId: sample.id, id, title: "Status sync", status: "degraded",
      statusTone: "warning", metadata: [], evidence: { label: "Full diagnostic", text: error, format: "diagnostic" } }),
  });
  try {
    const { lines } = renderRegisteredWorkDetail(sample.id, "diagnostic-1", 50);
    assert.doesNotMatch(lines.join("\n"), /folded|Enter expand/);
    assert.ok(lines.map(line => line.trim()).join("").includes(path));
    for (const line of lines) assert.ok(visibleWidth(line) <= 50);
  } finally { unregister(); }
});

function renderWidget(value: unknown, width: number, theme: unknown = { fg: (_color: string, value: string) => value }): string[] {
  if (Array.isArray(value)) return value;
  if (typeof value !== "function") return [];
  return value({ requestRender() {} }, theme).render(width);
}

describe("shared background work navigator", () => {
  it("aligns watch, service and ordinary tasks in both views and preserves terminal states", () => {
    const previousView = getNavigatorView();
    const tasks = provider("background-tasks", "Tasks", 20, 100, () => {});
    const ssh = provider("managed-ssh", "SSH", 30, 100, () => {});
    const cases = [
      ["native", "watch", "curl localhost", "👁"],
      ["delivery", "process", "node /scripts/watch-pr-delivery.mjs --repo a/b --pr 1", "👁"],
      ["poll", "process", "while true; do curl -f localhost && break; sleep 2; done", "👁"],
      ["retry", "process", "until pg_isready; do sleep 3; done", "👁"],
      ["wrapped", "process", "bash -lc 'until ./ready.sh; do sleep 2; done'", "👁"],
      ["bounded", "process", "for i in {1..10}; do\n sleep 1\n test -f ready && break\ndone", "👁"],
      ["frontend", "process", "npm run dev -- --host", "∞"],
      ["backend", "process", "python3 -m http.server 8080", "∞"],
      ["build", "process", "vite build", ""],
      ["once", "process", "sleep 1; curl localhost", ""],
      ["delay", "process", "while true; do sleep 1; done", ""],
      ["batch", "process", "for f in *.txt; do cp $f out/; sleep 1; done", ""],
    ] as const;
    const unregisterTasks = registerBackgroundWorkProvider({ ...tasks, listRows: now => [
      ...cases.map(([id, kind, command]) => ({ ...tasks.listRows(now)[0]!, id, name: id, kind, command })),
      { ...tasks.listRows(now)[0]!, id: "broken", name: "broken", kind: "watch", status: "failed", statusTone: "failed" },
    ] });
    const unregisterSSH = registerBackgroundWorkProvider({ ...ssh, listRows: now => [
      { ...ssh.listRows(now)[0]!, name: "gateway", kind: "ssh connection", status: "connected" },
      { ...ssh.listRows(now)[0]!, id: "offline", name: "offline", kind: "ssh connection", status: "closed", statusTone: "muted" },
    ] });
    let widget: unknown;
    const ctx = { mode: "tui", hasUI: true, ui: {
      setStatus() {}, getEditorComponent() {}, setEditorComponent() {},
      setWidget(key: string, value: unknown) { if (key === MAIN_LIST_WIDGET_KEY) widget = value; },
    } } as any;
    try {
      ensureBackgroundWorkNavigator(ctx, {
        createDefaultEditor: () => ({ getText: () => "", handleInput() {} }),
        isOpenTrigger: data => data === "left", matchKey: (data, key) => data === key,
        truncate: truncateToWidth,
      });
      for (const view of ["tree", "flatten"]) {
        setNavigatorView(view);
        const lines = renderWidget(widget, 100);
        const columns = new Set<number>();
        function check(name: string, glyph: string) {
          const line = lines.find(value => value.includes(" " + name + " "));
          assert.ok(line, lines.join("\n"));
          const prefix = line.slice(0, line.indexOf(name));
          assert.ok(prefix.trimEnd().endsWith(glyph), line);
          columns.add(visibleWidth(prefix));
        }
        for (const [id, , , glyph] of cases) check(id, glyph || (view === "tree" ? ">" : "●"));
        check("gateway", "∞");
        check("offline", "·");
        check("broken", "✕");
        assert.equal(columns.size, 1, lines.join("\n"));
      }
    } finally {
      disposeBackgroundWorkNavigator(ctx);
      unregisterTasks();
      unregisterSSH();
      setNavigatorView(previousView);
    }
  });

  it("renders the provider’s listed row and keeps details available after the row leaves the list", (t) => {
    const source = provider("example", "Example", 1, 1, () => undefined);
    t.after(registerBackgroundWorkProvider(source));
    const render = () => renderRegisteredWorkDetail("example", "example-1");
    assert.match(render().rowLine ?? "", /Example row.*Example primary/);
    source.listRows = () => [];
    const hidden = render();
    assert.equal(hidden.rowLine, null);
    assert.equal(hidden.detail?.title, "Example detail");
    assert.match(hidden.lines.join("\n"), /Example output/);
  });

  for (const decorateBeforeNavigator of [true, false]) {
    it(`composes editor method decorators (decorated first: ${decorateBeforeNavigator})`, () => {
      const inputs: string[] = [];
      const inner = {
        getText: () => "",
        handleInput(data: string) { inputs.push(data); },
        render(width: number) { return [`editor ${width}`]; },
      };
      function decorate(editor: typeof inner) {
        const originalRender = editor.render;
        const originalInput = editor.handleInput;
        const render = (width: number) => [...originalRender.call(editor, width), "frame"];
        const input = (data: string) => originalInput.call(editor, `decorated ${data}`);
        editor.render = render;
        editor.handleInput = input;
        return () => {
          assert.equal(editor.render, render);
          assert.equal(editor.handleInput, input);
          editor.render = originalRender;
          editor.handleInput = originalInput;
        };
      }
      const ui = { factory: () => inner, setStatus() {}, setWidget() {},
        getEditorComponent() { return this.factory; },
        setEditorComponent(factory: () => typeof inner) { this.factory = factory; },
      };
      const ctx = { mode: "tui", hasUI: true, ui } as any;
      const restoreEarly = decorateBeforeNavigator ? decorate(inner) : undefined;
      try {
        ensureBackgroundWorkNavigator(ctx, {
          createDefaultEditor: () => inner, isOpenTrigger: () => false, matchKey: () => false, truncate: truncateToWidth,
        });
        const wrapped = ui.factory();
        const restoreLate = decorateBeforeNavigator ? undefined : decorate(wrapped);
        assert.deepEqual(wrapped.render(80), ["editor 80", "frame"]);
        wrapped.handleInput("key");
        assert.deepEqual(inputs, ["decorated key"]);
        restoreLate?.();
        restoreEarly?.();
        assert.deepEqual(wrapped.render(80), ["editor 80"]);
        wrapped.handleInput("plain");
        assert.deepEqual(inputs, ["decorated key", "plain"]);
      } finally {
        disposeBackgroundWorkNavigator(ctx);
      }
    });
  }

  it("fits literal task names into the terminal columns measured by Pi", () => {
    const tasks = provider("background-tasks", "Background Tasks", 20, 100, () => {});
    const names = ["Plain", "A/B prompta mózga r1 </parameter> <parameter=purpose> compare v1 and v2", "任务 👩‍💻 </>"];
    const unregister = registerBackgroundWorkProvider({ ...tasks, listRows: now =>
      names.map((name, index) => ({ ...tasks.listRows(now)[0]!, id: `task-${index}`, name,
        elapsed: "6m 00s", status: "succeeded", statusTone: "success", facts: ["remote command exited with code 0"],
      })) });
    let widget: unknown;
    const theme = { fg: (_color: string, value: string) => `\x1b[32m${value}\x1b[39m` };
    const ctx = { mode: "tui", hasUI: true, ui: { factory: undefined as any, setStatus() {},
      getEditorComponent() { return this.factory; },
      setEditorComponent(factory: any) { this.factory = factory; },
      setWidget(key: string, value: unknown) { if (key === MAIN_LIST_WIDGET_KEY) widget = value; },
    } } as any;
    try {
      ensureBackgroundWorkNavigator(ctx, {
        createDefaultEditor: () => ({ getText: () => "", handleInput() {} }),
        isOpenTrigger: () => false, matchKey: () => false, truncate: truncateToWidth,
      });
      for (const width of [166, 48, 24]) {
        const lines = renderWidget(widget, width, theme);
        assert.ok(lines.some(line => line.includes("Plain")));
        assert.ok(lines.every(line => visibleWidth(line) <= width), `rendered widths at ${width}: ${lines.map(visibleWidth)}`);
        if (width === 166) {
          assert.ok(lines.some(line => line.includes("</parameter>")));
          assert.ok(lines.some(line => line.includes("任务 👩‍💻 </>")));
        }
      }
    } finally {
      disposeBackgroundWorkNavigator(ctx);
      unregister();
    }
  });

  it("renders agent groups and their tasks without blank rows in the work tree", () => {
    const previousView = getNavigatorView();
    setNavigatorView("tree");
    const agents = provider("subagents", "Subagents", 10, 100, () => {});
    const tasks = provider("background-tasks", "Background Tasks", 20, 100, () => {});
    const unregisterAgents = registerBackgroundWorkProvider({ ...agents, listRows: (now) =>
      ["main", "leaf-a", "leaf-b", "with-task"].map((id, i) => ({
        ...agents.listRows(now)[0]!, id, name: id, sortStartedAt: 100 - i,
      })) });
    const title = "Verify unchanged stable-ID OIDC checks across all supported tenants";
    let diagnostic = "";
    const unregisterTasks = registerBackgroundWorkProvider({ ...tasks, listRows: (now) =>
      ["main", "with-task", "missing-owner"].map((parentAgentId) => ({ ...tasks.listRows(now)[0]!,
        id: `${parentAgentId}-task`, name: parentAgentId === "main" ? title : `${parentAgentId}-task`, parentAgentId,
        facts: parentAgentId === "main" && diagnostic ? [diagnostic] : [],
      })) });
    let widget: unknown;
    const ctx = { mode: "tui", hasUI: true, ui: { factory: undefined as any, setStatus() {},
      getEditorComponent() { return this.factory; },
      setEditorComponent(factory: any) { this.factory = factory; },
      setWidget(key: string, value: unknown) { if (key === MAIN_LIST_WIDGET_KEY) widget = value; },
    } } as any;
    try {
      ensureBackgroundWorkNavigator(ctx, {
        createDefaultEditor: () => ({ getText: () => "", handleInput() {} }),
        isOpenTrigger: data => data === "left", matchKey: (data, key) => data === key,
        truncate: truncateToWidth,
      });
      const lines = renderWidget(widget, 100);
      const mainTask = lines.findIndex(line => line.includes(title));
      assert.ok(mainTask >= 0, "the short running status leaves room for the full child title");
      assert.match(lines[mainTask]!, /└─ >  Verify.*running +1s$/);
      assert.match(lines[mainTask + 1]!, /●\s+leaf-a/);
      assert.match(lines[mainTask + 2]!, /leaf-b/);
      assert.match(lines[mainTask + 3]!, /with-task/);
      assert.match(lines[mainTask + 4]!, /└.*with-task-task/);
      assert.match(lines[mainTask + 5]!, /missing-owner.*not running/);
      assert.match(lines[mainTask + 6]!, /└.*missing-owner-task/);
      const taskAt = (width: number) => renderWidget(widget, width).find(line => line.includes("└─ >  Verify"))!;
      diagnostic = "suspected stall; no observed progress for six minutes";
      refreshBackgroundWorkNavigator(ctx);
      const crowded = taskAt(120);
      assert.ok(crowded.includes(diagnostic) && !crowded.includes(title), crowded);
      assert.equal(visibleWidth(crowded), 120);
      assert.match(crowded, /1s$/);
      assert.ok(taskAt(166).includes(title), "resizing restores the title");
      diagnostic = "";
      refreshBackgroundWorkNavigator(ctx);
      assert.ok(taskAt(100).includes(title), "clearing the diagnostic restores the title at the original width");
    } finally {
      disposeBackgroundWorkNavigator(ctx);
      unregisterAgents();
      unregisterTasks();
      setNavigatorView(previousView);
    }
  });

  it("refreshes an open loading detail when its observation arrives without another key or list change", () => {
    let ready = false;
    let paints = 0;
    let component: any;
    const base = provider("subagents", "Subagents", 10, 100, () => undefined);
    const unregister = registerBackgroundWorkProvider({
      ...base,
      detail: id => ready ? base.detail(id, Date.now()) : {
        providerId: "subagents", id, title: "Loading observation", status: "rebuilding",
        statusTone: "warning", metadata: [], evidence: { label: "observation", text: "Waiting for snapshot" },
      },
    });
    const ui = {
      factory: undefined as any,
      theme: { fg: (_color: string, value: string) => value },
      setStatus() {}, setWidget() {},
      getEditorComponent() { return this.factory; },
      setEditorComponent(factory: any) { this.factory = factory; },
      custom(factory: any) {
        component = factory({ requestRender() { paints++; } }, this.theme, {}, () => undefined);
        return new Promise(() => {});
      },
    };
    const ctx = { mode: "tui", hasUI: true, ui } as any;
    try {
      ensureBackgroundWorkNavigator(ctx, {
        createDefaultEditor: () => ({ getText: () => "", handleInput() {} }),
        isOpenTrigger: data => data === "left", matchKey: (data, key) => data === key,
        truncate: (value, width) => value.slice(0, width),
      });
      const editor = ui.factory({}, {}, {});
      editor.handleInput("left"); editor.handleInput("enter");
      assert.match(component.render(100).join("\n"), /Waiting for snapshot/);
      const before = paints;
      ready = true;
      refreshBackgroundWorkNavigator(ctx);
      assert.match(component.render(100).join("\n"), /Subagents output/);
      assert.ok(paints > before, "observation arrival must request an overlay repaint even when list rows are unchanged");
    } finally {
      disposeBackgroundWorkNavigator(ctx);
      unregister();
    }
  });

  it("keeps the persistent footer clear while sharing one editor host and dispatching close by provider", () => {
    const closed: string[] = [];
    const unregisterSubagents = registerBackgroundWorkProvider(provider("subagents", "Subagents", 10, 200, (id) => closed.push(`subagents:${id}`)));
    const unregisterTasks = registerBackgroundWorkProvider(provider("background-tasks", "Background Tasks", 20, 100, (id) => closed.push(`tasks:${id}`)));

    const statuses: Array<[string, string | undefined]> = [];
    const widgets: Array<[string, unknown]> = [];
    let component: any;
    const ui = {
      factory: undefined as any,
      theme: { fg: (_color: string, value: string) => value },
      setStatus(key: string, value: string | undefined) { statuses.push([key, value]); },
      setWidget(key: string, value: unknown) { widgets.push([key, value]); },
      getEditorComponent() { return this.factory; },
      setEditorComponent(factory: any) { this.factory = factory; },
      custom(factory: any) {
        component = factory({ requestRender() {} }, this.theme, {}, () => undefined);
        return Promise.resolve(null);
      },
    };
    const ctx = { mode: "tui", hasUI: true, ui } as any;

    try {
      ensureBackgroundWorkNavigator(ctx, {
        createDefaultEditor: () => ({ getText: () => "", handleInput() {} }),
        isOpenTrigger: (data) => data === "left",
        matchKey: (data, key) => data === key,
        truncate: (value, width) => value.slice(0, width),
      });

      assert.deepEqual(statuses, []);

      let list = renderWidget(widgets.at(-1)?.[1], 120, ui.theme).join("\n");
      assert.doesNotMatch(list, /background work/);
      assert.match(list, /Subagents row/);
      assert.match(list, /Background Tasks row/);
      assert.match(list, /← work navigator/);
      assert.doesNotMatch(list, /→ plan/);
      assert.doesNotMatch(list, /shortcuts/);
      assert.match(list, /^background tasks$/m);

      const editor = ui.factory({}, {}, {});
      editor.handleInput("left");
      assert.equal(widgets.at(-1)?.[0], MAIN_LIST_WIDGET_KEY);
      list = renderWidget(widgets.at(-1)?.[1], 120, ui.theme).join("\n");
      assert.match(list, /↑↓ switch · Enter detail · x stop · Esc unfocus/);

      editor.handleInput("x");
      assert.match(renderWidget(widgets.at(-1)?.[1], 120, ui.theme).join("\n"), /x again to stop Subagents row/);
      assert.deepEqual(closed, []);
      editor.handleInput("down");
      editor.handleInput("up");
      assert.doesNotMatch(renderWidget(widgets.at(-1)?.[1], 120, ui.theme).join("\n"), /x again to stop/);

      editor.handleInput("enter");
      const detail = component.render(100).join("\n");
      assert.match(detail, /Subagents detail/);

      component.handleInput("x");
      assert.match(component.render(100).join("\n"), /x again to stop Subagents row/);
      assert.deepEqual(statuses, []);
      assert.deepEqual(closed, []);

      component.handleInput("x");
      assert.deepEqual(closed, ["subagents:subagents-1"]);
      // Reopen, select the other provider, and verify routing independently.
      editor.handleInput("down");
      assert.match(component.render(100).join("\n"), /Background Tasks detail/);
      component.handleInput("x");
      assert.deepEqual(closed, ["subagents:subagents-1"]);
      component.handleInput("x");
      assert.deepEqual(closed, ["subagents:subagents-1", "tasks:background-tasks-1"]);
      assert.deepEqual(statuses, []);
    } finally {
      disposeBackgroundWorkNavigator(ctx);
      unregisterSubagents();
      unregisterTasks();
    }
    assert.deepEqual(statuses, []);
  });

  it("refreshes the stored TUI navigator when a tool call has a non-TUI context", () => {
    let count = 0;
    const unregister = registerBackgroundWorkProvider({
      ...provider("background-tasks", "Background Tasks", 20, 100, () => undefined),
      visibleCount: () => count,
      listRows: (now) => count > 0 ? provider("background-tasks", "Background Tasks", 20, 100, () => undefined).listRows(now) : [],
    });

    const statuses: Array<[string, string | undefined]> = [];
    const widgets: unknown[] = [];
    const ui = {
      factory: undefined as any,
      setStatus(key: string, value: string | undefined) { statuses.push([key, value]); },
      setWidget(_key: string, value: unknown) { widgets.push(value); },
      getEditorComponent() { return this.factory; },
      setEditorComponent(factory: any) { this.factory = factory; },
    };
    const tuiCtx = { mode: "tui", hasUI: true, ui } as any;
    const toolCtx = { mode: "rpc", hasUI: false, ui: {} } as any;

    try {
      ensureBackgroundWorkNavigator(tuiCtx, {
        createDefaultEditor: () => ({ getText: () => "", handleInput() {} }),
        isOpenTrigger: (data) => data === "left",
        matchKey: (data, key) => data === key,
        truncate: (value, width) => value.slice(0, width),
      });
      assert.equal(statuses.at(-1)?.[1], undefined);

      for (const nextCount of [1, 3, 0]) {
        count = nextCount;
        refreshBackgroundWorkNavigator(toolCtx);
        assert.deepEqual(statuses, []);
        const list = renderWidget(widgets.at(-1), 120).join("\n");
        if (count > 0) assert.match(list, /Background Tasks row/);
        else assert.doesNotMatch(list, /Background Tasks row/);
      }
    } finally {
      disposeBackgroundWorkNavigator(tuiCtx);
      unregister();
    }
    assert.deepEqual(statuses, []);
  });

  it("releases a factory-owned navigator only for the factory that installed it", () => {
    const ui = {
      factory: undefined as any,
      setStatus() {},
      setWidget() {},
      getEditorComponent() { return this.factory; },
      setEditorComponent(factory: any) { this.factory = factory; },
    };
    const ctx = { mode: "tui", hasUI: true, ui } as any;
    const owner = Symbol("installing factory");
    const other = Symbol("replacement factory");
    const state = (globalThis as any)[Symbol.for("pi-better-harness.navigator.state")];

    ensureBackgroundWorkNavigator(ctx, {
      createDefaultEditor: () => ({ getText: () => "", handleInput() {} }),
      isOpenTrigger: () => false,
      matchKey: () => false,
      truncate: (value) => value,
    }, owner);

    // Omitting ownership is not evidence of ownership: a headless child calling
    // dispose() with no context or token must leave the parent's navigator alone.
    disposeBackgroundWorkNavigator();
    assert.equal(state.uiCtx, ctx);
    // A stale factory's token cannot release its replacement either.
    disposeBackgroundWorkNavigator(undefined, other);
    assert.equal(state.uiCtx, ctx);

    // The owner's token is the release path.
    disposeBackgroundWorkNavigator(undefined, owner);
    assert.equal(state.uiCtx, undefined);
  });

  it("survives a retained stale context and releases it during disposal", () => {
    const ui = {
      factory: undefined as any,
      setStatus() {},
      setWidget() {},
      getEditorComponent() { return this.factory; },
      setEditorComponent(factory: any) { this.factory = factory; },
    };
    const staleCtx = { mode: "tui", hasUI: true, ui } as any;
    ensureBackgroundWorkNavigator(staleCtx, {
      createDefaultEditor: () => ({ getText: () => "", handleInput() {} }),
      isOpenTrigger: () => false,
      matchKey: () => false,
      truncate: (value) => value,
    });

    let staleReads = 0;
    for (const key of ["mode", "ui"] as const) {
      Object.defineProperty(staleCtx, key, {
        configurable: true,
        get() {
          staleReads += 1;
          throw new Error(`stale ${key}`);
        },
      });
    }

    assert.equal(isNavigatorUiAvailable(staleCtx), false);
    let unregister: (() => void) | undefined;
    assert.doesNotThrow(() => {
      unregister = registerBackgroundWorkProvider(provider("stale-test", "Stale Test", 30, 300, () => undefined));
    });
    assert.doesNotThrow(() => disposeBackgroundWorkNavigator());

    const readsAfterDispose = staleReads;
    unregister?.();
    assert.equal(staleReads, readsAfterDispose, "provider refresh must not consult the released stale context");
  });

  it("keeps main-list paints free of provider reads and refreshes external changes", (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1000 });
    let calls = 0;
    let status = "running";
    let notify: (() => void) | undefined;
    let factory: any;
    let paints = 0;
    const rowProvider = provider("paint-io", "Paint", 10, 100, () => undefined);
    const unregister = registerBackgroundWorkProvider({
      ...rowProvider,
      listRows(now) {
        calls++;
        return rowProvider.listRows(now).map(row => ({ ...row, status, primary: status }));
      },
      onVisibleChanged(fn) { notify = fn; return () => { notify = undefined; }; },
    });
    const ui = { editor: undefined as any, setStatus() {},
      setWidget(_key: string, value: unknown) { if (typeof value === "function") factory = value; },
      getEditorComponent() { return this.editor; }, setEditorComponent(value: any) { this.editor = value; } };
    const ctx = { mode: "tui", hasUI: true, ui } as any;
    try {
      ensureBackgroundWorkNavigator(ctx, { createDefaultEditor: () => ({ getText: () => "", handleInput() {} }),
        isOpenTrigger: () => false, matchKey: () => false, truncate: value => value });
      const component = factory({ requestRender: () => { paints++; } }, {});
      const expected = component.render(100);
      const warmCalls = calls;
      for (let frame = 0; frame < 60; frame++) assert.deepEqual(component.render(100), expected);
      assert.equal(calls, warmCalls, "unrelated TUI paints must not invoke providers");
      status = "failed";
      t.mock.timers.tick(1000);
      assert.ok(calls > warmCalls, "external changes must be polled without relying on paints");
      assert.match(component.render(100).join("\n"), /failed/);
      status = "completed";
      notify?.();
      assert.match(component.render(100).join("\n"), /completed/);
      assert.ok(paints >= 2);
      component.dispose();
      const remounted = factory({ requestRender: () => { paints++; } }, {});
      status = "cancelled";
      t.mock.timers.tick(1000);
      assert.match(remounted.render(100).join("\n"), /cancelled/, "component remounts must preserve session refreshes");
      disposeBackgroundWorkNavigator(ctx);
      const disposedCalls = calls;
      t.mock.timers.tick(60_000);
      assert.equal(calls, disposedCalls, "a disposed session must not retain a refresh loop");
    } finally {
      disposeBackgroundWorkNavigator(ctx);
      unregister();
    }
  });

  it("keeps detail-overlay paints free of provider reads while observing external changes", (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1000 });
    let calls = 0;
    let status = "running";
    let notify: (() => void) | undefined;
    let component: any;
    const rowProvider = provider("overlay-io", "Overlay", 10, 100, () => undefined);
    const unregister = registerBackgroundWorkProvider({
      ...rowProvider,
      listRows(now) {
        calls++;
        return rowProvider.listRows(now).map(row => ({ ...row, status, primary: status }));
      },
      onVisibleChanged(fn) { notify = fn; return () => { notify = undefined; }; },
    });
    const ui = { editor: undefined as any, setStatus() {}, setWidget() {},
      getEditorComponent() { return this.editor; }, setEditorComponent(value: any) { this.editor = value; },
      custom(create: any) {
        return new Promise(resolve => { component = create({ requestRender() {} }, {}, {}, resolve); });
      } };
    const ctx = { mode: "tui", hasUI: true, ui } as any;
    try {
      ensureBackgroundWorkNavigator(ctx, { createDefaultEditor: () => ({ getText: () => "", handleInput() {} }),
        isOpenTrigger: key => key === "left", matchKey: (value, key) => value === key, truncate: value => value });
      const editor = ui.editor({}, {}, {});
      editor.handleInput("left");
      editor.handleInput("enter");
      assert.ok(component, "the real detail overlay must open");
      const expected = component.render(100);
      const warmCalls = calls;
      for (let frame = 0; frame < 60; frame++) assert.deepEqual(component.render(100), expected);
      assert.equal(calls, warmCalls, "unrelated overlay paints must not invoke providers");
      status = "failed";
      t.mock.timers.tick(1000);
      assert.ok(calls > warmCalls, "external changes must be polled independently of paints");
      assert.match(component.render(100).join("\n"), /failed/);
      status = "completed";
      notify?.();
      assert.match(component.render(100).join("\n"), /completed/);
      disposeBackgroundWorkNavigator(ctx);
      const disposedCalls = calls;
      t.mock.timers.tick(60_000);
      assert.equal(calls, disposedCalls, "disposal must stop the refresh loop");
    } finally {
      disposeBackgroundWorkNavigator(ctx);
      unregister();
    }
  });

  for (const unrelated of [1, 16]) it(`keeps scoped list and detail snapshots current with ${unrelated} unrelated sessions`, async t => {
    const manager = SessionManager.inMemory("/fixture");
    const root = manager.appendCustomEntry("fixture", "root");
    const launch = manager.appendCustomEntry("fixture", "launch");
    const session = manager.getSessionId();
    const branchReads = t.mock.method(manager, "getBranch");
    const entryReads = t.mock.method(manager, "getEntry");
    let listVersion = 0, detailVersion = 0, registerRace = true;
    const calls = { list: 0, detail: 0, other: 0, paints: 0 };
    const change = (revision: number, id = "target-1"): NavigatorChange => ({
      workspace: "/fixture", sessionId: session, branchId: launch, id, revision,
    });
    let publishList!: (value: NavigatorChange) => void;
    let publishDetail!: (value: NavigatorChange) => void;
    let stopList = 0, stopDetail = 0;
    let widgetFactory: any, overlay: any;
    const base = provider("target", "Target", 5, 100, () => {});
    const unregister = registerBackgroundWorkProvider({ ...base,
      listRows(now) {
        calls.list++;
        return base.listRows(now).map(row => ({ ...row, primary: `list revision ${listVersion}` }));
      },
      detail(id, now) {
        calls.detail++;
        return { ...base.detail(id, now)!, title: `detail revision ${detailVersion}` };
      },
      onVisibleChanged(notify, scope) {
        assert.equal(scope.sessionId, session);
        publishList = notify;
        if (registerRace) { listVersion = 1; notify(change(1)); registerRace = false; }
        return () => { stopList++; };
      },
      observeDetail(id, notify) {
        assert.equal(id, "target-1");
        publishDetail = notify;
        detailVersion = 1;
        notify({ ...change(1), view: "detail" });
        return () => { stopDetail++; };
      },
    });
    const other = provider("other", "Other", 10, 100, () => {});
    const unregisterOther = registerBackgroundWorkProvider({ ...other, listRows(now) { calls.other++; return other.listRows(now); } });
    const tui = { requestRender() { calls.paints++; } };
    const ui = { editor: undefined as any, setStatus() {},
      setWidget(_key: string, value: unknown) { if (typeof value === "function") widgetFactory = value; },
      getEditorComponent() { return this.editor; }, setEditorComponent(value: any) { this.editor = value; },
      custom(create: any) { return new Promise(resolve => { overlay = create(tui, {}, {}, resolve); }); } };
    const ctx = { cwd: "/fixture", mode: "tui", hasUI: true, ui, sessionManager: manager } as any;
    const reset = () => Object.assign(calls, { list: 0, detail: 0, other: 0, paints: 0 });
    try {
      ensureBackgroundWorkNavigator(ctx, { createDefaultEditor: () => ({ getText: () => "", handleInput() {} }),
        isOpenTrigger: key => key === "left", matchKey: (input, key) => input === key, truncate: text => text });
      const widget = widgetFactory(tui, {});
      assert.match(widget.render(120).join("\n"), /list revision 1/);
      const editor = ui.editor({}, {}, {});
      editor.handleInput("left");
      editor.handleInput("enter");
      const paint = () => overlay.render(120).join("\n");
      assert.match(paint(), /detail revision 1/);

      reset();
      branchReads.mock.resetCalls();
      for (let i = 0; i < unrelated; i++) publishList({ ...change(2), sessionId: `unrelated-${i}` });
      publishList({ ...change(2), branchId: "sibling" });
      await Promise.resolve();
      assert.deepEqual(calls, { list: 0, detail: 0, other: 0, paints: 0 });
      assert.equal(branchReads.mock.callCount(), 0);

      reset();
      manager.appendCustomEntry("fixture", "ordinary append");
      const latest = manager.appendCustomEntry("fixture", "second ordinary append");
      branchReads.mock.resetCalls();
      entryReads.mock.resetCalls();
      for (let revision = 2; revision <= 9; revision++) {
        listVersion = detailVersion = revision;
        publishList({ ...change(revision), branchIds: [latest] });
        publishDetail({ ...change(revision), view: "detail" });
      }
      await Promise.resolve();
      assert.equal(branchReads.mock.callCount(), 0);
      assert.equal(entryReads.mock.callCount(), 0);
      assert.deepEqual(calls, { list: 1, detail: 1, other: 0, paints: 1 });
      listVersion = detailVersion = 10;
      publishList(change(10));
      await Promise.resolve();
      assert.deepEqual(calls, { list: 2, detail: 2, other: 0, paints: 1 });
      const screen = paint();
      assert.match(screen, /list revision 10/);
      assert.match(screen, /detail revision 10/);
      reset();
      for (let i = 0; i < 60; i++) assert.equal(paint(), screen);
      assert.deepEqual(calls, { list: 0, detail: 0, other: 0, paints: 0 });

      listVersion = 11;
      publishList(change(11, "another-task"));
      await Promise.resolve();
      assert.deepEqual(calls, { list: 1, detail: 0, other: 0, paints: 1 });
      paint();
      overlay.handleInput("escape");
      assert.equal(stopDetail, 1);
      reset();
      publishDetail({ ...change(12), view: "detail" });
      await Promise.resolve();
      assert.deepEqual(calls, { list: 0, detail: 0, other: 0, paints: 0 });

      const stale = publishList;
      manager.branch(root);
      const branch = manager.appendCustomEntry("fixture", "sibling");
      refreshNavigatorScope(ctx);
      assert.equal(stopList, 1);
      reset();
      stale({ ...change(13), branchId: branch });
      publishList(change(13));
      await Promise.resolve();
      assert.deepEqual(calls, { list: 0, detail: 0, other: 0, paints: 0 });
      disposeBackgroundWorkNavigator(ctx);
      assert.equal(stopList, 2);
    } finally {
      disposeBackgroundWorkNavigator(ctx);
      unregisterOther();
      unregister();
    }
  });

  it("observes mutations only while the list or detail is visible", async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const manager = SessionManager.inMemory("/fixture");
    const root = manager.appendCustomEntry("fixture", "root");
    const launch = manager.appendCustomEntry("fixture", "launch");
    const append = manager.appendCustomEntry;
    const leaves = t.mock.method(manager, "getLeafEntry");
    const leafIds = t.mock.method(manager, "getLeafId");
    const sessions = t.mock.method(manager, "getSessionId");
    const entries = t.mock.method(manager, "getEntry");
    const branches = t.mock.method(manager, "getBranch");
    const base = provider("task", "Task", 1, 1, () => {});
    let scope: NavigatorScope, publish!: (change: NavigatorChange) => void;
    let candidates: string[] = [], revision = 0, projections = 0;
    let widget: any, overlay: any;
    const tui = { requestRender() {} };
    function renderList() {
      assert.equal(typeof widget, "function");
      return widget(tui, {}).render(100).join("\n");
    }
    const ui = { editor: undefined as any, setStatus() {},
      getEditorComponent() { return this.editor; }, setEditorComponent(value: any) { this.editor = value; },
      setWidget(key: string, value: unknown) { if (key === MAIN_LIST_WIDGET_KEY) widget = value; },
      custom(create: any) { return new Promise(resolve => { overlay = create(tui, {}, {}, resolve); }); } };
    const ctx = { cwd: "/fixture", mode: "tui", hasUI: true, ui, sessionManager: manager } as any;
    const unregister = registerBackgroundWorkProvider({ ...base,
      listRows(now) {
        projections++;
        return candidates.filter(id => scope?.includesBranch(id)).map(id => ({ ...base.listRows(now)[0]!, primary: id }));
      },
      onVisibleChanged(notify, visible) { publish = notify; scope = visible; return () => {}; },
    });
    async function notice(branchId: string) {
      publish({ workspace: ctx.cwd, sessionId: manager.getSessionId(), branchId, revision: ++revision });
      await Promise.resolve();
    }
    async function appendWhileHidden() {
      assert.equal(widget, undefined);
      assert.equal(manager.appendCustomEntry, append);
      for (const read of [leaves, leafIds, sessions, entries, branches]) read.mock.resetCalls();
      const before = projections;
      const id = manager.appendCustomEntry("fixture", "hidden append");
      t.mock.timers.tick(3_000);
      await new Promise<void>(resolve => setImmediate(resolve));
      assert.deepEqual([leaves, leafIds, sessions, entries, branches].map(read => read.mock.callCount()), [0, 0, 0, 0, 0]);
      assert.equal(projections, before);
      return id;
    }
    try {
      ensureBackgroundWorkNavigator(ctx, { createDefaultEditor: () => ({ getText: () => "", handleInput() {} }),
        isOpenTrigger: key => key === "left", matchKey: (input, key) => input === key, truncate: text => text });
      const first = await appendWhileHidden();
      candidates = [first];
      await notice(first);
      assert.equal(typeof widget, "function");
      const wrapped = manager.appendCustomEntry;
      assert.notEqual(wrapped, append);

      candidates = [];
      await notice(first);
      await appendWhileHidden();
      manager.branch(root);
      const sibling = await appendWhileHidden();
      candidates = [launch, sibling];
      await notice(launch);
      assert.equal(widget, undefined);
      await notice(sibling);
      const screen = renderList();
      assert.ok(screen.includes(sibling));
      assert.ok(!screen.includes(launch));
      const remounted = manager.appendCustomEntry;
      leaves.mock.resetCalls();
      manager.appendCustomEntry("fixture", "visible append");
      assert.equal(leaves.mock.callCount(), 1);
      await notice(sibling);
      assert.equal(manager.appendCustomEntry, remounted);

      const editor = ui.editor({}, {}, {});
      editor.handleInput("left"); editor.handleInput("enter");
      assert.ok(overlay);
      candidates = [];
      await notice(sibling);
      assert.equal(widget, undefined);
      assert.equal(manager.appendCustomEntry, remounted, "the detail still owns observation");
      overlay.handleInput("escape");
      await appendWhileHidden();
    } finally {
      disposeBackgroundWorkNavigator(ctx);
      unregister();
    }
  });

  it("keeps cumulative ancestry reads bounded through refresh and releases the manager on disposal", async t => {
    const manager = SessionManager.inMemory("/fixture");
    const root = manager.appendCustomEntry("fixture", "root");
    const launch = manager.appendCustomEntry("fixture", "launch");
    const entries = t.mock.method(manager, "getEntry");
    const branches = t.mock.method(manager, "getBranch");
    const leaves = t.mock.method(manager, "getLeafEntry");
    const leafIds = t.mock.method(manager, "getLeafId");
    const sessions = t.mock.method(manager, "getSessionId");
    const originalAppend = manager.appendCustomEntry;
    const originalReset = manager.resetLeaf;
    let rows = 0;
    let publish!: (change: NavigatorChange) => void;
    const base = provider("probe", "Probe", 1, 1, () => {});
    const unregister = registerBackgroundWorkProvider({ ...base,
      listRows(now) { rows++; return base.listRows(now); },
      onVisibleChanged(notify) { publish = notify; return () => {}; },
    });
    const ctx = { cwd: "/fixture", mode: "tui", hasUI: true, sessionManager: manager,
      ui: { setStatus() {}, setWidget() {}, setEditorComponent() {} } } as any;
    let revision = 0;
    function notice(branchId: string) {
      publish({ workspace: ctx.cwd, sessionId: manager.getSessionId(), branchId, id: "task", revision: ++revision });
    }
    const nextTurn = () => new Promise<void>(resolve => setImmediate(resolve));
    async function assertOneRefresh(before: number) {
      await Promise.resolve();
      for (let turn = 0; rows === before && turn < 40; turn++) {
        await nextTurn();
      }
      assert.equal(rows, before + 1);
      await nextTurn();
    }
    try {
      ensureBackgroundWorkNavigator(ctx, {
        createDefaultEditor: () => ({ getText: () => "", handleInput() {} }),
        isOpenTrigger: () => false, matchKey: () => false, truncate: text => text,
      });
      for (const gap of [1, 16, 64]) {
        entries.mock.resetCalls();
        branches.mock.resetCalls();
        leaves.mock.resetCalls();
        leafIds.mock.resetCalls();
        sessions.mock.resetCalls();
        for (let index = 0; index < gap; index++) manager.appendCustomEntry("fixture", "ordinary append");
        assert.deepEqual([leafIds.mock.callCount(), leaves.mock.callCount(), sessions.mock.callCount()], [gap, gap, gap]);
        const before = rows;
        notice(launch);
        await assertOneRefresh(before);
        assert.deepEqual([entries.mock.callCount(), branches.mock.callCount(), leaves.mock.callCount()], [0, 0, gap]);
      }

      const before = rows;
      manager.branch(root);
      const sibling = manager.appendCustomEntry("fixture", "sibling");
      for (let index = 0; index < 16; index++) manager.appendCustomEntry("fixture", "sibling append");
      notice(launch);
      for (let turn = 0; turn < 32; turn++) await nextTurn();
      assert.equal(rows, before, "the previous branch must not receive a refresh");
      notice(sibling);
      await assertOneRefresh(before);
      const beforeReset = rows;
      manager.resetLeaf();
      const newRoot = manager.appendCustomEntry("fixture", "reset root");
      notice(sibling);
      await nextTurn();
      assert.equal(rows, beforeReset);
      notice(newRoot);
      await assertOneRefresh(beforeReset);

      disposeBackgroundWorkNavigator(ctx);
      assert.equal(manager.appendCustomEntry, originalAppend);
      assert.equal(manager.resetLeaf, originalReset);
      leaves.mock.resetCalls();
      manager.appendCustomEntry("fixture", "detached");
      assert.equal(leaves.mock.callCount(), 0);
    } finally {
      disposeBackgroundWorkNavigator(ctx);
      unregister();
    }
  });

  for (const mode of ["nested and failed", "replacement", "non-writable", "new manager"] as const) {
    it(`keeps scope safe with ${mode} public session mutations`, async () => {
      const manager = SessionManager.inMemory("/fixture");
      const root = manager.appendCustomEntry("fixture", "root");
      const launch = manager.appendCustomEntry("fixture", "launch");
      const append = manager.appendCustomEntry;
      const failure = new Error("persistence failed");
      let rows = 0;
      let publish!: (change: NavigatorChange) => void;
      let revision = 0;
      const ctx = { cwd: "/fixture", mode: "tui", hasUI: true, sessionManager: manager,
        ui: { setStatus() {}, setWidget() {}, setEditorComponent() {} } } as any;
      const notice = (branchId: string) => publish({ workspace: ctx.cwd, sessionId: manager.getSessionId(), branchId, revision: ++revision });
      function nested(this: SessionManager, kind: string, data?: unknown) {
        if (kind === "nested") notice(this.appendThinkingLevelChange("off"));
        const id = append.call(this, kind, data);
        if (kind === "fail") throw failure;
        return id;
      }
      if (mode === "nested and failed") manager.appendCustomEntry = nested;
      if (mode === "non-writable") Object.defineProperty(manager, "appendCustomEntry", { value: append });
      const base = provider("probe", "Probe", 1, 1, () => {});
      const unregister = registerBackgroundWorkProvider({ ...base,
        listRows(now) { rows++; return base.listRows(now); },
        onVisibleChanged(notify) { publish = notify; return () => {}; },
      });
      try {
        const deps = {
          createDefaultEditor: () => ({ getText: () => "", handleInput() {} }),
          isOpenTrigger: () => false, matchKey: () => false, truncate: (text: string) => text,
        };
        ensureBackgroundWorkNavigator(ctx, deps);
        const before = rows;
        if (mode === "nested and failed") {
          const child = manager.appendCustomEntry("nested");
          assert.equal(manager.getLeafId(), child);
          await Promise.resolve();
          await Promise.resolve();
          assert.equal(rows, before + 1);
          assert.throws(() => manager.appendCustomEntry("fail"), error => error === failure);
          notice(launch);
          await Promise.resolve();
          assert.equal(rows, before + 1, "a partial failed mutation must withhold scoped notices");
          manager.branch(launch);
          await Promise.resolve();
          await Promise.resolve();
          assert.equal(rows, before + 2, "an explicit branch operation resynchronizes deferred work");
          disposeBackgroundWorkNavigator(ctx);
          assert.equal(manager.appendCustomEntry, nested);
        } else if (mode === "replacement") {
          const replacement = append.bind(manager);
          manager.appendCustomEntry = replacement;
          notice(launch);
          await Promise.resolve();
          assert.equal(rows, before, "a revoked observer must withhold scoped notices");
          disposeBackgroundWorkNavigator(ctx);
          assert.equal(manager.appendCustomEntry, replacement);
        } else if (mode === "non-writable") {
          assert.equal(manager.appendCustomEntry, append);
          assert.equal(manager.branch, SessionManager.prototype.branch);
          manager.branch(root);
          const sibling = manager.appendCustomEntry("fixture", "sibling");
          notice(launch);
          notice(sibling);
          await Promise.resolve();
          assert.equal(rows, before + 1, "read-only fallback can prove the sibling but not the old branch");
        } else {
          const replacement = SessionManager.inMemory(ctx.cwd, undefined, [manager.getHeader()!]);
          const replacementRoot = replacement.appendCustomEntry("fixture", "replacement root");
          const replacementAppend = replacement.appendCustomEntry;
          assert.equal(replacement.getSessionId(), manager.getSessionId());
          ctx.sessionManager = replacement;
          ensureBackgroundWorkNavigator(ctx, deps);
          assert.equal(manager.appendCustomEntry, append);
          const afterSwitch = rows;
          notice(launch);
          notice(replacementRoot);
          await Promise.resolve();
          assert.equal(rows, afterSwitch + 1);
          disposeBackgroundWorkNavigator(ctx);
          assert.equal(replacement.appendCustomEntry, replacementAppend);
        }
      } finally {
        disposeBackgroundWorkNavigator(ctx);
        unregister();
      }
    });
  }

  it("refreshes the main list without painting volatile-only provider changes", (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let notifyVisibleChanged: (() => void) | undefined;
    let elapsed = "1s";
    let facts = ["14m 30s left"];
    let status = "running";
    let statusTone: "running" | "success" = "running";
    const unregister = registerBackgroundWorkProvider({
      ...provider("background-tasks", "Background Tasks", 20, 100, () => undefined),
      visibleCount: () => status === "running" ? 1 : 0,
      listRows: () => [{
        providerId: "background-tasks",
        id: "background-tasks-1",
        name: "Background Tasks row",
        status,
        statusTone,
        kind: "background-tasks",
        elapsed,
        primary: "Background Tasks primary",
        facts,
        sortStartedAt: 100,
      }],
      onVisibleChanged(notify) {
        notifyVisibleChanged = notify;
        return () => { notifyVisibleChanged = undefined; };
      },
    });
    let widgetFactory: any;
    const ui = {
      factory: undefined as any,
      setStatus() {},
      setWidget(_key: string, value: unknown) { if (typeof value === "function") widgetFactory = value; },
      getEditorComponent() { return this.factory; },
      setEditorComponent(factory: any) { this.factory = factory; },
    };
    const ctx = { mode: "tui", hasUI: true, ui } as any;

    try {
      ensureBackgroundWorkNavigator(ctx, {
        createDefaultEditor: () => ({ getText: () => "", handleInput() {} }),
        isOpenTrigger: (data) => data === "left",
        matchKey: (data, key) => data === key,
        truncate: (value, width) => value.slice(0, width),
      });
      let renders = 0;
      const component = widgetFactory({ requestRender: () => { renders += 1; } }, {});
      component.render(100);

      t.mock.timers.tick(60_000);
      assert.equal(renders, 0, "running rows do not drive periodic full-screen renders");

      elapsed = "1m 01s";
      facts = ["13m 29s left"];
      notifyVisibleChanged?.();
      assert.equal(renders, 0, "volatile elapsed/deadline churn does not repaint the terminal");

      status = "succeeded";
      statusTone = "success";
      facts = ["result"];
      notifyVisibleChanged?.();
      assert.equal(renders, 1, "material provider state changes render immediately");
      component.dispose?.();
    } finally {
      disposeBackgroundWorkNavigator(ctx);
      unregister();
    }
  });

  it("repaints main-list close confirmation when armed and expired without status writes", (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1000 });
    const statuses: unknown[] = [];
    const closed: string[] = [];
    const unregister = registerBackgroundWorkProvider(provider("subagents", "Subagents", 10, 200, (id) => closed.push(id)));
    let widgetFactory: any;
    let renders = 0;
    const ui = {
      factory: undefined as any,
      setStatus(...args: unknown[]) { statuses.push(args); },
      setWidget(_key: string, value: unknown) { if (typeof value === "function") widgetFactory = value; },
      getEditorComponent() { return this.factory; },
      setEditorComponent(factory: any) { this.factory = factory; },
    };
    const ctx = { mode: "tui", hasUI: true, ui } as any;
    try {
      ensureBackgroundWorkNavigator(ctx, {
        createDefaultEditor: () => ({ getText: () => "", handleInput() {} }),
        isOpenTrigger: (data) => data === "left",
        matchKey: (data, key) => data === key,
        truncate: (value, width) => value.slice(0, width),
      });
      const widget = widgetFactory({ requestRender: () => { renders += 1; } }, {});
      const editor = ui.factory({}, {}, {});
      editor.handleInput("left");
      renders = 0;
      editor.handleInput("x");
      assert.ok(renders > 0, "arming must request a redraw without provider changes");
      assert.match(widget.render(100).join("\n"), /x again to stop Subagents row/);
      renders = 0;
      t.mock.timers.tick(3000);
      assert.ok(renders > 0, "expiry must request a redraw without provider changes");
      assert.doesNotMatch(widget.render(100).join("\n"), /x again to stop/);
      assert.deepEqual(closed, [], "expiry must not close the run");
      assert.deepEqual(statuses, []);
      widget.dispose?.();
    } finally {
      disposeBackgroundWorkNavigator(ctx);
      unregister();
    }
  });

  for (const surface of ["list", "detail"]) for (const unrelated of [1, 16]) {
    it(`refreshes the armed ${surface} prompt when the task finishes (${unrelated} unrelated ${unrelated === 1 ? "session" : "sessions"})`, async t => {
      t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1000 });
      const manager = SessionManager.inMemory("/fixture");
      const branchId = manager.appendCustomEntry("fixture", "launch");
      const branchReads = t.mock.method(manager, "getBranch");
      const entryReads = t.mock.method(manager, "getEntry");
      const change = { workspace: "/fixture", sessionId: manager.getSessionId(), branchId, view: "list" as const };
      let publish!: (value: NavigatorChange) => void;
      const idle = { list: 0, detail: 0, prepareDetail: 0, other: 0, labels: 0, paints: 0 };
      const calls = { ...idle };
      const closed: Array<{ id: string; action: string }> = [];
      let finished = false;
      let neighborVisible = true;
      const base = provider("background-tasks", "Tasks", 10, 200, () => {});
      const targetId = `${base.id}-1`;
      const unregister = registerBackgroundWorkProvider({ ...base,
        listRows(now) {
          calls.list++;
          const [target] = base.listRows(now);
          const current = finished ? { ...target!, status: "succeeded", statusTone: "success" as const, sortStartedAt: 100 } : target!;
          const id = neighborVisible ? "neighbor" : "replacement";
          return [current, { ...target!, id, name: id, sortStartedAt: 150 }];
        },
        detail(id, now) { calls.detail++; return base.detail(id, now); },
        prepareDetail() { calls.prepareDetail++; },
        armCloseLabel(row) {
          calls.labels++;
          return row.status === "running" ? "x again to stop" : "x again to dismiss";
        },
        close(id) {
          closed.push({ id, action: id === targetId && finished ? "dismiss" : "stop" });
          // Managed Background acknowledges the request before the row disappears from its snapshot.
          return { action: "requested", providerId: base.id, id };
        },
        onVisibleChanged(notify) { publish = notify; return () => {}; },
      });
      const other = provider("other", "Other", 20, 100, id => closed.push({ id, action: "stop" }));
      const unregisterOther = registerBackgroundWorkProvider({ ...other, listRows() { calls.other++; return []; } });
      let widgetFactory: any, overlay: any;
      const tui = { requestRender() { calls.paints++; } };
      const ui = { editor: undefined as any, setStatus() {},
        setWidget(_key: string, value: unknown) { if (typeof value === "function") widgetFactory = value; },
        getEditorComponent() { return this.editor; }, setEditorComponent(value: any) { this.editor = value; },
        custom(create: any) { return new Promise(resolve => { overlay = create(tui, {}, {}, resolve); }); } };
      const ctx = { cwd: "/fixture", mode: "tui", hasUI: true, ui, sessionManager: manager } as any;
      try {
        ensureBackgroundWorkNavigator(ctx, { createDefaultEditor: () => ({ getText: () => "", handleInput() {} }),
          isOpenTrigger: key => key === "left", matchKey: (input, key) => input === key, truncate: truncateToWidth });
        const widget = widgetFactory(tui, {});
        const editor = ui.editor({}, {}, {});
        editor.handleInput("left");
        if (surface === "detail") editor.handleInput("enter");
        const input = surface === "detail" ? overlay : editor;
        const rail = surface === "detail" ? overlay : widget;
        const paint = () => rail.render(120).join("\n");
        input.handleInput("x");
        assert.match(paint(), /x again to stop Tasks row/);
        assert.deepEqual(closed, []);

        Object.assign(calls, idle);
        branchReads.mock.resetCalls();
        entryReads.mock.resetCalls();
        for (let i = 0; i < unrelated; i++) publish({ ...change, sessionId: `unrelated-${i}`, id: targetId, revision: 1 });
        await Promise.resolve();
        assert.deepEqual(calls, idle);

        finished = true;
        publish({ ...change, id: targetId, revision: 1 });
        await Promise.resolve();
        const screen = paint();
        assert.match(screen, /x again to dismiss Tasks row/);
        assert.doesNotMatch(screen, /x again to stop/);
        for (let i = 0; i < 60; i++) assert.equal(paint(), screen);
        assert.deepEqual(calls, { ...idle, list: 1, labels: 1, paints: 1 });
        assert.equal(branchReads.mock.callCount(), 0);
        assert.equal(entryReads.mock.callCount(), 0);

        input.handleInput("x");
        assert.deepEqual(closed, [{ id: targetId, action: "dismiss" }]);
        assert.doesNotMatch(paint(), /Tasks row|x again to dismiss/);

        input.handleInput("x");
        assert.match(paint(), /x again to stop neighbor/);
        neighborVisible = false;
        publish({ ...change, id: "neighbor", revision: 2 });
        await Promise.resolve();
        input.handleInput("x");
        assert.deepEqual(closed, [{ id: targetId, action: "dismiss" }], "a vanished target cannot transfer its confirmation");
        assert.doesNotMatch(paint(), /x again to stop neighbor/);
      } finally {
        disposeBackgroundWorkNavigator(ctx);
        unregisterOther();
        unregister();
      }
    });
  }

  it("renders failed rows with Pi-supported theme colors", () => {
    const seenColors: string[] = [];
    const widgets: unknown[] = [];
    const colorCodes: Record<string, number> = { accent: 36, success: 32, error: 31, warning: 33, dim: 90 };
    const unregister = registerBackgroundWorkProvider({
      id: "background-tasks",
      label: "Background Tasks",
      priority: 20,
      visibleCount: () => 2,
      listRows: () => [
        {
          providerId: "background-tasks",
          id: "failed-task",
          name: "failed task",
          status: "failed",
          statusTone: "failed",
          kind: "watch",
          elapsed: "1s",
          primary: "gh pr checks",
          sortStartedAt: 200,
        },
        {
          providerId: "background-tasks",
          id: "lost-task",
          name: "lost task",
          status: "lost",
          statusTone: "failed",
          kind: "subagent",
          elapsed: "2s",
          primary: "subagent run",
          sortStartedAt: 100,
        },
      ],
      detail: (id) => ({
        providerId: "background-tasks", id, title: "Failed task detail",
        status: "failed", statusTone: "failed", metadata: [],
        evidence: { label: "log", text: "command exited 1" },
      }),
      armCloseLabel: () => "x again to dismiss",
      close: (id) => ({ action: "dismissed", providerId: "background-tasks", id }),
    });

    let component: any;
    const ui = {
      factory: undefined as any,
      theme: {
        fg(color: string, value: string) {
          seenColors.push(color);
          const code = colorCodes[color];
          if (code === undefined) throw new Error(`Unknown theme color: ${color}`);
          return `\x1b[${code}m${value}\x1b[39m`;
        },
      },
      setStatus() {},
      setWidget(_key: string, value: unknown) { widgets.push(value); },
      getEditorComponent() { return this.factory; },
      setEditorComponent(factory: any) { this.factory = factory; },
      custom(factory: any) {
        component = factory({ requestRender() {} }, this.theme, {}, () => undefined);
        return Promise.resolve(null);
      },
    };
    const ctx = { mode: "tui", hasUI: true, ui } as any;

    try {
      ensureBackgroundWorkNavigator(ctx, {
        createDefaultEditor: () => ({ getText: () => "", handleInput() {} }),
        isOpenTrigger: (data) => data === "left",
        matchKey: (data, key) => data === key,
        truncate: (value, width) => value.slice(0, width),
      });

      const renderedWidget = renderWidget(widgets.at(-1), 100, ui.theme).join("\n");
      assert.doesNotMatch(renderedWidget, /background work/);
      assert.match(renderedWidget, /failed/);
      assert.match(renderedWidget, /lost/);
      assert.match(renderedWidget, /\x1b\[90m\s+failed, inspect log\x1b\[39m/);
      assert.match(renderedWidget, /^\x1b\[33mbackground tasks\x1b\[39m$/m, "compact rail should keep the provider lane title visible");
      assert.doesNotMatch(renderedWidget, /^main$/m, "background work is not grouped under a confusing main lane");

      const editor = ui.factory({}, {}, {});
      editor.handleInput("left");
      editor.handleInput("enter");

      seenColors.length = 0;
      const detail = component.render(100).join("\n");
      assert.match(detail, /status\s+\x1b\[31mfailed\x1b\[39m/);
      assert.match(detail, /command exited 1/);
      assert.ok(seenColors.includes("error"), "failed statuses use Pi's error color");
      assert.equal(seenColors.includes("danger"), false, "danger is not a Pi theme color");
    } finally {
      disposeBackgroundWorkNavigator(ctx);
      unregister();
    }
  });

  it("renders running rows as a stable solid dot", () => {
    const unregister = registerBackgroundWorkProvider({
      ...provider("subagents", "Subagents", 10, 300, () => undefined),
      listRows: () => [{
        providerId: "subagents",
        id: "subagent-1",
        name: "reviewer",
        status: "running",
        statusTone: "running",
        kind: "subagent",
        elapsed: "1s",
        primary: "gpt-5.5 · 1.0k tok",
        sortStartedAt: 300,
      }],
    });

    const widgets: unknown[] = [];
    const ui = {
      factory: undefined as any,
      theme: { fg: (color: string, value: string) => color === "accent" ? `\x1b[36m${value}\x1b[39m` : value },
      setStatus() {},
      setWidget(_key: string, value: unknown) { widgets.push(value); },
      getEditorComponent() { return this.factory; },
      setEditorComponent(factory: any) { this.factory = factory; },
      custom() { return Promise.resolve(null); },
    };
    const ctx = { mode: "tui", hasUI: true, ui } as any;

    try {
      ensureBackgroundWorkNavigator(ctx, {
        createDefaultEditor: () => ({ getText: () => "", handleInput() {} }),
        isOpenTrigger: (data) => data === "left",
        matchKey: (data, key) => data === key,
        truncate: (value, width) => value.slice(0, width),
      });

      const first = renderWidget(widgets.at(-1), 100, ui.theme).join("\n");
      const second = renderWidget(widgets.at(-1), 100, ui.theme).join("\n");
      const third = renderWidget(widgets.at(-1), 100, ui.theme).join("\n");

      assert.match(first, /\x1b\[36m●\x1b\[39m\s+reviewer/);
      assert.equal(first, second);
      assert.equal(second, third);
      assert.doesNotMatch(first, /\x1b\[36m[•·◌]\x1b\[39m\s+reviewer|◌/);
    } finally {
      disposeBackgroundWorkNavigator(ctx);
      unregister();
    }
  });

  it("renders the main list as a provider-grouped work rail at the TUI render width", () => {
    const stdoutColumnsDescriptor = Object.getOwnPropertyDescriptor(process.stdout, "columns");
    Object.defineProperty(process.stdout, "columns", { configurable: true, value: 100 });
    const unregisterSubagents = registerBackgroundWorkProvider({
      ...provider("subagents", "Subagents", 10, 200, () => undefined),
      listRows: () => [{
        providerId: "subagents",
        id: "sa-1",
        name: "reviewer",
        model: "grok-4.5",
        effort: "high",
        tool: "bash",
        tokens: "18.2k tok · $0.08",
        status: "running",
        statusTone: "running",
        kind: "subagent",
        elapsed: "1m 04s",
        primary: "18.2k tok · $0.08",
        sortStartedAt: 100,
      }],
    });
    const unregisterTasks = registerBackgroundWorkProvider({
      ...provider("background-tasks", "Background Tasks", 20, 300, () => undefined),
      listRows: () => [{
        providerId: "background-tasks",
        id: "bg-1",
        name: "watch-pr-14-merge",
        command: "#!/usr/bin/env bash\nset -uo pipefail\ngh pr view 14 --repo 1aboveio/pi-better-harness --json state,mergedAt,mergeCommit,statusCheckRollup",
        status: "failed",
        statusTone: "failed",
        kind: "watch",
        elapsed: "2m 18s",
        primary: "gh pr view",
        sortStartedAt: 300,
      }],
    });

    const widgets: unknown[] = [];
    const ui = {
      factory: undefined as any,
      theme: { fg: (_color: string, value: string) => value },
      setStatus() {},
      setWidget(_key: string, value: unknown) { widgets.push(value); },
      getEditorComponent() { return this.factory; },
      setEditorComponent(factory: any) { this.factory = factory; },
      custom() { return Promise.resolve(null); },
    };
    const ctx = { mode: "tui", hasUI: true, ui } as any;

    try {
      ensureBackgroundWorkNavigator(ctx, {
        createDefaultEditor: () => ({ getText: () => "", handleInput() {} }),
        isOpenTrigger: (data) => data === "left",
        matchKey: (data, key) => data === key,
        truncate: (value, width) => value.slice(0, width),
      });
      const lines = renderWidget(widgets.at(-1), 132, ui.theme);
      const text = lines.join("\n");
      assert.equal(lines[0], "", "background work is separated from the preceding widget");
      for (const line of lines) assert.doesNotMatch(line, /[\r\n]/, "widget rows must not contain embedded newlines");
      assert.ok(text.indexOf("reviewer") < text.indexOf("watch-pr-14-merge"), text);
      assert.doesNotMatch(text, /name\s+model\s+tool\s+tokens\s+status\s+elapsed/, "main list should not render table headers");
      assert.doesNotMatch(text, /command\/tool/, "main list should keep command evidence out of the primary row");
      assert.doesNotMatch(text, /background work/);
      assert.match(text, /^subagents$/m);
      assert.match(text, /^background tasks$/m);
      assert.match(text, /← work navigator/);
      assert.doesNotMatch(text, /shortcuts/);
      assert.match(text, /●\s+reviewer\s+grok-4\.5 high · bash · 18\.2k tok/);
      assert.doesNotMatch(text, /\btool bash\b/);

      const subagentRow = lines.find((line) => /●\s+reviewer\s+grok-4\.5 high · bash · 18\.2k tok/.test(line));
      assert.ok(subagentRow, text);
      assert.ok(subagentRow.startsWith("  ●"), "unselected subagent rows reserve the selection-arrow gutter");
      assert.ok(subagentRow.indexOf("●") < subagentRow.indexOf("reviewer"));
      assert.ok(subagentRow.indexOf("reviewer") < subagentRow.indexOf("grok-4.5 high"));
      assert.ok(subagentRow.indexOf("grok-4.5 high") < subagentRow.indexOf("bash"));
      assert.ok(subagentRow.indexOf("bash") < subagentRow.indexOf("18.2k tok"));
      assert.ok(subagentRow.indexOf("18.2k tok") < subagentRow.indexOf("1m 04s"));
      assert.match(subagentRow, /reviewer\s{10,}grok-4\.5 high · bash · 18\.2k tok/);

      const bgRow = lines.find((line) => /✕\s+watch-pr-14-merge\s+failed, inspect log/.test(line));
      assert.ok(bgRow, text);
      assert.ok(bgRow.startsWith("  ✕"), "unselected background-task rows reserve the selection-arrow gutter");
      assert.doesNotMatch(bgRow, /#!\/usr\/bin\/env bash|pipefail/, "raw command should not dominate the rail row");
      assert.ok(bgRow.indexOf("✕") < bgRow.indexOf("watch-pr-14-merge"));
      assert.ok(bgRow.indexOf("watch-pr-14-merge") < bgRow.indexOf("failed, inspect log"));
      assert.ok(bgRow.indexOf("failed, inspect log") < bgRow.indexOf("2m 18s"));

      const editor = ui.factory({}, {}, {});
      editor.handleInput("left");
      const focusedLines = renderWidget(widgets.at(-1), 132, ui.theme);
      assert.match(focusedLines.join("\n"), /↑↓ switch · Enter detail · x stop · Esc unfocus/);
    } finally {
      if (stdoutColumnsDescriptor) Object.defineProperty(process.stdout, "columns", stdoutColumnsDescriptor);
      else Reflect.deleteProperty(process.stdout, "columns");
      disposeBackgroundWorkNavigator(ctx);
      unregisterSubagents();
      unregisterTasks();
    }
  });

  it("keeps operational health facts ahead of model and spend in the work rail", () => {
    const unregister = registerBackgroundWorkProvider({
      ...provider("subagents", "Subagents", 10, 100, () => undefined),
      listRows: () => [{
        providerId: "subagents", id: "sa-failed", name: "reviewer", model: "grok-4.5",
        tokens: "$0.08", status: "failed", statusTone: "failed", kind: "subagent",
        elapsed: "2m", primary: "grok-4.5 · $0.08", facts: ["long bash 1m"], sortStartedAt: 100,
      }],
    });
    const widgets: unknown[] = [];
    const ui = {
      theme: { fg: (_color: string, text: string) => text },
      setStatus() {}, setWidget(_key: string, value: unknown) { widgets.push(value); },
      getEditorComponent() { return undefined; }, setEditorComponent() {},
    };
    const ctx = { mode: "tui", hasUI: true, ui } as any;
    try {
      ensureBackgroundWorkNavigator(ctx, {
        createDefaultEditor: () => ({ getText: () => "", handleInput() {} }),
        isOpenTrigger: () => false, matchKey: (data, key) => data === key,
        truncate: (text, width) => text.slice(0, width),
      });
      const text = renderWidget(widgets.at(-1), 100, ui.theme).join("\n");
      assert.match(text, /reviewer\s+failed · long bash 1m/);
      assert.doesNotMatch(text, /reviewer\s+grok-4\.5 · \$0\.08/);
    } finally {
      disposeBackgroundWorkNavigator(ctx);
      unregister();
    }
  });

  it("moves focus in the same order as the rendered provider sections", () => {
    const unregisterSubagents = registerBackgroundWorkProvider({
      ...provider("subagents", "Subagents", 10, 100, () => undefined),
      listRows: () => [{
        providerId: "subagents",
        id: "sa-older",
        name: "reviewer",
        model: "grok-4.5",
        status: "running",
        statusTone: "running",
        kind: "subagent",
        elapsed: "1m 04s",
        primary: "grok-4.5",
        sortStartedAt: 100,
      }],
    });
    const unregisterTasks = registerBackgroundWorkProvider({
      ...provider("background-tasks", "Background Tasks", 20, 300, () => undefined),
      listRows: () => [{
        providerId: "background-tasks",
        id: "bg-newer",
        name: "watch-pr-merge",
        status: "running",
        statusTone: "running",
        kind: "watch",
        elapsed: "22s",
        primary: "gh pr view",
        sortStartedAt: 300,
      }],
    });

    const widgets: unknown[] = [];
    let component: any;
    const ui = {
      factory: undefined as any,
      theme: { fg: (_color: string, value: string) => value },
      setStatus() {},
      setWidget(_key: string, value: unknown) { widgets.push(value); },
      getEditorComponent() { return this.factory; },
      setEditorComponent(factory: any) { this.factory = factory; },
      custom(factory: any) {
        component = factory({ requestRender() {} }, this.theme, {}, () => undefined);
        return Promise.resolve(null);
      },
    };
    const ctx = { mode: "tui", hasUI: true, ui } as any;

    try {
      ensureBackgroundWorkNavigator(ctx, {
        createDefaultEditor: () => ({ getText: () => "", handleInput() {} }),
        isOpenTrigger: (data) => data === "left",
        matchKey: (data, key) => data === key,
        truncate: (value, width) => value.slice(0, width),
      });

      const visual = renderWidget(widgets.at(-1), 120, ui.theme).join("\n");
      assert.ok(visual.indexOf("reviewer") < visual.indexOf("watch-pr-merge"), visual);

      const editor = ui.factory({}, {}, {});
      editor.handleInput("left");
      let focused = renderWidget(widgets.at(-1), 120, ui.theme).join("\n");
      assert.match(focused, /^› ●\s+reviewer/m, "initial focus should land on the first visible provider section");
      assert.doesNotMatch(focused, /^› 👁\s+watch-pr-merge/m);

      editor.handleInput("down");
      focused = renderWidget(widgets.at(-1), 120, ui.theme).join("\n");
      assert.match(focused, /^› 👁\s+watch-pr-merge/m, "down should move to the next visual section");

      editor.handleInput("up");
      editor.handleInput("enter");
      assert.match(component.render(100).join("\n"), /Subagents detail/);
    } finally {
      disposeBackgroundWorkNavigator(ctx);
      unregisterSubagents();
      unregisterTasks();
    }
  });

  it("selects the main parent row first and Enter opens its detail sheet", () => {
    const unregister = registerBackgroundWorkProvider({
      ...provider("subagents", "Subagents", 10, 100, () => undefined),
      parentRow: () => ({
        providerId: "subagents",
        id: "main",
        name: "main",
        model: "gpt-5.6",
        effort: "high",
        tool: "read",
        tokens: "109.3k tok",
        status: "running",
        statusTone: "running",
        kind: "main agent",
        elapsed: "11m 07s",
        primary: "gpt-5.6 high · tool read · 109.3k tok",
        sortStartedAt: 0,
      }),
    });
    const widgets: unknown[] = [];
    let component: any;
    const ui = {
      factory: undefined as any,
      theme: { fg: (_color: string, value: string) => value },
      setStatus() {},
      setWidget(_key: string, value: unknown) { widgets.push(value); },
      getEditorComponent() { return this.factory; },
      setEditorComponent(factory: any) { this.factory = factory; },
      custom(factory: any) {
        component = factory({ requestRender() {} }, this.theme, {}, () => undefined);
        return Promise.resolve(null);
      },
    };
    const ctx = { mode: "tui", hasUI: true, ui } as any;

    try {
      ensureBackgroundWorkNavigator(ctx, {
        createDefaultEditor: () => ({ getText: () => "", handleInput() {} }),
        isOpenTrigger: (data) => data === "left",
        matchKey: (data, key) => data === key,
        truncate: (value, width) => value.slice(0, width),
      });

      const list = renderWidget(widgets.at(-1), 120, ui.theme).join("\n");
      assert.match(list, /●\s+main\s+gpt-5\.6 high · read · 109\.3k tok/);
      assert.doesNotMatch(list, /\btool read\b/);
      assert.ok(list.indexOf("main") < list.indexOf("Subagents row"), list);

      const editor = ui.factory({}, {}, {});
      editor.handleInput("left");
      const focused = renderWidget(widgets.at(-1), 120, ui.theme).join("\n");
      assert.match(focused, /^› ●\s+main/m, "navigation should start on main");
      editor.handleInput("enter");
      assert.ok(component, "Enter on main opens its detail sheet");
      const sheet = component.render(100).join("\n");
      assert.match(sheet, /main/);
      assert.match(sheet, /← main \(Esc\)/);
      component.handleInput("x");
      assert.match(component.render(100).join("\n"), /main/, "x does not stop or dismiss the main sheet");

      component.handleInput("down");
      assert.match(component.render(100).join("\n"), /Subagents detail/);
      assert.match(renderWidget(widgets.at(-1), 120, ui.theme).join("\n"), /^› ●\s+Subagents row/m);
    } finally {
      disposeBackgroundWorkNavigator(ctx);
      unregister();
    }
  });

  it("refreshes a parent detail when its provider handles m", () => {
    let mode = "adaptive";
    const unregister = registerBackgroundWorkProvider({
      ...provider("subagents", "Subagents", 10, 100, () => undefined),
      parentRow: () => ({
        providerId: "subagents", id: "main", name: "main", status: "running", statusTone: "running",
        kind: "main agent", elapsed: "1m", primary: mode, sortStartedAt: 0,
      }),
      detail: (id) => id === "main" ? {
        providerId: "subagents", id, title: "main", status: "running", statusTone: "running",
        metadata: [{ label: "mode", value: mode }],
        evidence: { label: "delegation", text: "m cycles this session" },
        footerActions: ["m mode"],
      } : null,
      handleDetailInput: (id, data) => {
        if (id !== "main" || data !== "m") return false;
        mode = "coordinator";
        return true;
      },
    });
    let component: any;
    const ui = {
      factory: undefined as any,
      theme: { fg: (_color: string, value: string) => value },
      setStatus() {},
      setWidget() {},
      getEditorComponent() { return this.factory; },
      setEditorComponent(factory: any) { this.factory = factory; },
      custom(factory: any) {
        component = factory({ requestRender() {} }, this.theme, {}, () => undefined);
        return Promise.resolve(null);
      },
    };
    const ctx = { mode: "tui", hasUI: true, ui } as any;
    try {
      ensureBackgroundWorkNavigator(ctx, {
        createDefaultEditor: () => ({ getText: () => "", handleInput() {} }),
        isOpenTrigger: (data) => data === "left",
        matchKey: (data, key) => data === key,
        truncate: (value, width) => value.slice(0, width),
      });
      ui.factory({}, {}, {}).handleInput("left");
      ui.factory({}, {}, {}).handleInput("enter");
      assert.match(component.render(80).join("\n"), /adaptive/);
      assert.match(component.render(80).join("\n"), /m mode/);
      component.handleInput("m");
      assert.match(component.render(80).join("\n"), /coordinator/);
    } finally {
      disposeBackgroundWorkNavigator(ctx);
      unregister();
    }
  });

  it("keeps the navigator mounted while arrow selection replaces only the content region", () => {
    const unregister = registerBackgroundWorkProvider({
      ...provider("subagents", "Subagents", 10, 100, () => undefined),
      parentRow: () => ({
        providerId: "subagents", id: "main", name: "main", status: "running", statusTone: "running",
        kind: "main agent", elapsed: "1m", primary: "foreground", sortStartedAt: 0,
      }),
      listRows: () => [
        { providerId: "subagents", id: "alpha", name: "alpha", status: "running", statusTone: "running", kind: "subagent", elapsed: "2s", primary: "alpha work", sortStartedAt: 200 },
        { providerId: "subagents", id: "beta", name: "beta", status: "running", statusTone: "running", kind: "subagent", elapsed: "1s", primary: "beta work", sortStartedAt: 100 },
      ],
      detail: (id) => ({
        providerId: "subagents", id, title: `${id} detail`, status: "running", statusTone: "running",
        metadata: [], evidence: { label: "output", text: `${id} content` },
      }),
    });
    const widgets: unknown[] = [];
    let component: any;
    let overlayCloses = 0;
    const ui = {
      factory: undefined as any,
      theme: { fg: (_color: string, value: string) => value },
      setStatus() {},
      setWidget(_key: string, value: unknown) { widgets.push(value); },
      getEditorComponent() { return this.factory; },
      setEditorComponent(factory: any) { this.factory = factory; },
      custom(factory: any) {
        component = factory({ requestRender() {} }, this.theme, {}, () => { overlayCloses += 1; });
        return new Promise(() => undefined);
      },
    };
    const ctx = { mode: "tui", hasUI: true, ui } as any;

    try {
      ensureBackgroundWorkNavigator(ctx, {
        createDefaultEditor: () => ({ getText: () => "", handleInput() {} }),
        isOpenTrigger: (data) => data === "left",
        matchKey: (data, key) => data === key,
        truncate: (value, width) => value.slice(0, width),
      });
      const installedWidget = widgets.at(-1);
      const widgetCalls = widgets.length;
      const editor = ui.factory({}, {}, {});

      editor.handleInput("left");
      assert.match(renderWidget(installedWidget, 100, ui.theme).join("\n"), /^› ●\s+main/m);

      editor.handleInput("down");
      let detailScreen = component.render(100).join("\n");
      assert.match(detailScreen, /alpha content/);
      assert.match(detailScreen, /subagents/);
      assert.match(detailScreen, /^› ●\s+alpha/m, "the active detail visibly retains the navigation rail");
      assert.match(renderWidget(installedWidget, 100, ui.theme).join("\n"), /^› ●\s+alpha/m);

      component.handleInput("down");
      detailScreen = component.render(100).join("\n");
      assert.match(detailScreen, /beta content/);
      assert.doesNotMatch(detailScreen, /alpha content/);
      assert.match(detailScreen, /^› ●\s+beta/m, "the visible rail follows detail selection");
      assert.match(renderWidget(installedWidget, 100, ui.theme).join("\n"), /^› ●\s+beta/m);

      component.handleInput("up");
      component.handleInput("up");
      assert.equal(overlayCloses, 0, "selecting main keeps the sheet open");
      assert.match(component.render(100).join("\n"), /main/);
      assert.match(renderWidget(installedWidget, 100, ui.theme).join("\n"), /^› ●\s+main/m);
      assert.equal(widgets.length, widgetCalls, "the navigator widget remains the same mounted component");
    } finally {
      disposeBackgroundWorkNavigator(ctx);
      unregister();
    }
  });

  it("hides a provider section when its active-work policy rejects retained rows", () => {
    const unregister = registerBackgroundWorkProvider({
      ...provider("subagents", "Subagents", 10, 100, () => undefined),
      visibleCount: () => 0,
      listRows: () => [{
        providerId: "subagents", id: "finished", name: "finished", status: "completed", statusTone: "success",
        kind: "subagent", elapsed: "1m", primary: "done", sortStartedAt: 100,
      }],
      showSection: (rows) => rows.some((row) => row.status === "running"),
      parentRow: () => ({
        providerId: "subagents", id: "main", name: "main", status: "running", statusTone: "running",
        kind: "main agent", elapsed: "1m", primary: "foreground", sortStartedAt: 0,
      }),
    });
    const widgets: unknown[] = [];
    const ui = {
      factory: undefined as any,
      theme: { fg: (_color: string, value: string) => value },
      setStatus() {},
      setWidget(_key: string, value: unknown) { widgets.push(value); },
      getEditorComponent() { return this.factory; },
      setEditorComponent(factory: any) { this.factory = factory; },
    };
    const ctx = { mode: "tui", hasUI: true, ui } as any;

    try {
      ensureBackgroundWorkNavigator(ctx, {
        createDefaultEditor: () => ({ getText: () => "", handleInput() {} }),
        isOpenTrigger: (data) => data === "left",
        matchKey: (data, key) => data === key,
        truncate: (value, width) => value.slice(0, width),
      });
      assert.equal(widgets.at(-1), undefined, "the section and its main row are hidden without active subagents");
    } finally {
      disposeBackgroundWorkNavigator(ctx);
      unregister();
    }
  });

  it("renders a single watcher as a compact row until focused", () => {
    const unregister = registerBackgroundWorkProvider({
      ...provider("background-tasks", "Background Tasks", 20, 300, () => undefined),
      listRows: () => [{
        providerId: "background-tasks",
        id: "bg-1",
        name: "watch-ci-1396",
        command: "gh run watch 1396 --exit-status",
        status: "running",
        statusTone: "running",
        kind: "watch",
        elapsed: "23s",
        facts: ["every 1m 00s"],
        primary: "every 1m 00s",
        sortStartedAt: 300,
      }],
    });

    const widgets: unknown[] = [];
    const ui = {
      factory: undefined as any,
      theme: { fg: (_color: string, value: string) => value },
      setStatus() {},
      setWidget(_key: string, value: unknown) { widgets.push(value); },
      getEditorComponent() { return this.factory; },
      setEditorComponent(factory: any) { this.factory = factory; },
      custom() { return Promise.resolve(null); },
    };
    const ctx = { mode: "tui", hasUI: true, ui } as any;

    try {
      ensureBackgroundWorkNavigator(ctx, {
        createDefaultEditor: () => ({ getText: () => "", handleInput() {} }),
        isOpenTrigger: (data) => data === "left",
        matchKey: (data, key) => data === key,
        truncate: (value, width) => value.slice(0, width),
      });

      const lines = renderWidget(widgets.at(-1), 118, ui.theme);
      const text = lines.join("\n");
      assert.doesNotMatch(text, /background work/);
      assert.match(text, /👁\s+watch-ci-1396\s+every 1m 00s\s+23s/);
      assert.doesNotMatch(text, /evidence\s+gh run watch 1396/);
      assert.match(text, /^background tasks$/m, "compact rail should keep the provider lane title visible");
      assert.doesNotMatch(text, /^main$/m, "background work is not grouped under a confusing main lane");

      const editor = ui.factory({}, {}, {});
      editor.handleInput("left");
      const focusedText = renderWidget(widgets.at(-1), 118, ui.theme).join("\n");
      assert.match(focusedText, /↑↓ switch · Enter detail · x stop · Esc unfocus/);
      assert.doesNotMatch(focusedText, /evidence\s+gh run watch 1396/);
    } finally {
      disposeBackgroundWorkNavigator(ctx);
      unregister();
    }
  });

  it("does not render duplicated evidence for a single subagent row", () => {
    const unregister = registerBackgroundWorkProvider({
      ...provider("subagents", "Subagents", 10, 300, () => undefined),
      listRows: () => [{
        providerId: "subagents",
        id: "subagent-1",
        name: "review-545-lifecycle-state-expan",
        model: "gpt-5.5",
        tokens: "8.3k tok (↑6.0k ↓2.3k)",
        status: "completed",
        statusTone: "success",
        kind: "subagent",
        elapsed: "5m 50s",
        primary: "gpt-5.5 · 8.3k tok (↑6.0k ↓2.3k) · $0.1836",
        sortStartedAt: 300,
      }],
    });

    const widgets: unknown[] = [];
    const ui = {
      factory: undefined as any,
      theme: { fg: (_color: string, value: string) => value },
      setStatus() {},
      setWidget(_key: string, value: unknown) { widgets.push(value); },
      getEditorComponent() { return this.factory; },
      setEditorComponent(factory: any) { this.factory = factory; },
      custom() { return Promise.resolve(null); },
    };
    const ctx = { mode: "tui", hasUI: true, ui } as any;

    try {
      ensureBackgroundWorkNavigator(ctx, {
        createDefaultEditor: () => ({ getText: () => "", handleInput() {} }),
        isOpenTrigger: (data) => data === "left",
        matchKey: (data, key) => data === key,
        truncate: (value, width) => value.slice(0, width),
      });

      const text = renderWidget(widgets.at(-1), 132, ui.theme).join("\n");
      assert.match(text, /✓\s+review-545-lifecycle-state-expan/);
      assert.doesNotMatch(text, /evidence\s+gpt-5\.5/);
    } finally {
      disposeBackgroundWorkNavigator(ctx);
      unregister();
    }
  });

  it("keeps distinct subagent tool evidence out of the compact rail", () => {
    const unregister = registerBackgroundWorkProvider({
      ...provider("subagents", "Subagents", 10, 300, () => undefined),
      listRows: () => [{
        providerId: "subagents",
        id: "subagent-1",
        name: "review-545-lifecycle-state-expan",
        model: "gpt-5.5",
        tokens: "8.3k tok (↑6.0k ↓2.3k)",
        status: "running",
        statusTone: "running",
        kind: "subagent",
        elapsed: "5m 50s",
        primary: "gpt-5.5 · 8.3k tok (↑6.0k ↓2.3k) · $0.1836",
        secondary: "tools bash",
        sortStartedAt: 300,
      }],
    });

    const widgets: unknown[] = [];
    const ui = {
      factory: undefined as any,
      theme: { fg: (_color: string, value: string) => value },
      setStatus() {},
      setWidget(_key: string, value: unknown) { widgets.push(value); },
      getEditorComponent() { return this.factory; },
      setEditorComponent(factory: any) { this.factory = factory; },
      custom() { return Promise.resolve(null); },
    };
    const ctx = { mode: "tui", hasUI: true, ui } as any;

    try {
      ensureBackgroundWorkNavigator(ctx, {
        createDefaultEditor: () => ({ getText: () => "", handleInput() {} }),
        isOpenTrigger: (data) => data === "left",
        matchKey: (data, key) => data === key,
        truncate: (value, width) => value.slice(0, width),
      });

      const text = renderWidget(widgets.at(-1), 132, ui.theme).join("\n");
      assert.match(text, /●\s+review-545-lifecycle-state-expan/);
      assert.doesNotMatch(text, /evidence\s+tools bash/);

      const editor = ui.factory({}, {}, {});
      editor.handleInput("left");
      const focusedText = renderWidget(widgets.at(-1), 132, ui.theme).join("\n");
      assert.match(focusedText, /↑↓ switch · Enter detail · x stop · Esc unfocus/);
      assert.doesNotMatch(focusedText, /evidence\s+tools bash/);
    } finally {
      disposeBackgroundWorkNavigator(ctx);
      unregister();
    }
  });

  for (const delayed of [false, true]) it(`opens detail only as an overlay with a 25/10 rolling tail and default-expanded command (delayed=${delayed})`, () => {
    let detailReady = !delayed;
    const detailCalls: Array<number | undefined> = [];
    const unregister = registerBackgroundWorkProvider({
      id: "background-tasks",
      label: "Background Tasks",
      priority: 20,
      visibleCount: () => 1,
      listRows: () => [{
        providerId: "background-tasks",
        id: "bg-1",
        name: "watch-pr-14-merge",
        command: "gh pr view 14 --repo 1aboveio/pi-better-harness --json state,mergedAt,mergeCommit,statusCheckRollup",
        status: "running",
        statusTone: "running",
        kind: "watch",
        elapsed: "2m 18s",
        primary: "gh pr view",
        sortStartedAt: 300,
      }],
      detail: (_id, _now, options) => {
        detailCalls.push(options?.logTailLines);
        if (!detailReady) return null;
        return {
          providerId: "background-tasks",
          id: "bg-1",
          title: "watch-pr-14-merge",
          status: "running",
          statusTone: "running",
          metadata: [{ label: "provider", value: "Background Tasks" }],
          foldedSections: [{
            id: "command",
            label: "command",
            text: "gh pr view 14 --repo 1aboveio/pi-better-harness --json state,mergedAt,mergeCommit,statusCheckRollup",
            collapsedText: "#!/usr/bin/env bash\nset -uo pipefail\ngh pr view 14 --repo 1aboveio/pi-better-harness --json state,mergedAt,mergeCommit,statusCheckRollup",
            expandedByDefault: true,
          }],
          evidence: { label: "log tail", text: `latest ${options?.logTailLines ?? 0}` },
          footerActions: ["x stop"],
        };
      },
      armCloseLabel: () => "x again to stop",
      close: (id) => ({ action: "stopped", providerId: "background-tasks", id }),
    });

    let component: any;
    let customOptions: any;
    const widgets: Array<[string, unknown]> = [];
    const ui = {
      factory: undefined as any,
      theme: { fg: (_color: string, value: string) => value },
      setStatus() {},
      setWidget(key: string, value: unknown) { widgets.push([key, value]); },
      getEditorComponent() { return this.factory; },
      setEditorComponent(factory: any) { this.factory = factory; },
      custom(factory: any, options: any) {
        customOptions = options;
        component = factory({ requestRender() {} }, this.theme, {}, () => undefined);
        return Promise.resolve(null);
      },
    };
    const ctx = { mode: "tui", hasUI: true, ui } as any;

    try {
      const nativeEditorLines = ["─".repeat(72), "", "─".repeat(72)];
      ensureBackgroundWorkNavigator(ctx, {
        createDefaultEditor: () => ({ getText: () => "", handleInput() {}, render: () => nativeEditorLines }),
        isOpenTrigger: (data) => data === "left",
        matchKey: (data, key) => data === key,
        truncate: (value, width) => value.slice(0, width),
      });
      const editor = ui.factory({}, {}, {});
      editor.handleInput("left");
      editor.handleInput("enter");

      if (delayed) {
        assert.doesNotMatch(component.render(72).join("\n"), /Enter collapse/);
        detailReady = true;
        component.refreshDetail();
      }

      const overlayOptions = customOptions?.overlayOptions?.();
      const { visible, ...layoutOptions } = overlayOptions;
      const navigatorRows = renderWidget(widgets.at(-1)?.[1], 72, ui.theme).length;
      const bottomMargin = 0;
      assert.equal(customOptions?.overlay, true);
      assert.equal(typeof visible, "function");
      const topMargin = 0;
      assert.equal(visible(120, 40), true);
      assert.deepEqual(layoutOptions, {
        anchor: "top-left",
        width: "100%",
        maxHeight: "100%",
        margin: { top: topMargin, right: 0, bottom: bottomMargin, left: 0 },
      });

      let renderedLines = component.render(72);
      assert.equal(renderedLines.length, 40 - bottomMargin, "detail overlay should own the full terminal height");
      const railStart = renderedLines.length - navigatorRows - nativeEditorLines.length;
      assert.match(renderedLines.slice(railStart, -nativeEditorLines.length).join("\n"), /↑↓ switch/, "the persistent navigator remains above the input");
      assert.doesNotMatch(
        renderedLines.slice(Math.max(0, railStart - 3), railStart).join("\n"),
        /← back|^─+$/m,
        "detail overlay must not add a second bottom footer above the persistent navigator",
      );
      assert.equal(
        renderedLines.filter((line: string) => line === "─".repeat(72)).length,
        2,
        "the full-height overlay must paint exactly one input box",
      );
      assert.deepEqual(renderedLines.slice(-nativeEditorLines.length), nativeEditorLines, "the input box is flush with the bottom of the detail overlay");
      for (const line of renderedLines) assert.doesNotMatch(line, /[\r\n]/, "detail rows must not contain embedded newlines");
      let rendered = renderedLines.join("\n");
      assert.equal(detailCalls.at(-1), 25);
      assert.match(rendered, /log tail · latest 25 rows/);
      assert.match(rendered, /command/);
      assert.match(rendered, /statusCheckRollup/);
      assert.doesNotMatch(rendered, /command.*folded/);

      component.handleInput("l");
      renderedLines = component.render(72);
      rendered = renderedLines.join("\n");
      assert.equal(detailCalls.at(-1), 10);
      assert.match(rendered, /log tail · latest 10 rows/);
      assert.match(rendered, /latest 10/);

      component.handleInput("enter");
      rendered = component.render(120).join("\n");
      assert.match(rendered, /command.*folded/);
      component.refreshDetail();
      assert.match(component.render(120).join("\n"), /command.*folded/, "observation refresh preserves the user's collapse choice");


      component.handleInput("l");
      assert.equal(detailCalls.at(-1), 25);
    } finally {
      disposeBackgroundWorkNavigator(ctx);
      unregister();
    }
  });

  it("keeps every metadata line and the newest log rows that fit when the 25-row tail exceeds the terminal height", () => {
    const log = Array.from({ length: 40 }, (_, i) => `log-row-${String(i + 1).padStart(2, "0")}`).join("\n");
    const unregister = registerBackgroundWorkProvider({
      id: "background-tasks",
      label: "Background Tasks",
      priority: 20,
      visibleCount: () => 1,
      listRows: () => [{
        providerId: "background-tasks",
        id: "bg-tall",
        name: "tall-log",
        status: "running",
        statusTone: "running",
        kind: "process",
        elapsed: "1m",
        primary: "npm test",
        sortStartedAt: 300,
      }],
      detail: (_id, _now, options) => ({
        providerId: "background-tasks",
        id: "bg-tall",
        title: "tall-log",
        status: "running",
        statusTone: "running",
        metadata: ["provider", "kind", "elapsed", "cwd", "pid", "pgid"].map((label) => ({ label, value: label })),
        foldedSections: [{ id: "command", label: "command", text: "npm test", expandedByDefault: true }],
        evidence: { label: "log tail", text: log.split("\n").slice(-(options?.logTailLines ?? 10)).join("\n") },
        footerActions: ["x stop"],
      }),
      armCloseLabel: () => "x again to stop",
      close: (id) => ({ action: "stopped", providerId: "background-tasks", id }),
    });

    let component: any;
    let customOptions: any;
    const ui = {
      factory: undefined as any,
      theme: { fg: (_color: string, value: string) => value },
      setStatus() {},
      setWidget() {},
      getEditorComponent() { return this.factory; },
      setEditorComponent(factory: any) { this.factory = factory; },
      custom(factory: any, options: any) {
        customOptions = options;
        component = factory({ requestRender() {} }, this.theme, {}, () => undefined);
        return Promise.resolve(null);
      },
    };
    const ctx = { mode: "tui", hasUI: true, ui } as any;

    try {
      ensureBackgroundWorkNavigator(ctx, {
        createDefaultEditor: () => ({ getText: () => "", handleInput() {}, render: () => ["─".repeat(72), "", "─".repeat(72)] }),
        isOpenTrigger: (data) => data === "left",
        matchKey: (data, key) => data === key,
        truncate: (value, width) => value.slice(0, width),
      });
      const editor = ui.factory({}, {}, {});
      editor.handleInput("left");
      editor.handleInput("enter");
      const assertTail = (height: number, header: RegExp, expectedRows: number) => {
        assert.equal(customOptions?.overlayOptions?.().visible(72, height), true);
        const renderedLines: string[] = component.render(72);
        const rendered = renderedLines.join("\n");
        assert.equal(renderedLines.length, height);
        assert.match(rendered, header);
        for (const label of ["provider", "kind", "elapsed", "cwd", "pid", "pgid"]) {
          assert.match(rendered, new RegExp(`^   ${label}\\s`, "m"), `${label} metadata must stay visible at ${height} rows`);
        }
        const rows = [...rendered.matchAll(/log-row-(\d{2})/g)].map((match) => Number(match[1]));
        const newest = Array.from({ length: expectedRows }, (_, i) => 41 - expectedRows + i);
        assert.deepEqual(rows, newest, `${height}-row terminal shows the newest ${expectedRows} log rows`);
      };

      // Rows left for the tail = height - 16 fixed detail rows (title, actions, status, 6 metadata,
      // command section, blanks, log header) - 7 rail/input rows. The tail size is a cap, not a guarantee.
      assertTail(24, /log tail · latest 25 rows/, 1);
      assertTail(40, /log tail · latest 25 rows/, 17);
      assertTail(60, /log tail · latest 25 rows/, 25);

      component.handleInput("l");
      assertTail(60, /log tail · latest 10 rows/, 10);
      assertTail(24, /log tail · latest 10 rows/, 1);
    } finally {
      disposeBackgroundWorkNavigator(ctx);
      unregister();
    }
  });

  it("folds output evidence by default and expands it into wrapped rows", () => {
    const output = [
      "The live/current technical partition is `2026-07-26`, so July can only be safely evaluated with production data that has already landed and been reconciled.",
      "row-02 context",
      "row-03 context",
      "row-04 context",
      "row-05 context",
      "row-06 context",
      "row-07 context",
      "row-08 context",
      "row-09 context",
      "row-10 context",
      "row-11 visible after more",
      "row-12 visible after more",
    ].join("\n");
    const unregister = registerBackgroundWorkProvider({
      id: "subagents",
      label: "Subagents",
      priority: 10,
      visibleCount: () => 1,
      listRows: () => [{
        providerId: "subagents",
        id: "sa-1",
        name: "backfill-2025-2026-act",
        model: "gpt-5.5",
        tool: "bash",
        tokens: "27.7k tok",
        status: "running",
        statusTone: "running",
        kind: "subagent",
        elapsed: "52m 29s",
        primary: "bash · 27.7k tok",
        sortStartedAt: 300,
      }],
      detail: () => ({
        providerId: "subagents",
        id: "sa-1",
        title: "backfill-2025-2026-act",
        status: "running",
        statusTone: "running",
        subtitle: "current tool bash",
        metadata: [{ label: "provider", value: "Subagents" }],
        evidence: { label: "output", text: output },
        footerActions: ["x stop"],
      }),
      armCloseLabel: () => "x again to stop",
      close: (id) => ({ action: "stopped", providerId: "subagents", id }),
    });

    let component: any;
    const ui = {
      factory: undefined as any,
      theme: { fg: (_color: string, value: string) => value },
      setStatus() {},
      setWidget() {},
      getEditorComponent() { return this.factory; },
      setEditorComponent(factory: any) { this.factory = factory; },
      custom(factory: any) {
        component = factory({ requestRender() {} }, this.theme, {}, () => undefined);
        return Promise.resolve(null);
      },
    };
    const ctx = { mode: "tui", hasUI: true, ui } as any;

    try {
      ensureBackgroundWorkNavigator(ctx, {
        createDefaultEditor: () => ({ getText: () => "", handleInput() {} }),
        isOpenTrigger: (data) => data === "left",
        matchKey: (data, key) => data === key,
        truncate: (value, width) => value.slice(0, width),
      });
      const editor = ui.factory({}, {}, {});
      editor.handleInput("left");
      editor.handleInput("enter");

      let renderedLines = component.render(54);
      let rendered = renderedLines.join("\n");
      assert.match(rendered, /Enter expand/);
      assert.match(rendered, /output · folded/);
      assert.match(rendered, /folded/);
      assert.doesNotMatch(rendered, /row-11 visible after more/);

      component.handleInput("enter");
      renderedLines = component.render(54);
      rendered = renderedLines.join("\n");
      assert.match(rendered, /Enter collapse/);
      assert.match(rendered, /output · showing (\d+)\/\1 rows/);
      assert.match(rendered, /July can only be safely\n\s+evaluated/);
      assert.match(rendered, /row-12 visible after more/);
      for (const line of renderedLines) assert.ok(visibleWidth(line) <= 54, `line exceeds width: ${line}`);

      component.handleInput("l");
      rendered = component.render(54).join("\n");
      assert.match(rendered, /output · showing 10\/\d+ rows/);
      assert.doesNotMatch(rendered, /row-11 visible after more/);
    } finally {
      disposeBackgroundWorkNavigator(ctx);
      unregister();
    }
  });

  it("renders transcript evidence as a latest-25 tail by default", () => {
    const transcript = Array.from({ length: 12 }, (_, i) => `line-${String(i + 1).padStart(2, "0")}`).join("\n");
    const unregister = registerBackgroundWorkProvider({
      id: "subagents",
      label: "Subagents",
      priority: 10,
      visibleCount: () => 1,
      listRows: () => [{
        providerId: "subagents",
        id: "sa-transcript",
        name: "tail-reader",
        status: "running",
        statusTone: "running",
        kind: "subagent",
        elapsed: "10s",
        primary: "subagent run",
        sortStartedAt: 300,
      }],
      detail: () => ({
        providerId: "subagents",
        id: "sa-transcript",
        title: "tail-reader",
        status: "running",
        statusTone: "running",
        metadata: [{ label: "provider", value: "Subagents" }],
        evidence: { label: "transcript", text: transcript },
        footerActions: ["x stop"],
      }),
      armCloseLabel: () => "x again to stop",
      close: (id) => ({ action: "stopped", providerId: "subagents", id }),
    });

    let component: any;
    const ui = {
      factory: undefined as any,
      theme: { fg: (_color: string, value: string) => value },
      setStatus() {},
      setWidget() {},
      getEditorComponent() { return this.factory; },
      setEditorComponent(factory: any) { this.factory = factory; },
      custom(factory: any) {
        component = factory({ requestRender() {} }, this.theme, {}, () => undefined);
        return Promise.resolve(null);
      },
    };
    const ctx = { mode: "tui", hasUI: true, ui } as any;

    try {
      ensureBackgroundWorkNavigator(ctx, {
        createDefaultEditor: () => ({ getText: () => "", handleInput() {} }),
        isOpenTrigger: (data) => data === "left",
        matchKey: (data, key) => data === key,
        truncate: (value, width) => value.slice(0, width),
      });
      const editor = ui.factory({}, {}, {});
      editor.handleInput("left");
      editor.handleInput("enter");

      let rendered = component.render(80).join("\n");
      assert.doesNotMatch(rendered, /Enter expand|transcript · folded/);
      assert.match(rendered, /transcript · latest 25 rows/);
      assert.match(rendered, /line-01/);
      assert.match(rendered, /line-12/);

      component.handleInput("l");
      rendered = component.render(80).join("\n");
      assert.match(rendered, /transcript · latest 10 rows/);
      assert.doesNotMatch(rendered, /line-01|line-02/);
      assert.match(rendered, /line-03/);
      assert.match(rendered, /line-12/);
    } finally {
      disposeBackgroundWorkNavigator(ctx);
      unregister();
    }
  });

  it("keeps metadata, multiline diagnostics, and the newest transcript rows within constrained detail viewports", () => {
    let transcriptDiagnostic: string | undefined;
    const transcriptRows = Array.from({ length: 30 }, (_, i) => ` transcript-${String(i + 1).padStart(2, "0")}`);
    const unregister = registerBackgroundWorkProvider({
      id: "subagents",
      label: "Subagents",
      priority: 10,
      visibleCount: () => 1,
      listRows: () => [{
        providerId: "subagents",
        id: "sa-structured-transcript",
        name: "structured-tail-reader",
        status: "running",
        statusTone: "running",
        kind: "subagent",
        elapsed: "10s",
        primary: "subagent run",
        sortStartedAt: 300,
      }],
      detail: () => ({
        providerId: "subagents",
        id: "sa-structured-transcript",
        title: "structured-tail-reader",
        transcriptDiagnostic,
        status: "running",
        statusTone: "running",
        metadata: [
          { label: "provider", value: "Subagents" },
          { label: "model", value: "gpt-5.5 · effort high" },
          { label: "elapsed", value: "10s" },
          { label: "tools", value: "current read" },
          { label: "spend", value: "1.2k tok" },
          { label: "pid", value: "123" },
          { label: "pgid", value: "123" },
        ],
        evidence: { label: "transcript", text: "fallback should not render" },
        transcript: [],
        footerActions: ["x stop"],
      }),
      armCloseLabel: () => "x again to stop",
      close: (id) => ({ action: "stopped", providerId: "subagents", id }),
    });

    let component: any;
    let customOptions: any;
    const ui = {
      factory: undefined as any,
      theme: { fg: (_color: string, value: string) => value },
      setStatus() {},
      setWidget() {},
      getEditorComponent() { return this.factory; },
      setEditorComponent(factory: any) { this.factory = factory; },
      custom(factory: any, options: any) {
        customOptions = options;
        component = factory({ requestRender() {} }, this.theme, {}, () => undefined);
        return Promise.resolve(null);
      },
    };
    const ctx = { mode: "tui", hasUI: true, ui } as any;

    try {
      ensureBackgroundWorkNavigator(ctx, {
        createDefaultEditor: () => ({ getText: () => "", handleInput() {} }),
        isOpenTrigger: (data) => data === "left",
        matchKey: (data, key) => data === key,
        truncate: (value, width) => value.slice(0, width),
        createTranscriptComponent: () => ({ render: () => transcriptRows, invalidate() {} }),
      });
      ensureBackgroundWorkNavigator(ctx, {
        createDefaultEditor: () => ({ getText: () => "", handleInput() {} }),
        isOpenTrigger: (data) => data === "left",
        matchKey: (data, key) => data === key,
        truncate: (value, width) => value.slice(0, width),
      });
      const editor = ui.factory({}, {}, {});
      editor.handleInput("left");
      editor.handleInput("enter");
      const visible = customOptions?.overlayOptions?.().visible;
      assert.equal(typeof visible, "function");
      assert.equal(visible(80, 24), true);

      const metadataLabels = ["provider", "model", "elapsed", "tools", "spend", "pid", "pgid"];
      const assertTail = (height: number, header: RegExp, expectedRows: number) => {
        assert.equal(visible(80, height), true);
        const renderedLines: string[] = component.render(80);
        const rendered = renderedLines.join("\n");
        assert.equal(renderedLines.length, height);
        for (const line of renderedLines) {
          assert.doesNotMatch(line, /[\r\n]/, "each rendered row must occupy exactly one physical terminal row");
          assert.ok(visibleWidth(line) <= 80, "each rendered row must fit the terminal width");
        }
        assert.match(rendered, header);
        assert.doesNotMatch(rendered, /fallback should not render/);
        for (const label of metadataLabels) {
          assert.match(rendered, new RegExp(`^   ${label}\\s`, "m"), `${label} metadata must stay visible at ${height} rows`);
        }
        const rows = [...rendered.matchAll(/transcript-(\d{2})/g)].map((match) => Number(match[1]));
        const newest = Array.from({ length: expectedRows }, (_, i) => 31 - expectedRows + i);
        assert.deepEqual(rows, newest, `${height}-row terminal shows the newest ${expectedRows} transcript rows`);
      };

      // Rows left for the tail = height - 14 fixed detail rows (title, actions, status, 7 metadata,
      // blanks, section header) - 7 rail/input rows. The tail size is a cap, not a guarantee.
      assertTail(24, /transcript · latest 25 rows/, 3);
      assertTail(40, /transcript · latest 25 rows/, 19);
      assertTail(60, /transcript · latest 25 rows/, 25);

      component.handleInput("l");
      assertTail(60, /transcript · latest 10 rows/, 10);
      assertTail(24, /transcript · latest 10 rows/, 3);

      for (const separator of ["\n", "\r\n", "\r"]) {
        transcriptDiagnostic = `No failures need action (history)${separator}Showing the latest 2.0 MB of the transcript.`;
        component.showDetail("subagents:sa-structured-transcript");
        assertTail(24, /transcript · latest 10 rows/, 1);
        assertTail(40, /transcript · latest 10 rows/, 10);
        const lines: string[] = component.render(80);
        const diagnosticIndex = lines.findIndex((line) => line.includes("No failures need action"));
        assert.equal(lines[diagnosticIndex], "   No failures need action (history)");
        assert.equal(lines[diagnosticIndex + 1], "   Showing the latest 2.0 MB of the transcript.");
      }
      component.handleInput("l");
      assertTail(40, /transcript · latest 25 rows/, 17);
    } finally {
      disposeBackgroundWorkNavigator(ctx);
      unregister();
    }
  });

  it("keeps CJK task titles within the terminal column limit", () => {
    const taskProvider = provider("background-tasks", "Background Tasks", 20, 300, () => undefined);
    const unregister = registerBackgroundWorkProvider({
      ...taskProvider,
      listRows: () => taskProvider.listRows(0).map((row) => ({
        ...row,
        name: "检查后台任务的运行状态和日志输出".repeat(3),
      })),
    });
    const widgets: unknown[] = [];
    const ui = {
      factory: undefined as any,
      theme: { fg: (_color: string, value: string) => value },
      setStatus() {},
      setWidget(_key: string, value: unknown) { widgets.push(value); },
      getEditorComponent() { return this.factory; },
      setEditorComponent(factory: any) { this.factory = factory; },
      custom() { return Promise.resolve(null); },
    };
    const ctx = { mode: "tui", hasUI: true, ui } as any;
    try {
      ensureBackgroundWorkNavigator(ctx, {
        createDefaultEditor: () => ({ getText: () => "", handleInput() {} }),
        isOpenTrigger: (data) => data === "left",
        matchKey: (data, key) => data === key,
        truncate: truncateToWidth,
      });
      for (const width of [40, 80, 132]) {
        const lines = renderWidget(widgets.at(-1), width, ui.theme);
        assert.match(lines.join("\n"), /检查/);
        for (const line of lines) {
          assert.ok(visibleWidth(line) <= width, `${visibleWidth(line)} columns exceed ${width}: ${line}`);
        }
      }
    } finally {
      disposeBackgroundWorkNavigator(ctx);
      unregister();
    }
  });

  it("wraps Unicode log rows without losing text or splitting graphemes", () => {
    for (const source of [
      "甲乙丙丁戊己庚辛壬癸子丑寅卯辰巳",
      "abc中文👩‍💻e\u0301🇨🇳".repeat(4),
      "\u001b[31m甲乙丙丁戊己庚辛壬癸子丑寅卯辰巳\u001b[0m",
    ]) {
      for (const width of [8, 9, 14, 20]) {
        const rows = wrapLogText(source, width);
        assert.equal(rows.join(""), source);
        for (const row of rows) assert.ok(visibleWidth(row) <= width, JSON.stringify({ row, width }));
        const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
        assert.deepEqual(
          rows.flatMap((row) => [...segmenter.segment(row)].map(({ segment }) => segment)),
          [...segmenter.segment(source)].map(({ segment }) => segment),
        );
      }
    }
  });

  it("wraps deeply indented CJK logs with room for a full character", () => {
    const content = "甲乙丙丁戊己庚辛壬癸";
    const rows = wrapLogText(" ".repeat(12) + content, 8);
    assert.equal(rows.map((row) => row.trimStart()).join(""), content);
    assert.ok(rows.every((row) => visibleWidth(row) <= 8), rows.join("\n"));
  });

  it("wraps tool-call log rows without truncating long paths", () => {
    const path = "/Users/exoulster/projects/pi-better-harness/packages/pi-better-subagents/shared-navigator.ts";
    const source = `tool read {\"path\":\"${path}\",\"offset\":880}`;
    const rows = wrapLogText(source, 32);

    assert.ok(rows.length > 2, rows.join("\n"));
    assert.ok(rows.every((row) => row.length <= 32), rows.join("\n"));
    assert.equal(rows.join("").replace(/\s+/g, ""), source.replace(/\s+/g, ""));
    assert.match(rows.join(""), /shared-navigator\.ts/);
  });

  it("keeps a closed detail's keyboard out of a hidden list: opens the next row's detail, then hands focus back", () => {
    const live = new Set(["alpha", "beta", "gamma"]);
    const closed: string[] = [];
    const unregister = registerBackgroundWorkProvider({
      ...provider("subagents", "Subagents", 10, 100, () => undefined),
      parentRow: () => ({
        providerId: "subagents", id: "main", name: "main", status: "running", statusTone: "running",
        kind: "main agent", elapsed: "1m", primary: "foreground", sortStartedAt: 0,
      }),
      listRows: () => ["alpha", "beta", "gamma"].filter((id) => live.has(id)).map((id, i) => ({
        providerId: "subagents", id, name: id, status: "running", statusTone: "running" as const,
        kind: "subagent", elapsed: "1s", primary: `${id} work`, sortStartedAt: 300 - i,
      })),
      detail: (id) => ({
        providerId: "subagents", id, title: `${id} detail`, status: "running", statusTone: "running",
        metadata: [], evidence: { label: "output", text: `${id} content` },
      }),
      close: (id) => {
        closed.push(id);
        live.delete(id);
        return { action: "stopped", providerId: "subagents", id, status: "cancelled" };
      },
    });
    const widgets: unknown[] = [];
    let component: any;
    let overlayCloses = 0;
    const typed: string[] = [];
    const ui = {
      factory: undefined as any,
      theme: { fg: (_color: string, value: string) => value },
      setStatus() {},
      setWidget(_key: string, value: unknown) { widgets.push(value); },
      getEditorComponent() { return this.factory; },
      setEditorComponent(factory: any) { this.factory = factory; },
      custom(factory: any) {
        component = factory({ requestRender() {} }, this.theme, {}, () => { overlayCloses += 1; });
        return new Promise(() => undefined);
      },
    };
    const ctx = { mode: "tui", hasUI: true, ui } as any;

    try {
      ensureBackgroundWorkNavigator(ctx, {
        createDefaultEditor: () => ({ getText: () => "", handleInput(data: string) { typed.push(data); } }),
        isOpenTrigger: (data) => data === "left",
        matchKey: (data, key) => data === key,
        truncate: (value, width) => value.slice(0, width),
      });
      const editor = ui.factory({}, {}, {});
      editor.handleInput("left");
      editor.handleInput("down");
      editor.handleInput("down");
      assert.match(component.render(100).join("\n"), /beta content/);

      // Closing the middle row opens the next row below it.
      component.handleInput("x");
      component.handleInput("x");
      assert.deepEqual(closed, ["beta"]);
      let screen = component.render(100).join("\n");
      assert.match(screen, /gamma content/, "the next row's detail replaces the closed one");
      assert.doesNotMatch(screen, /Work · |↑↓ select/, "no list-mode overlay remains after a confirmed close");
      assert.match(renderWidget(widgets.at(-1), 100, ui.theme).join("\n"), /^› ●\s+gamma/m);
      assert.equal(overlayCloses, 0);

      // Closing the last row falls back to the previous one.
      component.handleInput("x");
      component.handleInput("x");
      assert.deepEqual(closed, ["beta", "gamma"]);
      screen = component.render(100).join("\n");
      assert.match(screen, /alpha content/, "with nothing below, the previous row's detail opens");
      assert.doesNotMatch(screen, /Work · |↑↓ select/);

      // Closing the only remaining row closes the overlay and returns keys to the editor.
      component.handleInput("x");
      component.handleInput("x");
      assert.deepEqual(closed, ["beta", "gamma", "alpha"]);
      assert.equal(overlayCloses, 1, "no closable row remains, so the overlay closes");
      assert.doesNotMatch(renderWidget(widgets.at(-1), 100, ui.theme).join("\n"), /^› /m, "the rail is unfocused");
      for (const key of ["h", "x", "i"]) editor.handleInput(key);
      assert.deepEqual(typed, ["h", "x", "i"], "typed text reaches the editor after the close");
    } finally {
      disposeBackgroundWorkNavigator(ctx);
      unregister();
    }
  });

  it("keeps expanded output within the detail viewport and counts only the rows it shows", () => {
    const output = Array.from({ length: 40 }, (_, i) => `out-row-${String(i + 1).padStart(2, "0")}`).join("\n");
    const unregister = registerBackgroundWorkProvider({
      ...provider("subagents", "Subagents", 10, 100, () => undefined),
      detail: (id) => ({
        providerId: "subagents", id, title: "expanded output", status: "running", statusTone: "running",
        metadata: [{ label: "provider", value: "Subagents" }],
        evidence: { label: "output", text: output },
      }),
    });
    let component: any;
    let customOptions: any;
    const ui = {
      factory: undefined as any,
      theme: { fg: (_color: string, value: string) => value },
      setStatus() {},
      setWidget() {},
      getEditorComponent() { return this.factory; },
      setEditorComponent(factory: any) { this.factory = factory; },
      custom(factory: any, options: any) {
        customOptions = options;
        component = factory({ requestRender() {} }, this.theme, {}, () => undefined);
        return Promise.resolve(null);
      },
    };
    const ctx = { mode: "tui", hasUI: true, ui } as any;

    try {
      ensureBackgroundWorkNavigator(ctx, {
        createDefaultEditor: () => ({ getText: () => "", handleInput() {}, render: () => ["─".repeat(72), "", "─".repeat(72)] }),
        isOpenTrigger: (data) => data === "left",
        matchKey: (data, key) => data === key,
        truncate: (value, width) => value.slice(0, width),
      });
      const editor = ui.factory({}, {}, {});
      editor.handleInput("left");
      editor.handleInput("enter");
      component.handleInput("enter");
      for (const height of [20, 24, 60]) {
        assert.equal(customOptions.overlayOptions().visible(72, height), true);
        const lines: string[] = component.render(72);
        const rendered = lines.join("\n");
        assert.equal(lines.length, height, `${height}-row terminal`);
        const header = rendered.match(/output · showing (\d+)\/40 rows/);
        assert.ok(header, rendered);
        const rows = [...rendered.matchAll(/out-row-(\d{2})/g)].map((match) => Number(match[1]));
        assert.equal(rows.length, Number(header[1]), `${height}-row terminal: the header counts only visible rows`);
        assert.deepEqual(rows, Array.from({ length: rows.length }, (_, i) => i + 1), "rows start from the head");
        assert.ok(rows.length <= 25);
      }
    } finally {
      disposeBackgroundWorkNavigator(ctx);
      unregister();
    }
  });

  it("never renders more lines than a terminal shorter than the rail and editor", () => {
    const unregister = registerBackgroundWorkProvider(provider("subagents", "Subagents", 10, 100, () => undefined));
    let component: any;
    let customOptions: any;
    const ui = {
      factory: undefined as any,
      theme: { fg: (_color: string, value: string) => value },
      setStatus() {},
      setWidget() {},
      getEditorComponent() { return this.factory; },
      setEditorComponent(factory: any) { this.factory = factory; },
      custom(factory: any, options: any) {
        customOptions = options;
        component = factory({ requestRender() {} }, this.theme, {}, () => undefined);
        return Promise.resolve(null);
      },
    };
    const ctx = { mode: "tui", hasUI: true, ui } as any;

    try {
      ensureBackgroundWorkNavigator(ctx, {
        createDefaultEditor: () => ({ getText: () => "", handleInput() {}, render: () => ["─".repeat(60), "", "─".repeat(60)] }),
        isOpenTrigger: (data) => data === "left",
        matchKey: (data, key) => data === key,
        truncate: (value, width) => value.slice(0, width),
      });
      const editor = ui.factory({}, {}, {});
      editor.handleInput("left");
      editor.handleInput("enter");
      for (let height = 3; height <= 12; height += 1) {
        customOptions.overlayOptions().visible(60, height);
        const lines: string[] = component.render(60);
        assert.ok(lines.length <= height, `${height}-row terminal rendered ${lines.length} lines`);
        assert.match(lines.at(-1) ?? "", /^─+$/, `${height}-row terminal keeps the input frame at the bottom`);
      }
    } finally {
      disposeBackgroundWorkNavigator(ctx);
      unregister();
    }
  });

  it("reuses the mounted detail overlay when the main list moves while it is unfocused", () => {
    const unregister = registerBackgroundWorkProvider({
      ...provider("subagents", "Subagents", 10, 100, () => undefined),
      parentRow: () => ({
        providerId: "subagents", id: "main", name: "main", status: "running", statusTone: "running",
        kind: "main agent", elapsed: "1m", primary: "foreground", sortStartedAt: 0,
      }),
      listRows: () => ["alpha", "beta", "gamma"].map((id, i) => ({
        providerId: "subagents", id, name: id, status: "running", statusTone: "running" as const,
        kind: "subagent", elapsed: "1s", primary: `${id} work`, sortStartedAt: 300 - i,
      })),
      detail: (id) => ({
        providerId: "subagents", id, title: `${id} detail`, status: "running", statusTone: "running",
        metadata: [], evidence: { label: "output", text: `${id} content` },
      }),
    });
    const mounted: any[] = [];
    let focusCalls = 0;
    const unfocusTargets: unknown[] = [];
    const typed: string[] = [];
    const ui = {
      factory: undefined as any,
      theme: { fg: (_color: string, value: string) => value },
      setStatus() {},
      setWidget() {},
      getEditorComponent() { return this.factory; },
      setEditorComponent(factory: any) { this.factory = factory; },
      custom(factory: any, options: any) {
        let component: any;
        component = factory({ requestRender() {} }, this.theme, {}, () => {
          mounted.splice(mounted.indexOf(component), 1);
        });
        mounted.push(component);
        options?.onHandle?.({
          focus() { focusCalls += 1; },
          unfocus(unfocusOptions?: { target: unknown }) { unfocusTargets.push(unfocusOptions?.target); },
        });
        return new Promise(() => undefined);
      },
    };
    const ctx = { mode: "tui", hasUI: true, ui } as any;

    try {
      ensureBackgroundWorkNavigator(ctx, {
        createDefaultEditor: () => ({ getText: () => "", handleInput(data: string) { typed.push(data); } }),
        isOpenTrigger: (data) => data === "left",
        matchKey: (data, key) => data === key,
        truncate: (value, width) => value.slice(0, width),
      });
      const editor = ui.factory({}, {}, {});
      editor.handleInput("left");
      editor.handleInput("down");
      assert.equal(mounted.length, 1);
      assert.match(mounted[0].render(100).join("\n"), /alpha content/);

      // Another extension re-installed the editor: Pi mounts a new instance with focus
      // while the overlay stays mounted.
      const swapped = ui.factory({}, {}, {});
      assert.notEqual(swapped, editor);
      swapped.handleInput("down");
      swapped.handleInput("down");
      assert.equal(mounted.length, 1, "exactly one overlay stays mounted");
      assert.equal(focusCalls, 2, "the mounted overlay takes focus back");
      const screen = mounted[0].render(100).join("\n");
      assert.match(screen, /gamma content/);
      assert.equal(screen.match(/━━ \w+ detail/g)?.length, 1, `no stale detail header remains:\n${screen}`);

      mounted[0].handleInput("escape");
      assert.equal(mounted.length, 0, "Esc closes the navigator");
      assert.deepEqual(unfocusTargets, [swapped], "focus goes to the live editor, not the unmounted one Pi remembered");
      swapped.handleInput("h");
      assert.deepEqual(typed, ["h"], "keys reach the editor again");

      // A stale overlay also goes away when the editor-side main list is left with Esc.
      swapped.handleInput("left");
      swapped.handleInput("down");
      assert.equal(mounted.length, 1);
      swapped.handleInput("escape");
      assert.equal(mounted.length, 0);
    } finally {
      disposeBackgroundWorkNavigator(ctx);
      unregister();
    }
  });

  it("lets Esc close a mounted overlay that lost focus after every row disappeared", () => {
    let rows = ["alpha"];
    const unregister = registerBackgroundWorkProvider({
      ...provider("subagents", "Subagents", 10, 100, () => undefined),
      visibleCount: () => rows.length,
      listRows: () => rows.map((id) => ({
        providerId: "subagents", id, name: id, status: "running", statusTone: "running" as const,
        kind: "subagent", elapsed: "1s", primary: `${id} work`, sortStartedAt: 300,
      })),
    });
    let mounted = 0;
    const typed: string[] = [];
    const ui = {
      factory: undefined as any,
      theme: { fg: (_color: string, value: string) => value },
      setStatus() {},
      setWidget() {},
      getEditorComponent() { return this.factory; },
      setEditorComponent(factory: any) { this.factory = factory; },
      custom(factory: any) {
        mounted += 1;
        factory({ requestRender() {} }, this.theme, {}, () => { mounted -= 1; });
        return new Promise(() => undefined);
      },
    };
    const ctx = { mode: "tui", hasUI: true, ui } as any;
    try {
      ensureBackgroundWorkNavigator(ctx, {
        createDefaultEditor: () => ({ getText: () => "", handleInput(data: string) { typed.push(data); } }),
        isOpenTrigger: (data) => data === "left",
        matchKey: (data, key) => data === key,
        truncate: (value, width) => value.slice(0, width),
      });
      const editor = ui.factory({}, {}, {});
      editor.handleInput("left");
      editor.handleInput("enter");
      assert.equal(mounted, 1);
      rows = [];
      editor.handleInput("escape");
      assert.equal(mounted, 0, "Esc closes the stale overlay even with no rows left");
      editor.handleInput("escape");
      assert.deepEqual(typed, ["escape"], "with no overlay, Esc goes to the editor as before");
    } finally {
      disposeBackgroundWorkNavigator(ctx);
      unregister();
    }
  });

  it("closes the detail overlay when another extension replaces the editor, and never hands focus to the unmounted wrapper", async () => {
    const unregister = registerBackgroundWorkProvider({
      ...provider("subagents", "Subagents", 10, 100, () => undefined),
      listRows: () => ["alpha", "beta"].map((id, i) => ({
        providerId: "subagents", id, name: id, status: "running", statusTone: "running" as const,
        kind: "subagent", elapsed: "1s", primary: `${id} work`, sortStartedAt: 300 - i,
      })),
    });
    const mounted: any[] = [];
    const unfocusTargets: unknown[] = [];
    const widgets: unknown[] = [];
    // pi-tui's view: what the editor container holds, and whether a component is in the tree.
    let editorSlot: any;
    const tui = {
      requestRender() {},
      isComponentMounted(component: unknown) { return component === editorSlot; },
    };
    const ui = {
      factory: undefined as any,
      theme: { fg: (_color: string, value: string) => value },
      setStatus() {},
      setWidget(_key: string, widget: unknown) { widgets.push(widget); },
      getEditorComponent() { return this.factory; },
      // Pi's setCustomEditorComponent: build the new editor and mount it in place of the old one.
      setEditorComponent(factory: any) {
        this.factory = factory;
        editorSlot = factory ? factory(tui, {}, {}) : { render: () => ["default editor"], handleInput() {} };
      },
      custom(factory: any, options: any) {
        let component: any;
        component = factory(tui, this.theme, {}, () => { mounted.splice(mounted.indexOf(component), 1); });
        mounted.push(component);
        options?.onHandle?.({ focus() {}, unfocus(unfocusOptions?: { target: unknown }) { unfocusTargets.push(unfocusOptions?.target); } });
        return new Promise(() => undefined);
      },
    };
    const ctx = { mode: "tui", hasUI: true, ui } as any;
    /** One pi-tui frame: the base (editor included) renders first, then the overlays. */
    const frame = () => { editorSlot?.render?.(100); for (const overlay of [...mounted]) overlay.render(100); };
    const settle = () => new Promise<void>((resolve) => queueMicrotask(resolve));
    try {
      ensureBackgroundWorkNavigator(ctx, {
        createDefaultEditor: () => ({ getText: () => "", render: () => ["our editor"], handleInput() {} }),
        isOpenTrigger: (data) => data === "left",
        matchKey: (data, key) => data === key,
        truncate: (value, width) => value.slice(0, width),
      });
      editorSlot = ui.factory(tui, {}, {});
      const ours = editorSlot;
      ours.handleInput("left");
      ours.handleInput("down");
      assert.equal(mounted.length, 1);
      frame(); frame(); await settle();
      assert.equal(mounted.length, 1, "the overlay stays while our editor is on screen");

      // An extension that composes the editor inside its own (non-container) component keeps ours
      // rendering and receiving keys: the overlay stays.
      const inner = ui.factory;
      let wrapped: any;
      ui.setEditorComponent((t: any, th: any, kb: any) => {
        wrapped = inner(t, th, kb);
        return { render: (width: number) => wrapped.render(width), handleInput: (data: string) => wrapped.handleInput(data) };
      });
      frame(); frame(); await settle();
      assert.equal(mounted.length, 1, "a composed editor still shows ours");
      editorSlot.handleInput("escape");
      assert.equal(mounted.length, 0);
      assert.deepEqual(unfocusTargets.splice(0), [wrapped], "ours still renders inside the wrapper, so it takes focus back");

      // Reopen, then an extension replaces the editor outright (Pi's default here).
      editorSlot.handleInput("left");
      editorSlot.handleInput("down");
      assert.equal(mounted.length, 1);
      frame();
      ui.setEditorComponent(undefined);
      frame(); frame(); await settle();
      assert.equal(mounted.length, 0, "the overlay closes instead of covering the replacement editor");
      assert.deepEqual(unfocusTargets, [], "focus is never handed to a replaced wrapper");
      assert.doesNotMatch(renderWidget(widgets.at(-1), 100, ui.theme).join("\n"), /^› /m, "the rail is unfocused");

      ui.setEditorComponent(inner);
      editorSlot.handleInput("left");
      editorSlot.handleInput("down");
      assert.equal(mounted.length, 1);
      ui.setEditorComponent(undefined);
      frame(); frame(); await settle();
      assert.equal(mounted.length, 0, "the overlay closes even when the replacement precedes its first frame");
      assert.deepEqual(unfocusTargets, [], "focus stays with the replacement editor");
    } finally {
      disposeBackgroundWorkNavigator(ctx);
      unregister();
    }
  });

  it("keeps a pointer-opened detail when an extension replaced the editor before it opened", async () => {
    const unregister = registerBackgroundWorkProvider({
      ...provider("background-tasks", "Background Tasks", 20, 100, () => undefined),
      listRows: () => ["alpha", "beta"].map((id, i) => ({
        providerId: "background-tasks", id, name: id, status: "running", statusTone: "running" as const,
        kind: "process", elapsed: "1s", primary: `${id} work`, sortStartedAt: 300 - i,
      })),
    });
    const mounted: any[] = [];
    const widgets: unknown[] = [];
    let editorSlot: any;
    const tui = {
      requestRender() {},
      isComponentMounted(component: unknown) { return component === editorSlot; },
    };
    const ui = {
      factory: undefined as any,
      theme: { fg: (_color: string, value: string) => value, bg: (_color: string, value: string) => value },
      setStatus() {},
      setWidget(_key: string, widget: unknown) { widgets.push(widget); },
      getEditorComponent() { return this.factory; },
      setEditorComponent(factory: any) {
        this.factory = factory;
        editorSlot = factory ? factory(tui, {}, {}) : { render: () => ["default editor"], handleInput() {} };
      },
      custom(factory: any, options: any) {
        let component: any;
        component = factory(tui, this.theme, {}, () => { mounted.splice(mounted.indexOf(component), 1); });
        mounted.push(component);
        options?.onHandle?.({ focus() {}, unfocus() {} });
        return new Promise(() => undefined);
      },
    };
    const ctx = { mode: "tui", hasUI: true, ui } as any;
    /** One pi-tui frame: the base (editor included) renders first, then the overlays. */
    const frame = () => { editorSlot?.render?.(100); for (const overlay of [...mounted]) overlay.render(100); };
    const settle = () => new Promise<void>((resolve) => queueMicrotask(resolve));
    try {
      ensureBackgroundWorkNavigator(ctx, {
        createDefaultEditor: () => ({ getText: () => "", render: () => ["our editor"], handleInput() {} }),
        isOpenTrigger: (data) => data === "left",
        matchKey: (data, key) => data === key,
        truncate: (value, width) => value.slice(0, width),
      });
      editorSlot = ui.factory(tui, {}, {});

      // Another extension installs its own editor instead of composing ours, so pi-tui mounts that
      // one and never renders our wrapper again. The rail keeps working through the pointer.
      ui.setEditorComponent(() => ({ render: () => ["foreign editor"], handleInput() {} }));
      frame(); frame();

      const widget = (widgets.at(-1) as any)({ requestRender() {} }, ui.theme);
      const lines = widget.render(100);
      const y = lines.findIndex((line: string) => line.includes("alpha"));
      assert.ok(y > 0, "the rail still renders a clickable row");
      widget.handleMouse({ type: "press", button: "left", x: 3, y, width: 100 });
      widget.handleMouse({ type: "click", button: "left", x: 3, y, width: 100 });
      assert.equal(mounted.length, 1, "the click opens the detail");

      // A repaint (the pointer hovering a row or the back control) must not dismiss the sheet that
      // opened without a live editor wrapper: it still owns the keyboard through Pi's overlay focus.
      frame(); frame(); await settle();
      assert.equal(mounted.length, 1, "a repaint keeps the sheet open");
      mounted[0].handleMouse({ type: "move", button: "none", x: 5, y: 1, width: 100 });
      frame(); frame(); await settle();
      assert.equal(mounted.length, 1, "hovering the back control keeps the sheet open");
      mounted[0].handleInput("escape");
      assert.equal(mounted.length, 0, "Esc still closes it");
    } finally {
      disposeBackgroundWorkNavigator(ctx);
      unregister();
    }
  });

  it("highlights clickable rows and returns from clicked details without taking editor input", () => {
    const unregisterSubagents = registerBackgroundWorkProvider({
      id: "subagents",
      label: "Subagents",
      priority: 10,
      visibleCount: () => 4,
      listRows: () => ["alpha", "beta", "gamma"].map((id, index) => ({
        providerId: "subagents",
        id,
        name: id,
        status: "running",
        statusTone: "running" as const,
        kind: "subagent",
        elapsed: "1s",
        primary: `${id} work`,
        sortStartedAt: 300 - index,
      })),
      parentRow: () => ({
        providerId: "subagents", id: "main", name: "main", status: "running", statusTone: "running",
        kind: "main agent", elapsed: "1m", primary: "foreground", sortStartedAt: 400,
      }),
      detail: (id) => ({
        providerId: "subagents", id, title: `${id} detail`, status: "running", statusTone: "running",
        metadata: [], evidence: { label: "output", text: `${id} content` },
      }),
      armCloseLabel: () => "x again to stop",
      close: (id) => ({ action: "stopped", providerId: "subagents", id }),
    });
    const unregisterTasks = registerBackgroundWorkProvider({
      id: "background-tasks",
      label: "Background Tasks",
      priority: 20,
      visibleCount: () => 1,
      listRows: () => [{
        providerId: "background-tasks", id: "task-one", name: "task-one", status: "running",
        statusTone: "running" as const, kind: "process", elapsed: "2s", primary: "npm test", sortStartedAt: 100,
      }],
      detail: (id) => ({
        providerId: "background-tasks", id, title: `${id} detail`, status: "running", statusTone: "running",
        metadata: [], evidence: { label: "log", text: `${id} content` },
      }),
      armCloseLabel: () => "x again to stop",
      close: (id) => ({ action: "stopped", providerId: "background-tasks", id }),
    });

    const widgets: unknown[] = [];
    const mounted: any[] = [];
    const typed: string[] = [];
    const ui = {
      factory: undefined as any,
      theme: { fg: (_color: string, value: string) => value },
      setStatus() {},
      setWidget(_key: string, value: unknown) { widgets.push(value); },
      getEditorComponent() { return this.factory; },
      setEditorComponent(factory: any) { this.factory = factory; },
      custom(factory: any, options: any) {
        let component: any;
        component = factory({ requestRender() {} }, this.theme, {}, () => {
          mounted.splice(mounted.indexOf(component), 1);
        });
        mounted.push(component);
        options?.onHandle?.({ focus() {}, unfocus() {} });
        return new Promise(() => undefined);
      },
    };
    const ctx = { mode: "tui", hasUI: true, ui } as any;

    try {
      ensureBackgroundWorkNavigator(ctx, {
        createDefaultEditor: () => ({ getText: () => "", handleInput(data: string) { typed.push(data); } }),
        isOpenTrigger: (data) => data === "left",
        matchKey: (data, key) => data === key,
        truncate: (value, width) => value.slice(0, width),
      });
      const hoverTheme = { ...ui.theme, bg: (_color: string, value: string) => `\x1b[7m${value}\x1b[27m` };
      ui.theme = hoverTheme;
      const widget = (widgets.at(-1) as any)({ requestRender() {} }, hoverTheme);
      assert.equal(widget.handleInput, undefined, "the widget adds no keyboard path");

      const titles = ["main detail", "alpha detail", "beta detail", "task-one detail"];
      for (const target of [
        { name: "beta", title: "beta detail" },
        { name: "main", title: "main detail" },
        { name: "task-one", title: "task-one detail" },
      ]) {
        const lines = widget.render(120);
        const y = lines.findIndex((line: string) => line.includes(target.name));
        assert.ok(y > 0, `${target.name} is a rendered row`);
        assert.equal(mounted.length, 0, `${target.name} starts with no overlay`);
        const move = { type: "move", button: "none", x: 3, y, width: 120 };
        assert.deepEqual(widget.handleMouse(move), { handled: true, render: true });
        const hoveredLines = widget.render(120);
        assert.match(hoveredLines[y], /\x1b\[7m/, "hover highlights the clickable row");
        assert.equal(visibleWidth(hoveredLines[y]), 120, "highlight stays within the row width");
        assert.doesNotMatch(hoveredLines.join("\n"), /› /, "hover does not take keyboard selection");
        assert.equal(mounted.length, 0, "hover does not open detail");
        assert.deepEqual(widget.handleMouse(move), { handled: true, render: false }, "unchanged hover does not redraw");
        assert.deepEqual(widget.handleMouse({ ...move, y: 0 }), { handled: true, render: true });
        assert.doesNotMatch(widget.render(120)[y], /\x1b\[7m/, "moving into a blank clears hover");
        assert.deepEqual(widget.handleMouse({ type: "press", button: "left", x: 3, y, width: 120 }),
          { handled: true, render: false }, "the press claims the row without rendering");
        assert.equal(mounted.length, 0, "a press alone opens nothing");
        assert.deepEqual(widget.handleMouse({ type: "click", button: "left", x: 3, y, width: 120 }),
          { handled: true, render: true });
        assert.equal(mounted.length, 1, `${target.name} opens the single shared overlay`);
        const overlay = mounted[0];
        const sheetLines = overlay.render(100);
        const sheet = sheetLines.join("\n");
        assert.match(sheet, new RegExp(target.title), `${target.name} opens its own detail`);
        for (const other of titles.filter((title) => title !== target.title)) {
          assert.doesNotMatch(sheet, new RegExp(other), `${target.name} does not show ${other}`);
        }
        const backY = sheetLines.findIndex((line: string) => line.includes("← main (Esc)"));
        assert.ok(backY >= 0, "the back control is visible");
        const backEvent = { type: "move", button: "none", x: 4, y: backY, width: 100 };
        assert.deepEqual(overlay.handleMouse(backEvent), { handled: true, render: true });
        assert.match(overlay.render(100)[backY], /\x1b\[7m/, "back control highlights on hover");
        assert.ok(overlay.render(100).every((line: string) => visibleWidth(line) <= 100));
        assert.deepEqual(overlay.handleMouse({ ...backEvent, type: "leave" }), { handled: true, render: true });
        assert.doesNotMatch(overlay.render(100)[backY], /\x1b\[7m/, "leaving clears the highlight");
        if (target.name === "main") overlay.handleInput("escape");
        else {
          assert.deepEqual(overlay.handleMouse({ ...backEvent, type: "press", button: "left" }), { handled: true, render: false });
          assert.equal(mounted.length, 1, "press alone does not dismiss detail");
          assert.deepEqual(overlay.handleMouse({ ...backEvent, type: "click", button: "left" }), { handled: true, render: true });
        }
        assert.equal(mounted.length, 0, `${target.name} returns to the main view`);
      }

      assert.deepEqual(typed, [], "pointer navigation never types into the editor");
      assert.doesNotMatch(widget.render(120).join("\n"), /› /, "a click does not take the list's keyboard focus");
      const editor = ui.factory({}, {}, {});
      editor.handleInput("a");
      assert.deepEqual(typed, ["a"], "the editor keeps receiving keys after a click");
    } finally {
      disposeBackgroundWorkNavigator(ctx);
      unregisterSubagents();
      unregisterTasks();
    }
  });

  it("ignores pointer gestures that are not a plain left press and click on one unchanged row", () => {
    const live = new Set(["alpha", "beta"]);
    let folded = false;
    const unregisterSubagents = registerBackgroundWorkProvider({
      id: "subagents",
      label: "Subagents",
      priority: 10,
      visibleCount: () => 3,
      showSection: () => !folded,
      listRows: () => ["alpha", "beta"].filter((id) => live.has(id)).map((id, index) => ({
        providerId: "subagents", id, name: id, status: "running", statusTone: "running" as const,
        kind: "subagent", elapsed: "1s", primary: `${id} work`, sortStartedAt: 300 - index,
      })),
      parentRow: () => ({
        providerId: "subagents", id: "main", name: "main", status: "running", statusTone: "running",
        kind: "main agent", elapsed: "1m", primary: "foreground", sortStartedAt: 400,
      }),
      detail: (id) => ({
        providerId: "subagents", id, title: `${id} detail`, status: "running", statusTone: "running",
        metadata: [], evidence: { label: "output", text: `${id} content` },
      }),
      armCloseLabel: () => "x again to stop",
      close: (id) => ({ action: "stopped", providerId: "subagents", id }),
    });
    const unregisterTasks = registerBackgroundWorkProvider({
      id: "background-tasks",
      label: "Background Tasks",
      priority: 20,
      visibleCount: () => 1,
      listRows: () => [{
        providerId: "background-tasks", id: "task-one", name: "task-one", status: "running",
        statusTone: "running" as const, kind: "process", elapsed: "2s", primary: "npm test", sortStartedAt: 100,
      }],
      detail: (id) => ({
        providerId: "background-tasks", id, title: `${id} detail`, status: "running", statusTone: "running",
        metadata: [], evidence: { label: "log", text: `${id} content` },
      }),
      armCloseLabel: () => "x again to stop",
      close: (id) => ({ action: "stopped", providerId: "background-tasks", id }),
    });

    const widgets: unknown[] = [];
    const mounted: any[] = [];
    const ui = {
      factory: undefined as any,
      theme: { fg: (_color: string, value: string) => value },
      setStatus() {},
      setWidget(_key: string, value: unknown) { widgets.push(value); },
      getEditorComponent() { return this.factory; },
      setEditorComponent(factory: any) { this.factory = factory; },
      custom(factory: any, options: any) {
        let component: any;
        component = factory({ requestRender() {} }, this.theme, {}, () => {
          mounted.splice(mounted.indexOf(component), 1);
        });
        mounted.push(component);
        options?.onHandle?.({ focus() {}, unfocus() {} });
        return new Promise(() => undefined);
      },
    };
    const ctx = { mode: "tui", hasUI: true, ui } as any;

    try {
      ensureBackgroundWorkNavigator(ctx, {
        createDefaultEditor: () => ({ getText: () => "", handleInput() {} }),
        isOpenTrigger: (data) => data === "left",
        matchKey: (data, key) => data === key,
        truncate: (value, width) => value.slice(0, width),
      });
      const widget = (widgets.at(-1) as any)({ requestRender() {} }, ui.theme);
      const pressAt = (y: number, extra: Record<string, unknown> = {}) =>
        widget.handleMouse({ type: "press", button: "left", x: 3, y, width: 120, ...extra });
      const clickAt = (y: number, extra: Record<string, unknown> = {}) =>
        widget.handleMouse({ type: "click", button: "left", x: 3, y, width: 120, ...extra });

      let lines = widget.render(120);
      const yAlpha = lines.findIndex((line: string) => line.includes("alpha"));
      const yBeta = lines.findIndex((line: string) => line.includes("beta"));
      const yHeader = lines.indexOf("subagents");
      const yBlank = lines.findIndex((line: string, index: number) => index > 0 && line === "");
      const yShortcut = lines.findIndex((line: string) => line.includes("work navigator"));
      for (const [label, y] of Object.entries({ yAlpha, yBeta, yHeader, yBlank, yShortcut })) {
        assert.ok(y > 0, `${label} is rendered`);
      }

      for (const extra of [
        { button: "right" }, { button: "middle" }, { button: "none" },
        { type: "wheel" }, { type: "drag" }, { type: "release" },
        { shift: true }, { alt: true }, { ctrl: true },
        { x: -1 }, { x: 120 },
        { y: 0 }, { y: yHeader }, { y: yBlank }, { y: yShortcut }, { y: lines.length },
      ]) {
        assert.equal(pressAt(yAlpha, extra), undefined, `ignored press: ${JSON.stringify(extra)}`);
      }
      assert.equal(clickAt(yAlpha), undefined, "a click without a claimed press is ignored");
      assert.equal(mounted.length, 0, "no rejected gesture opened the overlay");

      assert.deepEqual(pressAt(yAlpha), { handled: true, render: false });
      assert.equal(clickAt(yBeta), undefined, "a click on a different row than the pressed one is ignored");
      assert.equal(mounted.length, 0);

      assert.deepEqual(pressAt(yBeta), { handled: true, render: false });
      assert.equal(clickAt(yBeta, { ctrl: true }), undefined, "a modified click is ignored");
      assert.equal(mounted.length, 0);

      assert.deepEqual(pressAt(yBeta), { handled: true, render: false });
      widget.invalidate();
      assert.equal(clickAt(yBeta), undefined, "a press claim does not survive invalidation");
      assert.equal(mounted.length, 0);
      assert.equal(pressAt(yBeta), undefined, "an invalidated widget has no clickable geometry");
      assert.equal(clickAt(yBeta), undefined);
      assert.equal(mounted.length, 0);

      widget.render(120);
      assert.deepEqual(pressAt(yAlpha), { handled: true, render: false });
      live.delete("alpha");
      assert.equal(clickAt(yAlpha), undefined, "a row that disappeared between press and click is not opened");
      assert.equal(mounted.length, 0);

      folded = true;
      refreshBackgroundWorkNavigator(ctx);
      lines = widget.render(120);
      assert.doesNotMatch(lines.join("\n"), /alpha|beta/, "a folded provider's rows are not rendered");
      const yTask = lines.findIndex((line: string) => line.includes("task-one"));
      assert.ok(yTask > 0, "the remaining provider still renders its row");
      assert.deepEqual(pressAt(yTask), { handled: true, render: false });
      assert.deepEqual(clickAt(yTask), { handled: true, render: true });
      assert.equal(mounted.length, 1);
      const sheet = mounted[0].render(100).join("\n");
      assert.match(sheet, /task-one detail/, "the visible row still opens its own detail beside a folded provider");
      assert.doesNotMatch(sheet, /alpha detail|beta detail/);
    } finally {
      disposeBackgroundWorkNavigator(ctx);
      unregisterSubagents();
      unregisterTasks();
    }
  });
});
