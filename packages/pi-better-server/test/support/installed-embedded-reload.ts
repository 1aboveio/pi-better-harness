import { randomUUID } from "node:crypto";
import { appendFileSync, realpathSync, existsSync, writeFileSync } from "node:fs";
import { watch } from "node:fs/promises";
import { dirname, join } from "node:path";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { foregroundProfile, VerifiedEmbeddedCandidate } from "../../../harness-settings/runtime-profile.ts";

// Use the installed process's profile. Windows stages this fixture without a checkout.
const profileKey = Symbol.for("pi-better-harness.foreground-profile.v1");
function observedProfile() {
  return (globalThis as typeof globalThis & { [profileKey]?: Map<string, ReturnType<typeof foregroundProfile>> })[profileKey]
    ?.get(realpathSync(getAgentDir()));
}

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
  const goalActivity = process.env.PI_TEST_OBSERVATION_GOAL_ACTIVITY;
  if (goalActivity) pi.events.on("pi-better-goal:activity", snapshot => {
    appendFileSync(goalActivity, JSON.stringify(snapshot) + "\n");
  });
  const trace = process.env.PI_TEST_EMBEDDED_TUI_TRACE;
  if (trace) {
    const write = (event: unknown) => appendFileSync(trace, JSON.stringify(event) + "\n");
    pi.on("session_start", async () => {
      await observedProfile()?.start();
      write({ type: "fixture-tui-ready", pid: process.pid });
    });
    pi.on("tool_result", write);
    pi.on("agent_settled", () => { appendFileSync(trace, '{"type":"fixture-settled"}\n'); });
    pi.registerCommand("fixture-serving", {
      description: "Record the installed foreground's serving host and session",
      async handler(_args, ctx) {
        const serving = observedProfile()?.servingEmbedded();
        appendFileSync(trace, JSON.stringify({ type: "fixture-serving", pid: process.pid,
          sessionId: ctx.sessionManager.getSessionId(), ...serving }) + "\n");
      },
    });
    pi.registerCommand("fixture-stage-gate", {
      description: "Hold the first staged candidate immediately before its real verification",
      async handler(_args, ctx) {
        const profile = observedProfile();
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
      await observedProfile()?.start();
      ctx.ui.notify("Fixture runtime startup settled", "info");
    },
  });
  pi.registerCommand("fixture-wait-tools", {
    description: "Record the installed foreground's wait tool registration boundary",
    async handler(_args, ctx) {
      await observedProfile()?.start();
      ctx.ui.notify(`Fixture wait tools ${JSON.stringify(pi.getAllTools().map(tool => tool.name).filter(name =>
        ["wait_for_operations", "acknowledge_operation_result", "bg_task_wait_list", "bg_task_wait_cancel"].includes(name)))}`, "info");
    },
  });
  pi.registerCommand("fixture-observation-stage", {
    description: "Observe the actual staged runtime while holding final verification",
    async handler(_args, ctx) {
      const profile = observedProfile();
      if (!profile) throw new Error("Missing installed runtime profile");
      const original = profile.handoffEmbedded;
      profile.handoffEmbedded = async (candidate: VerifiedEmbeddedCandidate) => {
        profile.handoffEmbedded = original;
        return original.call(profile, { ...candidate, async revalidate(previous, staged) {
          const observation = (staged as typeof staged & { observation?: { run(): Promise<void> | undefined; activity(): unknown } }).observation;
          if (!observation || staged.handoff?.phase !== "staged") throw new Error("Missing staged observation port");
          await observation.run();
          const root = dirname(target);
          const release = join(root, "release-observation-stage");
          const list = watch(root, { signal: AbortSignal.timeout(30_000) });
          const next = list.next();
          writeFileSync(join(root, "observation-staged.json"), JSON.stringify({ previous: previous.instanceId,
            staged: staged.instanceId, phase: staged.handoff.phase, generation: candidate.generation, activity: observation.activity() }));
          try {
            if (!existsSync(release)) for (let event = await next; !event.done; event = await list.next()) {
              if (existsSync(release)) break;
            }
          } finally { await list.return?.(undefined); }
          return candidate.revalidate(previous, staged);
        } });
      };
      ctx.ui.notify("Fixture observation stage armed", "info");
    },
  });
  pi.registerCommand("fixture-handoff-failure", {
    description: "Induce a one-time staging failure in the installed handoff",
    async handler(fault, ctx) {
      const profile = observedProfile();
      if (!profile || !["scope", "capability", "stage-error", "activation-error"].includes(fault)) throw new Error("Invalid fixture handoff fault");
      const original = profile.handoffEmbedded;
      profile.handoffEmbedded = async (candidate: VerifiedEmbeddedCandidate) => {
        profile.handoffEmbedded = original;
        if (fault === "activation-error") throw new Error("private fixture activation exception");
        let observer: ReturnType<typeof profile.connectEmbeddedObservation> | undefined;
        const scope = { background: true, cwd: ctx.cwd, sessionId: ctx.sessionManager.getSessionId() };
        try {
          if (fault === "scope") {
            observer = profile.connectEmbeddedObservation();
            await observer.subscribe(scope);
          }
          return await original.call(profile, { ...candidate, async stage() {
            if (fault === "stage-error") throw new Error("private fixture staging exception");
            const host = await candidate.stage();
            if (fault === "capability") host.supervisorAvailable = !profile.embedded()?.supervisorAvailable;
            return host;
          }, async revalidate(previous, staged) {
            const valid = await candidate.revalidate(previous, staged);
            if (valid) await observer?.subscribe({ ...scope, id: "fixture-changed-scope" });
            return valid;
          } });
        } finally { observer?.close(); }
      };
      ctx.ui.notify(`Fixture failure armed: ${fault}`, "info");
    },
  });
  let releaseBusy: (() => void) | undefined;
  pi.registerCommand("fixture-handoff", {
    description: "Hold, release or remove the fixture host's handoff capability",
    async handler(action, ctx) {
      const host = observedProfile()?.embedded();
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
