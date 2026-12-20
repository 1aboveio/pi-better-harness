import { closeSync, lstatSync, watch, type FSWatcher } from "node:fs";
import type { EmbeddedHandoffCause } from "../shared-runtime-profile.ts";
import { hiddenLock, openCandidateJournal, publicLock, type Candidate, type CandidateRecord, type Risk, type UpgradeCoordination } from "./candidate-journal.ts";

export type { Candidate } from "./candidate-journal.ts";
export type RequiredCheck = { id: "policy" | "abi" | "sdk" | "capabilities" | "ownership" | "durable";
  status: "pass" | "fail" | "unknown" };
export type UpgradeStatus = "current" | "install-unverified" | "checking" | "blocked" | "awaiting-answer" | "declined" |
  "unanswered" | "ready" | "restart-required" | "deferred" | "switched";
export type UpgradeObservation = {
  installedBuild: string | null; servingBuild: string; serverVersion?: string; status: UpgradeStatus;
  required: RequiredCheck[]; risks: Risk[]; handoffCause?: EmbeddedHandoffCause;
};
type Options = {
  agentDir: string;
  openCoordination?(): Promise<UpgradeCoordination>;
  servingBuild(): string;
  checkLocal(candidate: Candidate): RequiredCheck[] | Promise<RequiredCheck[]>;
  ask?(candidate: Candidate, explanation: string, signal: AbortSignal): Promise<boolean | undefined>;
  canAsk?(): boolean;
  changed?(observation: UpgradeObservation): void;
  handoffSupported?: boolean;
};

const requiredIds = ["policy", "abi", "sdk", "capabilities", "ownership", "durable"] as const;
const risksFor = (candidate: Candidate): Risk[] => candidate.contract && !candidate.contract.capabilities.includes("runtime-supervisor-review-recipient-v1")
  ? ["supervisor-recipient-unverified"] : [];
const riskExplanation = "The replacement has no verified Supervisor review recipient. Pending Supervisor reviews may need the original runtime to deliver them.";

