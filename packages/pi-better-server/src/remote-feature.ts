import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** Remote session controls are opt-in for both Pi and the standalone CLI. */
export function remoteSessionsEnabled(): boolean {
  return process.env.PI_BETTER_SERVER_ENABLE_REMOTE === "1";
}

type Registration = "ownership" | "detach" | "remote";

export function registerOnce(pi: ExtensionAPI, name: Registration, install: () => void): void {
  // Pi 1.0 gives each extension its own events facade over the session bus.
  const channel = `pi-better-server:registration:${name}`;
  let registered = false;
  pi.events.emit(channel, () => { registered = true; });
  if (registered) return;

  install();
  const unsubscribe = pi.events.on(channel, reply => {
    if (typeof reply === "function") reply();
  });
  pi.on("session_shutdown", unsubscribe);
}
