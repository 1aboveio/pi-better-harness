import { randomUUID } from "node:crypto";
import { appendFileSync } from "node:fs";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { observedProfile } from "../../../harness-settings/runtime-profile.ts";

export default function (pi: ExtensionAPI) {
  const target = process.env.PI_TEST_EMBEDDED_LIFECYCLE;
  if (!target) throw new Error("Missing installed lifecycle evidence path");
  const instance = randomUUID();
  appendFileSync(target, JSON.stringify({ pid: process.pid, instance, phase: "extension-loaded" }) + "\n");
  const record = (phase: string, reason: string, ctx: ExtensionContext) => {
    appendFileSync(target, JSON.stringify({ pid: process.pid, instance, phase, reason,
      sessionId: ctx.sessionManager.getSessionId() }) + "\n");
  };
  pi.on("session_start", (value, ctx) => record("start", value.reason, ctx));
  pi.on("session_shutdown", (value, ctx) => record("shutdown", value.reason, ctx));
  pi.registerCommand("fixture-reload", {
    description: "Invoke the installed Pi extension reload",
    async handler(_args, ctx) { await ctx.reload(); },
  });
  let releaseBusy: (() => void) | undefined;
  pi.registerCommand("fixture-handoff", {
    description: "Hold, release or remove the fixture host's handoff capability",
    async handler(action, ctx) {
      const host = observedProfile(getAgentDir())?.embedded();
      if (!host) throw new Error("Fixture requires an Embedded host");
      if (action === "legacy") host.handoff = undefined;
      else if (action === "hold") {
        const handoff = host.handoff;
        if (!handoff || releaseBusy) throw new Error("Fixture handoff gate unavailable");
        const { busy, whenIdle } = handoff;
        const added = new Promise<void>(resolve => { releaseBusy = resolve; });
        handoff.busy = () => Boolean(releaseBusy) || busy();
        handoff.whenIdle = async () => { await added; await whenIdle(); };
      } else if (action === "release") {
        releaseBusy?.();
        releaseBusy = undefined;
      } else throw new Error(`Unknown fixture handoff action ${action}`);
      ctx.ui.notify(`Fixture handoff ${action}`, "info");
    },
  });
}
