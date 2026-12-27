import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { appendFileSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// Runs alongside the ordinary installed extensions in a private TUI. The
// extra subscription uses the same native connection and scope as Navigator.
export default function (pi: ExtensionAPI) {
  const directory = process.env.PI_TEST_OBSERVATION_TRACE!;
  const navigator = () => (globalThis as any)[Symbol.for("pi-better-harness.navigator.state")];
  pi.on("tool_result", event => {
    if (event.toolCallId.startsWith("observation-remount-")) {
      appendFileSync(join(directory, "remount-tools.jsonl"), JSON.stringify(event) + "\n");
    }
  });
  pi.registerCommand("fixture-observation-hidden-append", {
    description: "Append an entry while the fixture task rail is hidden",
    async handler() {
      pi.appendEntry("observation-hidden-append", {});
      writeFileSync(join(directory, "hidden-append"), "done");
    },
  });
  let stop: (() => void) | undefined;
  pi.on("session_start", (_event, ctx) => {
    const globals = globalThis as any;
    const agent = getAgentDir();
    const sessionId = ctx.sessionManager.getSessionId();
    const profile = () => globals[Symbol.for("pi-better-harness.foreground-profile.v1")]?.get(agent);
    const window = () => globals[Symbol.for("pi-better-harness:embedded-preflight-windows-v1")]?.get(agent);
    let client: any, notifications = 0, redraws = 0, sequence = "", running = false;
    // Idle sessions have editor controls but no task list. Count both paths.
    let renderMounts = 0;
    let listHook: (() => void) | undefined, editorHook: (() => void) | undefined;
    const countRender = (render: (() => void) | undefined) => render && (() => { redraws++; render(); });
    const publish = (name: string, value: unknown) => {
      const path = join(directory, name);
      writeFileSync(path + ".tmp", JSON.stringify(value));
      renameSync(path + ".tmp", path);
    };
    const timer = setInterval(async () => {
      if (running) return;
      running = true;
      try {
        const host = profile()?.embedded();
        const state = navigator();
        const preflight = await window()?.participant;
        if (!host || !state?.visibleScope || !preflight) {
          publish("startup.json", { agent, host: Boolean(host), navigator: Boolean(state), scope: Boolean(state?.visibleScope), preflight: Boolean(preflight) });
          return;
        }
        if (state.mainListRequestRender !== listHook) {
          listHook = countRender(state.mainListRequestRender);
          if (listHook) renderMounts++;
          state.mainListRequestRender = listHook;
        }
        if (state.editorRequestRender !== editorHook) {
          editorHook = countRender(state.editorRequestRender);
          state.editorRequestRender = editorHook;
        }
        if (!client) {
          client = profile().connectEmbeddedObservation();
          await client.ready;
          await client.subscribe({ background: true, cwd: ctx.cwd, sessionId, processId: process.pid });
          client.onChange(() => {
            notifications++;
            appendFileSync(join(directory, "client-changes.jsonl"), JSON.stringify({ at: performance.timeOrigin + performance.now(),
              rows: client.snapshot?.rows.map(({ meta }: any) => ({ id: meta.id, status: meta.status, revision: meta.terminalRevision })) }) + "\n");
          });
          publish("ready.json", { pid: process.pid, sessionId, instanceId: host.instanceId });
        }
        const request = join(directory, "sample");
        if (!existsSync(request)) return;
        const next = readFileSync(request, "utf8");
        if (next === sequence) return;
        const metrics = await host.client.request("runtime_get_metrics");
        publish(`sample-${next}.json`, { at: performance.timeOrigin + performance.now(), pid: process.pid, sessionId, notifications, redraws,
          renderHookActive: typeof listHook === "function" && state.mainListRequestRender === listHook,
          editorHookActive: typeof editorHook === "function" && state.editorRequestRender === editorHook,
          renderMounts, mounted: state.mainListWidgetInstalled === true,
          observesMutations: Object.hasOwn(ctx.sessionManager, "appendCustomEntry"),
          upgradeChecks: preflight.metrics().reconciliations, rows: state.mainListRows ?? [],
          snapshot: client.snapshot, metrics });
        sequence = next;
      } catch (error) { publish("failure.json", { error: String(error), stack: (error as Error).stack }); }
      finally { running = false; }
    }, 30);
    stop = () => { clearInterval(timer); client?.close(); };
  });
  pi.on("session_shutdown", () => stop?.());
}
