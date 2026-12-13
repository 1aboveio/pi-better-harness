const { parentPort, workerData } = await import("node:worker_threads");
const { bootstrapHeartbeat } = await import("./bootstrap-heartbeat.mjs");

// The caller owns the release, so an early or late socket request sees the same gate.
let release;
const held = new Promise(resolve => { release = resolve; });
const deferred = [];
const buffer = message => {
  if (["query", "cancel"].includes(message.type)) deferred.push(message);
  if (message.type === "check-bootstrap-gate") parentPort.postMessage({ type: "bootstrap-held" });
  if (message.type === "release-bootstrap") release();
};
// Install the buffer before heartbeats can cause the port to drain queued RPCs.
parentPort.on("message", buffer);
const stopBootstrapHeartbeat = bootstrapHeartbeat(parentPort, workerData.heartbeat);
parentPort.postMessage({ type: "fixture-bootstrap-phase", phase: "cold-bootstrap-held" });
await held;
stopBootstrapHeartbeat();
// The cancellable fixture starts its own heartbeat before importing the model.
await import("./cancellable-query-worker.mjs");
// That module installs RPC at the end of evaluation, with no later async work.
// Transfer the mailbox in this continuation before another message can arrive.
parentPort.off("message", buffer);
for (const message of deferred) parentPort.emit("message", message);
