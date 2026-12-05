import { parentPort, workerData } from "node:worker_threads";

const controller = new AbortController();
parentPort.once("message", () => controller.abort());
try {
  const { ensureRuntime } = await import(workerData.client);
  await ensureRuntime({ ...workerData.options, signal: controller.signal });
} finally {
  parentPort.close();
}
