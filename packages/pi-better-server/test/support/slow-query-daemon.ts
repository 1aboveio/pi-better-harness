import { createRequire, syncBuiltinESMExports } from "node:module";
const threads = createRequire(import.meta.url)("node:worker_threads");
const OriginalWorker = threads.Worker;
let reads: InstanceType<typeof OriginalWorker>;
threads.Worker = class extends OriginalWorker {
  constructor(url: URL, options: any) {
    const isRead = url.pathname.endsWith("/runtime/query-worker.mjs");
    super(isRead ? new URL("./cancellable-query-worker.mjs", import.meta.url) : url, options);
    if (isRead) {
      reads = this;
      this.on("message", (message: any) => {
        if (["query-blocked", "wedged"].includes(message.type)) process.send?.(message);
      });
    }
  }
};
syncBuiltinESMExports();
const { startDaemon } = await import("../../src/server.ts");
const testIdle = process.env.PI_TEST_EXIT_ON_IDLE === "1";
const setupTime = Date.now();
let measuringIdle = false;
// The parent registers its real client before asking us to wedge the worker.
// Keep startup scheduling outside the measured last-client idle window.
const daemon = await startDaemon({ sessionIdleMs: 0, daemonIdleMs: 0,
  ...(testIdle && { now: () => measuringIdle ? Date.now() : setupTime }) });
if (testIdle) void daemon.closed.then(() => process.disconnect?.());
process.send?.({ type: "ready", socket: daemon.socketPath });
process.on("message", message => {
  if (message === "stop") void daemon.stop().then(() => process.exit(0));
  else {
    if (message === "wedge") measuringIdle = true;
    reads?.postMessage({ type: message });
  }
});
