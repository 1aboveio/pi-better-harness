import { lstatSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { executionOwnerStatus, openSharedBackground, type ExecutionOwner } from "./shared-background.ts";
import { acquireMutationStore } from "./mutation-store.ts";
import { embeddedUpgradeNotifications } from "./subagent-wake.ts";
// @ts-expect-error Generated canonical compatibility and policy readers.
import { verifyCoordination } from "./domain/coordinator/src/compatibility.mjs";
// @ts-expect-error Generated canonical compatibility and policy readers.
import { readPermissionSettings } from "./domain/sandbox-policy/permission-settings.domain.mjs";

export type EmbeddedCandidateInputs = { abi: string; node: string; sdk: string; contract: {
  transport: number; protocol: number; schemas: number[]; record: number; capabilities: string[]; policy: number;
} | null };

const require = createRequire(import.meta.url);
const semver = require("semver") as { satisfies(version: string, range: string): boolean };
const requiredCapabilities = ["runtime-state-v1", "runtime-subscriptions-v1", "runtime-shared-background-v1",
  "runtime-background-admission-v2", "runtime-cancellation-v1", "runtime-result-supervision-v1", "operation-revisions-v1"];
type Context = { agentDir: string; root: string; instanceId: string; sdkDirectory: string;
  projectTrusted: () => boolean; sharedSubagents: boolean };

/** Use the same namespace, coordinator connection and scoped wake path as the Embedded host. */
export function openEmbeddedUpgradeCoordination(agentDir: string, instanceId: string, root?: string) {
  const shared = openSharedBackground(agentDir, instanceId);
  if (root !== undefined && root !== shared.root) throw new Error("Serving Embedded namespace changed");
  const lease = acquireMutationStore(shared.root, true);
  const notifications = embeddedUpgradeNotifications(shared);
  return {
    read(): string | undefined { shared.verify(); return lease.store.readEmbeddedUpgrade(); },
    replace(expected: string | undefined, next: string): boolean {
      shared.verify();
      if (!lease.store.replaceEmbeddedUpgrade(expected, next)) return false;
      notifications.hint();
      return true;
    },
    watch: notifications.watch,
    close: lease.release,
  };
}

/** Run from the serving build. Inspect current inputs without importing the candidate or opening a writer. */
export function checkEmbeddedCandidate(candidate: EmbeddedCandidateInputs, context: Context) {
  const { contract } = candidate;
  function check<T extends string>(id: T, verify: () => boolean | undefined) {
    let result: boolean | undefined;
    try { result = verify(); } catch { /* A missing observation cannot authorize a switch. */ }
    return { id, status: result === undefined ? "unknown" as const : result ? "pass" as const : "fail" as const };
  }
  const checks = [
    check("abi", () => candidate.abi === process.versions.modules && Boolean(candidate.node.trim()) && semver.satisfies(process.version, candidate.node)),
    check("sdk", () => {
      const sdk = JSON.parse(readFileSync(join(context.sdkDirectory, "package.json"), "utf8"));
      return sdk.name === "@earendil-works/pi-coding-agent" && Boolean(candidate.sdk.trim()) && semver.satisfies(sdk.version, candidate.sdk);
    }),
    check("capabilities", () => contract && contract.transport === 1 &&
      [...requiredCapabilities, ...(context.sharedSubagents ? ["runtime-shared-subagent-v1", "runtime-shared-subagent-tools-v1"] : [])]
        .every(id => contract.capabilities.includes(id)) || false),
    check("policy", () => {
      if (contract?.policy !== 1) return false;
      const trust = context.projectTrusted();
      readPermissionSettings({ agentDir: () => context.agentDir });
      return typeof trust === "boolean";
    }),
  ];
  let ownership: boolean | undefined, durable: boolean | undefined;
  try {
    if (!lstatSync(context.root, { throwIfNoEntry: false })?.isDirectory()) throw new Error("Serving Embedded namespace is unavailable");
    const shared = openSharedBackground(context.agentDir, context.instanceId);
    if (shared.root !== context.root || executionOwnerStatus(shared.owner) !== "verified") ownership = false;
    else {
      const { DatabaseSync } = require("node:sqlite") as typeof import("node:sqlite");
      const db = new DatabaseSync(shared.database, { readOnly: true });
      try {
        db.exec("BEGIN");
        durable = check("durable", () => {
          if (!contract) return false;
          const observed = verifyCoordination({ db }, contract.protocol, true);
          return contract.protocol === 2 && contract.schemas.includes(observed.storageSchema) &&
            observed.operationRecordVersion === contract.record && observed.capabilities.every((id: string) => contract.capabilities.includes(id));
        }).status === "pass";
        const hasSubagentSlots = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='shared_subagent_slots_v1'").get();
        // Capacity is shared, but each execution kind records its own writer fence.
        const background = db.prepare(`SELECT DISTINCT json_extract(s.value, '$.writerFence') AS owner
          FROM shared_background_active a LEFT JOIN coordinator_state s ON s.key=a.request_key
          ${hasSubagentSlots ? "WHERE NOT EXISTS (SELECT 1 FROM shared_subagent_slots_v1 slot WHERE slot.slot=a.request_key)" : ""}
          LIMIT 129`).all();
        const subagents = hasSubagentSlots ? db.prepare(`SELECT DISTINCT i.writer AS owner
          FROM shared_subagent_slots_v1 s LEFT JOIN shared_subagent_intents_v1 i USING(owner,key) LIMIT 129`).all() : [];
        const verified = (row: typeof background[number]) => {
          if (typeof row.owner !== "string") return false;
          const owner = JSON.parse(row.owner) as ExecutionOwner;
          return typeof owner.instance === "string" && owner.instance.length > 0 && typeof owner.start === "string" &&
            executionOwnerStatus(owner) === "verified";
        };
        ownership = background.length < 129 && subagents.length < 129 && [...background, ...subagents].every(verified);
      } finally { db.close(); }
    }
  } catch { /* Unknown namespace, owner or durable layouts block preflight. */ }
  return [...checks, check("ownership", () => ownership), check("durable", () => durable)];
}
