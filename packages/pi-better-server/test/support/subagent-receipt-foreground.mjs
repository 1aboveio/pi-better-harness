import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { foregroundProfile } from "../../../pi-better-subagents/shared-runtime-profile.ts";
import subagents from "../../../pi-better-subagents/index.ts";
import { startSharedEmbeddedBackground } from "../../src/runtime/embedded.ts";

const departing = process.env.SUBAGENT_RECEIPT_DEPARTING === "1";
const phase = name => process.send({ phase: name });
phase("fixture dependencies loaded");

function offerEmbedded(pi) {
  const profile = foregroundProfile(getAgentDir(), "backgroundTasks", {
    client: new URL("../../../pi-better-background-tasks/runtime-client/src/runtime/client.mjs", import.meta.url),
    async verifyState() { throw new Error("Expected shared Embedded coordination"); },
  });
  profile.offerEmbedded({ async start() {
    phase("starting Embedded host");
    const host = await startSharedEmbeddedBackground(getAgentDir(), { sharedSubagents: true, ordinarySubagents: true })
      .catch(error => {
        phase(`Embedded host startup failed: ${String(error)}`);
        throw error;
      });
    if (!host.attachSubagentRecipient) {
      const detail = host.sharedSubagentRefusal ?? "No shared Subagent recipient";
      phase(`Embedded recipient unavailable: ${detail}`);
      throw new Error(detail);
    }
    phase("Embedded host ready with shared Subagent recipient support");
    return { ...host, attachSubagentRecipient(recipient) {
      let detaching = false;
      const detach = host.attachSubagentRecipient({
        scope: recipient.scope,
        enqueue(event) {
          process.send({ replay: event.id, at: Date.now() });
          recipient.enqueue(event);
        },
        reconcile(receipt, recover) {
          // Keep the staged claim unacknowledged until clean teardown or fresh
          // attachment. Production reconciliation still handles both phases.
          if (departing && !detaching) return;
          recipient.reconcile(receipt, recover);
          process.send({ reconciled: true });
        },
      });
      const scope = recipient.scope();
      if (!scope) phase("Embedded recipient attached without a scope");
      process.send({ attached: scope });
      return () => { detaching = true; detach(); };
    } };
  } });
  phase("Embedded offer registered");
  pi.on("session_start", () => { phase("session_start observed"); });
  // Register after Subagents so its recipient detaches before the store closes.
  pi.on("session_shutdown", async event => {
    if (event.reason === "quit") await profile.stopEmbedded();
  });
}

const { main } = await import(new URL("./main.js", import.meta.resolve("@earendil-works/pi-coding-agent")));
phase("Pi SDK main loaded");
await main(process.argv.slice(2), { extensionFactories: [
  { name: "subagents", factory: subagents },
  { name: "receipt-fixture", factory: offerEmbedded },
] });
