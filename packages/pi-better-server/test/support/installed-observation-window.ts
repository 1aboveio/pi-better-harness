import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// Runs alongside the ordinary installed extensions in a private TUI. The
// extra subscription uses the same native connection and scope as Navigator.
export default function (pi: ExtensionAPI) {
  const directory = process.env.PI_TEST_OBSERVATION_TRACE!;
  let stop: (() => void) | undefined;
  pi.on("session_start", (_event, ctx) => {
    const globals = globalThis as any;
    const agent = getAgentDir();
    const sessionId = ctx.sessionManager.getSessionId();
    const profile = () => globals[Symbol.for("pi-better-harness.foreground-profile.v1")]?.get(agent);
    const window = () => globals[Symbol.for("pi-better-harness:embedded-preflight-windows-v1")]?.get(agent);
    const navigator = () => globals[Symbol.for("pi-better-harness.navigator.state")];
    let client: any, notifications = 0, redraws = 0, sequence = "", running = false;
    let render: (() => void) | undefined, wrapped: (() => void) | undefined;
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
        if (state.mainListRequestRender !== wrapped) {
          render = state.mainListRequestRender;
          wrapped = render && (() => { redraws++; render!(); });
          state.mainListRequestRender = wrapped;
        }
        if (!client) {
          client = profile().connectEmbeddedObservation();
          await client.ready;
          await client.subscribe({ background: true, cwd: ctx.cwd, sessionId, processId: process.pid });
          client.onChange(() => { notifications++; });
          publish("ready.json", { pid: process.pid, sessionId, instanceId: host.instanceId });
        }
        const request = join(directory, "sample");
        if (!existsSync(request)) return;
        const next = readFileSync(request, "utf8");
        if (next === sequence) return;
        const metrics = await host.client.request("runtime_get_metrics");
        publish(`sample-${next}.json`, { pid: process.pid, sessionId, notifications, redraws,
          renderHookActive: typeof wrapped === "function" && state.mainListRequestRender === wrapped,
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