/** One participant per foreground host. Neither task changes nor individual session subscriptions enter this path. */
export async function openEmbeddedPreflight(options: Options) {
  const journal = await openCandidateJournal(options.agentDir, options.openCoordination ?? (async () => {
    const verifier = import.meta.resolve("pi-better-server/src/runtime/embedded-preflight.ts");
    const { openEmbeddedUpgradeCoordination } = await import(verifier);
    return openEmbeddedUpgradeCoordination(options.agentDir, "embedded-preflight");
  }));
  let observation: UpgradeObservation = { servingBuild: options.servingBuild(), installedBuild: null, status: "checking", required: [], risks: [] };
  let selected: Candidate | undefined;
  let lastRecord = "";
  let closed = false;
  let prompt: AbortController | undefined;
  let modulesWatch: FSWatcher | undefined;
  let modulesIdentity: bigint | undefined;
  let inFlight: Promise<void> | undefined;
  let pending = false;
  let force = false;
  let reconciliations = 0;
  let checked: { commit: string; required: RequiredCheck[] } | undefined;

  function update(status: UpgradeStatus, candidate?: Candidate, required: RequiredCheck[] = [], risks: Risk[] = [], installedBuild = candidate?.buildId ?? null,
      handoffCause?: EmbeddedHandoffCause) {
    if (closed) return;
    const next = { installedBuild, servingBuild: options.servingBuild(), serverVersion: candidate?.serverVersion, status, required, risks,
      ...(status === "blocked" && handoffCause && { handoffCause }) };
    if (JSON.stringify(next) === JSON.stringify(observation)) return;
    observation = next;
    options.changed?.(next);
  }

  async function local(candidate: Candidate) {
    let checked: RequiredCheck[] = [];
    try { if (candidate.contract) checked = await options.checkLocal(candidate); }
    catch { /* Failure to collect local evidence blocks this foreground. */ }
    return requiredIds.map(id => checked.find(check => check.id === id) ?? { id, status: "unknown" as const });
  }

  async function review(record: CandidateRecord, fresh: boolean) {
    const { candidate } = record;
    const key = JSON.stringify([candidate.commit, record.decision?.state, record.decision?.risks]);
    if (!fresh && lastRecord === key) return;
    lastRecord = key;
    if (selected?.commit !== candidate.commit) prompt?.abort();
    selected = candidate;
    if (candidate.buildId === options.servingBuild()) {
      if (observation.status === "switched" && observation.installedBuild === candidate.buildId) return;
      return update("current", candidate);
    }
    const risks = risksFor(candidate);
    const required = !fresh && checked?.commit === candidate.commit ? checked.required : await local(candidate);
    checked = { commit: candidate.commit, required };
    if (closed || candidate.commit !== journal.installation()) return;
    if (required.some(check => check.status !== "pass")) return update("blocked", candidate, required, risks);
    if (risks.length) {
      const decision = record.decision;
      if (decision && JSON.stringify(decision.risks) === JSON.stringify(risks)) {
        if (decision.state === "declined" || decision.state === "unanswered") return update(decision.state, candidate, required, risks);
        if (decision.state === "approved") return update(options.handoffSupported === false ? "restart-required" : "ready", candidate, required, risks);
      }
      update("awaiting-answer", candidate, required, risks);
      if (closed || !options.ask || options.canAsk?.() === false || decision?.state === "pending") return;
      const claim = await journal.decision(candidate, risks);
      if (!claim?.claimed || closed) return;
      const controller = prompt = new AbortController();
      // Answer handling is independent of watch reconciliation. A later commit can
      // invalidate the claim while the UI is still open or never answers.
      void Promise.resolve().then(() => options.ask!(candidate, riskExplanation, controller.signal)).then(
        answer => settle(answer), () => settle(undefined),
      ).catch(() => undefined);
      async function settle(answer: boolean | undefined) {
        if (controller.signal.aborted) return;
        await journal.decision(candidate, risks, { claim: claim!.decision.claim,
          state: answer === true ? "approved" : answer === false ? "declined" : "unanswered" });
      }
      return;
    }
    update(options.handoffSupported === false ? "restart-required" : "ready", candidate, required);
  }

  async function reconcile(fresh: boolean) {
    reconciliations++;
    try {
      const commit = journal.installation();
      const record = journal.read();
      if (record?.candidate.commit === commit) return await review(record, fresh);
      if (selected?.commit !== commit) prompt?.abort();
      // The initial serving build is already retained. Skip the package walk until
      // npm commits a different candidate, including when no peer record exists.
      if (!selected && journal.installedId() === options.servingBuild()) return update("current", undefined, [], [], options.servingBuild());
      await review(await journal.publish(commit), fresh);
    } catch {
      lastRecord = "";
      prompt?.abort();
      update("install-unverified");
    }
  }

  function refresh(fresh = false) {
    if (closed) return Promise.resolve();
    pending = true;
    force ||= fresh;
    return inFlight ??= Promise.resolve().then(async () => {
      while (pending && !closed) {
        pending = false;
        const checkAgain = force;
        force = false;
        await reconcile(checkAgain);
      }
    }).finally(() => { inFlight = undefined; });
  }

  function subscribe(path: string, changed: (name: string | null) => void) {
    const watcher = watch(path, { persistent: false }, (_event, name) => changed(name));
    // Resume explicitly reopens missed subscriptions and samples committed state.
    watcher.on("error", () => watcher.close());
    return watcher;
  }
  function watchModules() {
    modulesWatch?.close();
    modulesIdentity = lstatSync(journal.modules, { bigint: true, throwIfNoEntry: false })?.ino;
    try { modulesWatch = subscribe(journal.modules, name => { if (name === hiddenLock) void refresh(); }); }
    catch { modulesWatch = undefined; }
  }
  let npmWatch: FSWatcher | undefined, stopNotifications: (() => void) | undefined;
  function attach() {
    npmWatch?.close();
    stopNotifications?.();
    watchModules();
    npmWatch = subscribe(journal.npm, name => {
      if (name === "node_modules" && lstatSync(journal.modules, { bigint: true, throwIfNoEntry: false })?.ino !== modulesIdentity) {
        watchModules();
        void refresh();
      }
      if (name === publicLock) void refresh();
    });
    stopNotifications = journal.watch(() => { void refresh(); });
  }

  return {
    observation: () => observation,
    metrics: () => ({ reconciliations }),
    async resume() { if (!closed) { attach(); await refresh(true); } },
    /** Acquire a verified immutable build at the switch boundary. The caller owns
     * the returned lease and must release it when all replacement references end. */
    async revalidate(candidate: Candidate) {
      if (closed || options.handoffSupported === false || selected?.commit !== candidate.commit || candidate.buildId === options.servingBuild()) return;
      try {
        const risks = risksFor(candidate);
        const valid = () => {
          const current = journal.read();
          return !closed && current?.candidate.commit === candidate.commit && JSON.stringify(current.candidate) === JSON.stringify(candidate)
            && (!risks.length || current.decision?.state === "approved" && JSON.stringify(current.decision.risks) === JSON.stringify(risks));
        };
        if (!valid()) return;
        const generation = await journal.acquire(candidate);
        if (!generation) return;
        let keep = false;
        try {
          const required = await local(candidate);
          if (valid() && journal.installation() === candidate.commit) {
            keep = required.every(check => check.status === "pass");
            if (!keep) update("blocked", candidate, required, risks);
          }
          if (keep) return generation;
        } finally { if (!keep) closeSync(generation.leaseFd); }
      } catch { /* Retain the serving generation if the target cannot be verified. */ }
    },
    candidate: () => selected,
    reportOutcome(candidate: Candidate, status: "deferred" | "switched" | "blocked" | "restart-required", cause?: EmbeddedHandoffCause) {
      if (selected?.commit === candidate.commit && observation.installedBuild === candidate.buildId)
        update(status, selected, observation.required, observation.risks, candidate.buildId, cause);
    },
    close() {
      if (closed) return;
      closed = true;
      prompt?.abort();
      npmWatch?.close(); modulesWatch?.close(); stopNotifications?.();
      if (inFlight) void inFlight.then(journal.close, journal.close);
      else journal.close();
    },
  };
}

export type EmbeddedPreflight = Awaited<ReturnType<typeof openEmbeddedPreflight>>;
