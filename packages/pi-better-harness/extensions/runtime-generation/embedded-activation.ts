import { closeSync } from "node:fs";
import { pathToFileURL } from "node:url";
import type { EmbeddedHandoffCause, EmbeddedHost, foregroundProfile } from "../shared-runtime-profile.ts";
import type { Candidate, EmbeddedPreflight, UpgradeObservation } from "./embedded-preflight.ts";
import { foregroundEmbeddedPreflight } from "./foreground-preflight.ts";
import { embeddedEntry, type ForegroundGeneration, type Generation } from "./generation.ts";
import type { ObservationCoverageProvider } from "pi-better-server/src/runtime/shared-observation.ts";

export function embeddedActivation(profile: ReturnType<typeof foregroundProfile>, initial: ForegroundGeneration,
    options: { sharedSubagents: boolean; ordinarySubagents: boolean; observationCoverage?: ObservationCoverageProvider }) {
  let serving = initial;
  let running: Candidate | undefined;

  async function handoff(preflight: EmbeddedPreflight, candidate: Candidate, generation: Generation) {
    let ownedByHost = false;
    try {
      if (running !== candidate) return;
      return await profile.handoffEmbedded({
        generation: generation.root,
        async stage() {
          const module = await import(pathToFileURL(embeddedEntry(generation)).href);
          const host: EmbeddedHost = await module.stageSharedEmbeddedBackground(profile.agentDir, {
            ...options, generationLease: generation.leaseFd, observationBuildId: generation.buildId,
          });
          const stop = host.stop.bind(host);
          let stopping: ReturnType<typeof stop> | undefined;
          // Keep retained code available through host retirement and let admitted
          // workers continue to hold their own inherited generation leases.
          host.stop = cleanup => stopping ??= stop(cleanup).then(() => closeSync(generation.leaseFd));
          ownedByHost = true;
          return host;
        },
        async revalidate() {
          const verified = await preflight.revalidate(candidate);
          if (!verified) return false;
          closeSync(verified.leaseFd);
          return running === candidate && verified.root === generation.root && verified.buildId === generation.buildId;
        },
      });
    } finally {
      if (!ownedByHost) closeSync(generation.leaseFd);
    }
  }

  async function adopt(preflight: EmbeddedPreflight, candidate: Candidate) {
    while (running === candidate) {
      const generation = await preflight.revalidate(candidate);
      if (!generation) return reportBlocked(preflight, candidate, "candidate-unverified");
      const result = await handoff(preflight, candidate, generation);
      if (!result) return;
      if (result.status === "switched" || result.status === "already-serving") {
        serving = generation;
        preflight.reportOutcome(candidate, "switched");
        return;
      }
      if (result.status === "restart-required") return preflight.reportOutcome(candidate, "restart-required");
      if (result.status === "blocked") return reportBlocked(preflight, candidate, result.cause);
      if (result.status === "deferred") {
        preflight.reportOutcome(candidate, "deferred");
        await result.ready;
      }
    }
  }

  function reportBlocked(preflight: EmbeddedPreflight, candidate: Candidate, cause: EmbeddedHandoffCause) {
    const { status } = preflight.observation();
    if (status === "ready" || status === "deferred") preflight.reportOutcome(candidate, "blocked", cause);
  }

  return {
    serving: () => serving,
    changed(observation: UpgradeObservation) {
      if (observation.status !== "ready") return;
      void foregroundEmbeddedPreflight(profile.agentDir).then(preflight => {
        if (!preflight) return;
        const candidate = preflight.candidate();
        if (!candidate || candidate.commit === running?.commit || preflight.observation().status !== "ready") return;
        running = candidate;
        return adopt(preflight, candidate).catch(() => reportBlocked(preflight, candidate, "activation-failed")).finally(() => {
          if (running === candidate) running = undefined;
        });
      });
    },
  };
}
