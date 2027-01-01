import { createRequire } from "node:module";

const durablePackage = "@earendil-works/pi-durable";
const durableVersion = "1.12.0";

/** Check untrusted RPC input and persisted identities before constructing a native session. */
export function assertHostedExecutorAvailable(executor: unknown): void {
  if (executor === undefined || executor === "native") return;
  if (executor !== "pi-durable") throw new Error("Unsupported hosted executor");

  let version: unknown;
  try {
    version = createRequire(import.meta.url)(`${durablePackage}/package.json`).version;
  } catch {
    throw new Error(`Pi Durable executor unavailable: ${durablePackage}@${durableVersion} is missing or unreadable on the host`);
  }
  if (version !== durableVersion) {
    throw new Error(`Pi Durable executor unavailable: requires ${durablePackage}@${durableVersion}`);
  }
  throw new Error(`Pi Durable ${durableVersion} executor unavailable: the hosted recovery and extension-permission bridge is required`);
}
