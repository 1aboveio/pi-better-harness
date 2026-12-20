import { getPackageDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { openEmbeddedPreflight, type EmbeddedPreflight, type UpgradeObservation } from "./embedded-preflight.ts";
import { embeddedEntry, type ForegroundGeneration } from "./generation.ts";
import type { foregroundProfile } from "../shared-runtime-profile.ts";

const symbol = Symbol.for("pi-better-harness:embedded-preflight-windows-v1");
type Window = {
  context?: ExtensionContext;
  participant: ReturnType<typeof openEmbeddedPreflight>;
};
const foregrounds = (globalThis as typeof globalThis & { [symbol]?: Map<string, Window> })[symbol] ??= new Map();

export async function foregroundEmbeddedPreflight(agent: string): Promise<EmbeddedPreflight | undefined> {
  return foregrounds.get(agent)?.participant.catch(() => undefined);
}

type HandoffOptions = { serving(): ForegroundGeneration; changed(observation: UpgradeObservation): void };

export function attachEmbeddedPreflight(pi: ExtensionAPI, profile: ReturnType<typeof foregroundProfile>, serving: ForegroundGeneration,
    handoff?: HandoffOptions) {
  const agentDir = profile.agentDir;
  const sdkDirectory = getPackageDir();
  // Resolve the verifier in the retained serving tree, never the mutable npm tree.
  let session: ExtensionContext | undefined;
  pi.on("session_start", (_event, ctx) => {
    session = ctx;
    void profile.start().then(async () => {
      const host = profile.embedded();
      if (!host || session !== ctx) return;
      let window = foregrounds.get(agentDir);
      if (!window) {
        const retainedVerifier = () => import(pathToFileURL(join(dirname(embeddedEntry(handoff?.serving() ?? serving)), "embedded-preflight.ts")).href);
        const participant = openEmbeddedPreflight({ agentDir, servingBuild: () => (handoff?.serving() ?? serving).buildId,
          handoffSupported: Boolean(handoff) && host.handoff?.version === 1, changed: handoff?.changed,
          async openCoordination() {
            const { openEmbeddedUpgradeCoordination } = await retainedVerifier();
            return openEmbeddedUpgradeCoordination(agentDir, host.instanceId, host.root);
          },
          async checkLocal(candidate) {
            const context = window?.context;
            const currentHost = profile.embedded();
            if (!context || !currentHost) return [];
            const { checkEmbeddedCandidate } = await retainedVerifier();
            const required = await checkEmbeddedCandidate(candidate, { agentDir, root: currentHost.root, instanceId: currentHost.instanceId, sdkDirectory,
              projectTrusted: () => context.isProjectTrusted(), sharedSubagents: Boolean(currentHost.attachSubagentRecipient) });
            return window?.context === context ? required : [];
          },
          canAsk: () => window?.context?.mode === "tui" && window.context.hasUI,
          async ask(candidate, explanation, signal) {
            const context = window?.context;
            if (!context || signal.aborted) return;
            const combined = context.signal ? AbortSignal.any([context.signal, signal]) : signal;
            const answer = await context.ui.confirm(`Allow Embedded build ${candidate.serverVersion} after review?`, explanation, { signal: combined });
            return combined.aborted ? undefined : answer;
          },
        });
        window = { participant };
        foregrounds.set(agentDir, window);
        void participant.catch(() => {
          if (foregrounds.get(agentDir)?.participant === participant) foregrounds.delete(agentDir);
        });
      }
      window.context = ctx;
      const participant = await window.participant;
      if (session === ctx && window.context === ctx && foregrounds.get(agentDir) === window) await participant.resume();
    }).catch(() => { /* An unavailable preflight store must leave the serving host in place. */ });
  });
  pi.on("session_shutdown", async (event, ctx) => {
    session = undefined;
    const window = foregrounds.get(agentDir);
    if (window?.context === ctx) window.context = undefined;
    if (event.reason === "quit" && window) {
      foregrounds.delete(agentDir);
      (await window.participant.catch(() => undefined))?.close();
    }
  });
}
