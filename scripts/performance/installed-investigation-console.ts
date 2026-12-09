import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
  let web: { url: string; token: string; close(): void } | undefined;
  if (process.env.PI_BASELINE_INVESTIGATION_REVIEW === "1") {
    const setPlan = (step: string) => pi.appendEntry("pi-better-plan", { kind: "set", plan: { planId: "fixture-plan",
      steps: [{ id: "fixture-step", step, status: "pending" }] } });
    pi.registerCommand("fixture-change-plan", {
      description: "Change the saved fixture plan",
      handler: async () => { setPlan("Inspect a different build"); },
    });
    pi.registerCommand("fixture-seed-reviews", {
      description: "Persist the fixture's prior remedy and pending plan reviews",
      async handler(_args, ctx) {
        const agent = getAgentDir();
        const packages = join(agent, "npm/node_modules");
        const load = (path: string) => import(pathToFileURL(join(packages, path)).href);
        const { scopeEvidence } = await load("pi-better-harness/extensions/supervisor/evidence.ts");
        const { reviewRevision } = await load("pi-better-server/src/runtime/supervisor-admission.ts");
        const { openStore, SHARED_BACKGROUND_DIRECTORY, SHARED_BACKGROUND_DATABASE } = await load("pi-better-server/src/runtime/domain/coordinator/index.mjs");
        pi.appendEntry("pi-better-harness:outcome", { version: 1, outcome: { status: "active", objective: "Inspect the current build" } });
        setPlan("Inspect the current build");
        const branch = ctx.sessionManager.getBranch();
        const scope = scopeEvidence(ctx, branch, agent);
        assert.ok(scope?.planRevision && scope.outcomeId);
        pi.appendEntry("pi-better-harness:supervisor-commitment", { id: "fixture-remedy", outcome: scope.outcomeId,
          action: "Restart the fixture watcher", verification: "Read the build stage", status: "failed", evidence: "fixture-failure" });
        const anchor = ctx.sessionManager.getBranch().at(-1)!.id;
        const owner = { workspace: ctx.cwd, sessionId: ctx.sessionManager.getSessionId() };
        const settingsRevision = reviewRevision(agent, "scope-review", owner.sessionId);
        assert.ok(settingsRevision);
        const database = join(agent, SHARED_BACKGROUND_DIRECTORY, SHARED_BACKGROUND_DATABASE);
        const store = openStore({ path: database, sharedBackground: true });
        try {
          const journal = store.supervisorEvents();
          function draft(label: string) {
            const observation = { id: `fixture-plan-${label}`, at: Date.now(), trigger: "scope-review", branch: anchor, subjectId: scope.id,
              outcome: scope.revision, outcomeRevision: scope.revision, settingsRevision, evidenceRevision: `fixture-evidence-${label}`,
              evidence: "The recorded plan still refers to this build", timing: "Fixture observation",
              gate: { source: "Rule", result: "review", reason: "Recorded owner plan" } };
            pi.appendEntry("pi-better-harness:supervisor-review", { scenario: "scope-review", revision: scope.revision,
              review: { observation, planRevision: scope.planRevision, actionable: true } });
            const event = journal.record(owner, observation);
            const row = journal.diagnose(event, "Draft ready", { originalText: "Inspect only the current build.", verification: "Report its stage" });
            assert.ok(row.reviewId);
            return { eventId: observation.id, reviewId: row.reviewId };
          }
          const current = draft("current"), changed = draft("changed");
          writeFileSync(join(process.env.PI_FAKE_GATE_DIR!, "saved-reviews.json"),
            JSON.stringify({ subjectId: scope.id, branch: anchor, current, changed }), { flag: "wx" });
        } finally { store.close(); }
      },
    });
    pi.on("message_end", async ({ message }) => {
      if (message.role !== "custom" || message.customType !== "pi-better-harness:supervisor-delivery") return;
      const root = process.env.PI_FAKE_GATE_DIR!;
      const started = join(root, "supervisor-live-append.started");
      if (existsSync(started)) return;
      writeFileSync(started, JSON.stringify(message.details));
      const deadline = Date.now() + 8000;
      while (!existsSync(join(root, "supervisor-live-append.release")) && Date.now() < deadline) await delay(15);
    });
  }
  pi.registerCommand("fixture-console", {
    description: "Open the installed Console for the private investigation replay",
    async handler(_args, ctx) {
      const agent = getAgentDir();
      const installed = join(agent, "npm/node_modules/pi-better-harness");
      const { observedProfile } = await import(pathToFileURL(join(installed, "extensions/shared-runtime-profile.ts")).href);
      const host = observedProfile(agent)?.embedded();
      assert.ok(host?.supervisorAvailable, "The installed Embedded host did not advertise Supervisor");
      await assert.rejects(host.client.request("console_supervisor_reviews", { payload: { op: "pending" } }), /authenticated local Web Console/);
      const { startPromptWeb } = await import(pathToFileURL(join(installed, "lib/prompt-web.mjs")).href);
      web = await startPromptWeb(agent);
      const path = join(process.env.PI_FAKE_GATE_DIR!, `console-private-${ctx.sessionManager.getSessionId()}.json`);
      writeFileSync(path, JSON.stringify({ url: web!.url, token: web!.token }), { mode: 0o600, flag: "wx" });
    },
  });
  pi.on("session_shutdown", () => web?.close());
}
