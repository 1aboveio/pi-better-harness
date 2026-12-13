import { parentPort, workerData } from "node:worker_threads";
import { bootstrapHeartbeat } from "./bootstrap-heartbeat.mjs";

// A lifecycle test needs the real worker transport and an epoch-bearing RPC
// receipt. It never verifies inventory, so keep the snapshot rebuilding.
const json = JSON.stringify({ instanceId: workerData.instanceId, status: "rebuilding", seq: 0, rows: [] });
parentPort.on("message", message => {
  if (message.type !== "query") return;
  if (!["runtime_subscribe", "runtime_get_snapshot"].includes(message.command.type)) {
    throw new Error(`Unexpected fault-worker query ${message.command.type}`);
  }
  parentPort.postMessage({ type: "reply", id: message.id, json });
});
bootstrapHeartbeat(parentPort, workerData.heartbeat);
