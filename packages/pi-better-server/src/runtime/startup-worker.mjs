import { parentPort, workerData } from "node:worker_threads";

const controller = new AbortController();
parentPort.once("message", () => controller.abort());
try {
  const { ensureRuntime } = await import(workerData.client);
  const { agentDir, serverDir, instanceId } = await ensureRuntime({ ...workerData.options, signal: controller.signal });
  parentPort.postMessage({ owner: { agentDir, serverDir, instanceId } });
} catch (error) {
  // Error cloning drops custom properties across a worker boundary.
  if (error?.code !== "MANAGED_STARTUP_UNAVAILABLE") throw error;
  parentPort.postMessage({ phase: error.phase, error });
} finally {
  parentPort.close();
}
