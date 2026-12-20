import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SessionManager, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";

import type { DirectBackgroundFrontend } from "./direct-frontend.js";
import { createBackgroundTasksNavigator } from "./navigator-provider.js";
import { createObservedWaitHost, getObservedWaitHost } from "./observed-waits.js";
import { taskDir, writeMeta } from "./registry.js";
import { openStore } from "./shared-operation-coordinator/index.js";
import { refreshNavigatorScope, type BackgroundWorkRow } from "./shared-navigator.ts";
import type { BackgroundTaskMeta } from "./types.js";

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

const navigatorState = () => (globalThis as any)[Symbol.for("pi-better-harness.navigator.state")];

describe("background-work navigator projection cache", () => {
  it("uses the same ancestry for Direct and local legacy snapshots and terminal changes", async () => {
    const root = mkdtempSync(join(tmpdir(), "navigator-branches-"));
    const manager = SessionManager.inMemory(root);
    const common = manager.appendCustomEntry("fixture", "common ancestor");
    const launch = manager.appendCustomEntry("fixture", "launch branch");
    const descendant = manager.appendCustomEntry("fixture", "continuation");
    manager.branch(common);
    manager.appendCustomEntry("fixture", "sibling");
    const ctx = { cwd: root, mode: "tui", hasUI: true, sessionManager: manager,
      ui: { setStatus() {}, setWidget() {}, setEditorComponent() {} } } as unknown as ExtensionContext;
    const meta: BackgroundTaskMeta = { id: `bg_${manager.getSessionId()}`, kind: "process", status: "running",
      cwd: root, logPath: join(root, "log"), startedAt: Date.now(), spawnPid: 0, command: "echo ok",
      callbackOrigin: { cwd: root, sessionId: manager.getSessionId(), branchId: launch } };
    let directMeta = { ...meta, id: "bg_direct_1" };
    let publishDirect: ((meta: BackgroundTaskMeta) => void) | undefined;
    const direct = { records: () => [directMeta], owns: (id: string) => id === directMeta.id, decision: () => undefined,
      onSshChange(notify: (meta: BackgroundTaskMeta) => void) { publishDirect = notify; return () => { publishDirect = undefined; }; },
    } as unknown as DirectBackgroundFrontend;
    const navigator = createBackgroundTasksNavigator(undefined, undefined, direct);
    cleanups.push(() => {
      navigator.clearBackgroundTasksNavigatorSession();
      rmSync(taskDir(meta.id), { recursive: true, force: true });
      rmSync(root, { recursive: true, force: true });
    });
    writeMeta(meta);
    navigator.ensureBackgroundTasksNavigatorProvider({} as ExtensionAPI);
    navigator.ensureBackgroundTasksNavigator(ctx);
    const provider = navigatorState().providers.get("background-tasks");
    const rows = () => provider.listRows(Date.now()) as BackgroundWorkRow[];
    expect(rows()).toEqual([]);
    const siblingSnapshot = navigatorState().mainListRows;

    const terminal = { status: "succeeded", endedAt: Date.now() } as const;
    writeMeta({ ...meta, ...terminal });
    directMeta = { ...directMeta, ...terminal };
    publishDirect!(directMeta);
    await Promise.resolve();
    expect(navigatorState().mainListRows).toBe(siblingSnapshot);

    manager.branch(descendant);
    refreshNavigatorScope(ctx);
    expect(rows().map(row => [row.id, row.status])).toEqual([
      [meta.id, "succeeded"], [directMeta.id, "succeeded"],
    ]);
  });

  it.each([1, 16])("updates and expires SSH rows only in their navigator with %i unrelated sessions", (unrelated) => {
    vi.useFakeTimers();
    cleanups.push(() => vi.useRealTimers());
    const ui = { setStatus() {}, setWidget() {}, setEditorComponent() {} };
    const ctx = {
      cwd: "/fixture/workspace", mode: "tui", hasUI: true, ui,
      sessionManager: { getSessionId: () => "owner-session" },
    } as unknown as ExtensionContext;
    const navigator = createBackgroundTasksNavigator();
    navigator.ensureBackgroundTasksNavigator(ctx);
    cleanups.push(navigator.clearBackgroundTasksNavigatorSession);
    let notifications = 0;
    let reads = 0;
    let changed: (() => void) | undefined;
    let status = "waiting for login";
    const provider = {
      id: "fixture-ssh", label: "Background Tasks", priority: 21, visibleCount: () => 1,
      listRows() {
        reads++;
        return [{ id: "ssh-1", providerId: "fixture-ssh", status, statusTone: status === "closed" ? "muted" as const : "running" as const,
          kind: "ssh connection", elapsed: "", primary: status, sortStartedAt: 1 }];
      },
      detail: () => null,
      armCloseLabel: () => "x again to disconnect",
      close: (id: string) => ({ id, providerId: "fixture-ssh", action: "requested" }),
      onVisibleChanged(notify: () => void) {
        changed = () => { notifications++; notify(); };
        return () => { changed = undefined; };
      },
    };
    expect(navigator.registerSessionProvider(ctx, provider)).toBeTypeOf("function");
    for (let index = 0; index < unrelated; index++) {
      const foreign = { ...ctx, sessionManager: { getSessionId: () => `foreign-${index}` } } as ExtensionContext;
      expect(navigator.registerSessionProvider(foreign, provider)).toBeUndefined();
    }
    reads = 0;
    status = "connected";
    changed!();
    expect(notifications).toBe(1);
    expect(reads).toBe(1);
    expect(navigatorState().mainListRows).toMatchObject([{ id: "ssh-1", status: "connected" }]);
    vi.advanceTimersByTime(31_000);
    expect(navigatorState().mainListRows).toMatchObject([{ id: "ssh-1", status: "connected" }]);

    reads = 0;
    status = "closed";
    changed!();
    expect(notifications).toBe(2);
    expect(reads).toBe(1);
    vi.advanceTimersByTime(29_999);
    expect(navigatorState().mainListRows).toMatchObject([{ id: "ssh-1", status: "closed" }]);
    reads = 0;
    vi.advanceTimersByTime(1);
    expect(navigatorState().mainListRows).toEqual([]);
    expect(reads).toBe(1);
    changed!();
    expect(navigatorState().mainListRows).toEqual([]);
  });

  it("reuses unchanged durable rows across panel redraws without reading unrelated history", async () => {
    const root = mkdtempSync(join(tmpdir(), "navigator-render-cache-"));
    const events = new EventEmitter();
    const pi = {
      events,
      on() { return () => {}; },
      registerTool() {},
    } as unknown as ExtensionAPI;
    const host = createObservedWaitHost(pi, {
      storePath: join(root, "operations.sqlite"),
      supervisorDirectory: join(root, "supervisor"),
      pollMs: 0,
    });
    const ui = {
      setStatus() {},
      setWidget() {},
      setEditorComponent() {},
      theme: { fg: (_color: string, text: string) => text },
    };
    const ctx = {
      cwd: root,
      mode: "tui",
      hasUI: true,
      ui,
      sessionManager: { getSessionId: () => "current-session", getBranch: () => [] },
      isIdle: () => true,
    } as unknown as ExtensionContext;
    const navigator = createBackgroundTasksNavigator({ stopTask: async () => undefined } as any);
    cleanups.push(() => {
      navigator.clearBackgroundTasksNavigatorSession();
      host.close();
      events.removeAllListeners();
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    host.start(ctx);
    const store = openStore({ path: join(root, "operations.sqlite") });
    try {
      for (let index = 0; index < 3_140; index += 1) {
        store.registerOperation({
          operationId: `op-history-${index}`,
          taskId: `bgs_${index.toString(16).padStart(20, "0")}`,
          launchToken: `launch_history_${index}`,
          owner: {
            kind: "parent-session",
            sessionId: `historical-session-${index % 37}`,
            workspace: root,
            branchId: `branch-${index % 5}`,
            goalId: null,
          },
          observer: { kind: "background-tasks", version: "1" },
        });
      }
      for (let index = 0; index < 3; index += 1) {
        store.registerOperation({
          operationId: `op-current-${index}`,
          taskId: `bgs_${(0x100000 + index).toString(16).padStart(20, "0")}`,
          launchToken: `launch_current_${index}`,
          owner: { kind: "parent-session", sessionId: "current-session", workspace: root, branchId: "main", goalId: null },
          observer: { kind: "background-tasks", version: "1" },
        });
      }
    } finally {
      store.close();
    }

    navigator.ensureBackgroundTasksNavigatorProvider(pi);
    navigator.ensureBackgroundTasksNavigator(ctx);
    const provider = navigatorState().providers.get("background-tasks");
    expect(provider).toBeDefined();
    expect(getObservedWaitHost(pi)).toBe(host);

    // Installing the navigator already warmed the projection. That one read saw
    // only the three current-session rows, never the 3,140 historical rows.
    const warm = host.getDurableProjectionMetrics();
    expect(warm.queries).toBe(1);
    expect(warm.rowsRead).toBe(3);
    expect(warm.projectionsBuilt).toBe(3);
    const now = Date.now();
    const first = provider.listRows(now) as BackgroundWorkRow[];
    expect(first).toHaveLength(3);

    host.resetDurableProjectionMetrics();
    for (let redraw = 0; redraw < 20; redraw += 1) {
      const rows = provider.listRows(now) as BackgroundWorkRow[];
      expect(rows).toHaveLength(3);
      // The navigator maps cached tasks to the same row objects inside the
      // one-second elapsed-text window instead of rebuilding every row.
      expect(rows[0]).toBe(first[0]);
    }
    expect(host.getDurableProjectionMetrics()).toEqual({
      listCalls: 20,
      queries: 0,
      rowsRead: 0,
      projectionsBuilt: 0,
      cacheHits: 20,
    });
  }, 120_000);
});
