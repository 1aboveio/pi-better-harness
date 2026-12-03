import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** Remote session controls are opt-in for both Pi and the standalone CLI. */
export function remoteSessionsEnabled(): boolean {
  return process.env.PI_BETTER_SERVER_ENABLE_REMOTE === "1";
}

// Pi gives each extension its own API and one event bus for the session.
// A standalone registration and a Harness shim can load distinct module copies.
type Registration = "ownership" | "detach" | "remote";
const key = Symbol.for("pi-better-server.remote-registrations.v1");
const scope = globalThis as typeof globalThis & { [key]?: WeakMap<object, Set<Registration>> };
const registrations = scope[key] ??= new WeakMap<object, Set<Registration>>();

export function registerOnce(pi: ExtensionAPI, name: Registration, install: () => void): void {
  const bus = pi.events ?? pi;
  let active = registrations.get(bus);
  if (!active) {
    active = new Set();
    registrations.set(bus, active);
  }
  if (active.has(name)) return;
  install();
  active.add(name);
  pi.on("session_shutdown", () => { active.delete(name); });
}
