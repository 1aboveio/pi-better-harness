import { existsSync, writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import offline from "./subagent-offline-model.ts";

if (process.argv[1]?.endsWith("managed-worker.mjs") && process.env.BOOTSTRAP_BARRIER) {
  const root = process.env.BOOTSTRAP_BARRIER;
  writeFileSync(`${root}/waiting`, String(process.pid));
  const deadline = Date.now() + 45_000;
  while (!existsSync(`${root}/release`)) {
    if (Date.now() >= deadline) throw new Error("Provider fixture release was not written");
    await delay(25);
  }
}
export default offline;
