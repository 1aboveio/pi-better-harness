import { realpathSync } from "node:fs";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { supervisorOutcome } from "pi-better-background-tasks/src/ci-observation.ts";
import { deliveryProgressForOperator, recordOperatorDeliveryProgress } from "pi-better-server/src/runtime/delivery-drift-intake.ts";
import { deliveryWatchTarget, exactHead } from "pi-better-server/src/runtime/delivery-watch-terminal.ts";

function progressContext(ctx: ExtensionContext) {
  if (!ctx.isProjectTrusted()) return;
  const manager = ctx.sessionManager;
  const branch = manager.getBranch();
  const outcome = supervisorOutcome(branch);
  if (!outcome) return;
  return { workspace: realpathSync(ctx.cwd), sessionId: manager.getSessionId(), sessionFile: manager.getSessionFile(),
    branchIds: branch.map(entry => entry.id), outcome, outcomeTimestamp: branch.find(entry => entry.id === outcome.id)?.timestamp };
}

/** The interactive operator is the verifier. Agent tool calls have no attestation action. */
export function registerDeliveryProgress(pi: Pick<ExtensionAPI, "registerCommand">, unavailable?: () => string) {
  pi.registerCommand("supervisor-verify-delivery", {
    description: "Record independently verified progress for a tracked PR and the active Outcome.",
    async handler(args, ctx) {
      if (!ctx.hasUI) return;
      const [subject, head, evidenceUrl, extra] = args.trim().split(/\s+/);
      const match = /^([^#]+)#([1-9]\d*)$/.exec(subject ?? "");
      const target = match && deliveryWatchTarget(match[1], Number(match[2]));
      if (!target || !exactHead(head) || !evidenceUrl || extra) {
        return ctx.ui.notify("Use /harness-settings supervisor-verify-delivery owner/repo#PR full-head-SHA https://verification-permalink", "warning");
      }
      if (unavailable) return ctx.ui.notify(unavailable(), "warning");
      try {
        const root = realpathSync(getAgentDir());
        const context = progressContext(ctx);
        const binding = context && deliveryProgressForOperator(root, context, target, head, evidenceUrl);
        if (!binding) return ctx.ui.notify("No matching tracked candidate and active Outcome, or invalid HTTPS evidence link.", "warning");
        const confirmed = await ctx.ui.confirm("Record verified delivery progress?", [
          `${target.repository}#${target.pullRequest} at ${head}`,
          `Outcome criterion: ${binding.criterion}`,
          `Evidence: ${evidenceUrl}`,
          "Confirm only if you checked that this evidence shows new progress toward the criterion on this exact head.",
        ].join("\n"));
        if (!confirmed) return;
        const current = progressContext(ctx);
        const recorded = current && recordOperatorDeliveryProgress(root, current, target, head, binding.scope, evidenceUrl);
        if (!recorded) return ctx.ui.notify("The tracked candidate or active Outcome changed. Verification was not recorded.", "warning");
        ctx.ui.notify(recorded === "duplicate" ? "This verification was already recorded." : "Verified delivery progress recorded.", "info");
      } catch {
        ctx.ui.notify("Verified delivery progress could not be recorded.", "error");
      }
    },
  });
}
