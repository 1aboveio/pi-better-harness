import { randomUUID } from "node:crypto";
import { appendFileSync } from "node:fs";
import { watch } from "node:fs/promises";
import { dirname } from "node:path";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { observedProfile, type VerifiedEmbeddedCandidate } from "../../../harness-settings/runtime-profile.ts";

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
  const trace = process.env.PI_TEST_EMBEDDED_TUI_TRACE;
  if (trace) {
    const write = (event: unknown) => appendFileSync(trace, JSON.stringify(event) + "\n");
    pi.on("session_start", async () => {
      await observedProfile(getAgentDir())?.start();
      write({ type: "fixture-tui-ready", pid: process.pid });
    });
    pi.on("tool_result", write);
    pi.on("agent_settled", () => { appendFileSync(trace, '{"type":"fixture-settled"}\n'); });
    pi.registerCommand("fixture-serving", {
      description: "Record the installed foreground's serving host and session",
      async handler(_args, ctx) {
        const serving = observedProfile(getAgentDir())?.servingEmbedded();
        appendFileSync(trace, JSON.stringify({ type: "fixture-serving", pid: process.pid,
          sessionId: ctx.sessionManager.getSessionId(), ...serving }) + "\n");
      },
    });
    pi.registerCommand("fixture-stage-gate", {
      description: "Hold the first staged candidate immediately before its real verification",
      async handler(_args, ctx) {
        const profile = observedProfile(getAgentDir());
        if (!profile) throw new Error("Missing installed runtime profile");
        const original = profile.handoffEmbedded;
        const handoff = (candidate: VerifiedEmbeddedCandidate) => original.call(profile, candidate);
        profile.handoffEmbedded = async (candidate: VerifiedEmbeddedCandidate) => {
          profile.handoffEmbedded = handoff;
          const result = await handoff({ ...candidate, async revalidate(previous, staged) {
            const list = watch(dirname(trace), { signal: AbortSignal.timeout(30_000) });
            const next = list.next();
            write({ type: "fixture-staged", generation: candidate.generation, serverVersion: staged.serverVersion });
            for (let event = await next; !event.done; event = await list.next()) {
              if (event.value.filename === "release-staged-candidate") break;
            }
            await list.return?.(undefined);
            const passed = await candidate.revalidate(previous, staged);
            write({ type: "fixture-revalidated", generation: candidate.generation, passed });
            return passed;
          } });
          write({ type: "fixture-handoff-result", generation: candidate.generation, status: result.status, serving: profile.servingEmbedded() });
          return result;
        };
        write({ type: "fixture-stage-gate-armed", sessionId: ctx.sessionManager.getSessionId() });
      },
    });
  }
  pi.registerCommand("fixture-reload", {
    description: "Invoke the installed Pi extension reload",
    async handler(_args, ctx) { await ctx.reload(); },
  });
  pi.registerCommand("fixture-runtime-settled", {
    description: "Wait for the installed foreground startup decision",
    async handler(_args, ctx) {
      await observedProfile(getAgentDir())?.start();
      ctx.ui.notify("Fixture runtime startup settled", "info");
    },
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
