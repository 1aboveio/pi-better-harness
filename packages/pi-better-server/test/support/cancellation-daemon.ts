import { startSourceRuntime } from "./source-runtime.ts";

const daemon = await startSourceRuntime({ serverDir: process.env.PI_SERVER_DIR, sessionIdleMs: 0, daemonIdleMs: 0,
  cancellationFault(stage) {
    if (stage === process.env.PI_TEST_CANCEL_FAULT) process.kill(process.pid, "SIGKILL");
  },
});
process.send?.({ ready: daemon.socketPath });
process.on("message", () => { void daemon.stop().then(() => process.exit(0)); });
