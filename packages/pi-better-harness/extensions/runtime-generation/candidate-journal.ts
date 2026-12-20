import { createHash, randomUUID } from "node:crypto";
import { closeSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { checkCommit, installedBuild, safeFile, type CheckWindowsPath } from "./installed-build.ts";
import { privateDirectory, resolveRetainedDependency, retainCandidateGeneration, withCandidatePreparation } from "./generation.ts";

export const hiddenLock = ".package-lock.json";
export const publicLock = "package-lock.json";

export type EmbeddedContract = {
  transport: number; protocol: number; schemas: number[]; record: number; capabilities: string[]; policy: number;
};

export type Candidate = {
  commit: string; buildId: string; serverVersion: string; abi: string; node: string; sdk: string; contract: EmbeddedContract | null;
};
export type Risk = "supervisor-recipient-unverified";
export type Decision = { risks: Risk[]; state: "pending" | "approved" | "declined" | "unanswered"; claim: string };
export type CandidateRecord = { version: 1; candidate: Candidate; decision?: Decision };
export type UpgradeCoordination = {
  read(): string | undefined;
  replace(expected: string | undefined, next: string): boolean;
  watch(wake: () => void): () => void;
  close(): void;
};

const digest = (data: unknown) => createHash("sha256").update(JSON.stringify(data)).digest("hex");
const stamp = (stat: ReturnType<typeof safeFile>) => [stat.dev, stat.ino, stat.ctimeNs, stat.size].map(String);

function contractFrom(value: unknown): EmbeddedContract | null {
  if (typeof value !== "object" || value === null) return null;
  const { transport, protocol, schemas, record, capabilities, policy } = value as EmbeddedContract;
  if (![transport, protocol, record, policy].every(Number.isSafeInteger) || !Array.isArray(schemas) ||
      !schemas.every(Number.isSafeInteger) || schemas.length > 16 || !Array.isArray(capabilities) || capabilities.length > 64 ||
      !capabilities.every(item => typeof item === "string" && /^[a-z0-9-]{1,64}$/.test(item))) return null;
  return { transport, protocol, schemas, record, capabilities, policy };
}

export async function openCandidateJournal(agentPath: string, openCoordination: () => Promise<UpgradeCoordination>) {
  const agent = realpathSync(agentPath);
  const windows = process.platform === "win32";
  const native = windows ? await import("pi-better-server/src/runtime/windows-directory.ts") : undefined;
  const check: CheckWindowsPath | undefined = native?.checkWindowsPrivateChild;
  if (native) native.ensureWindowsCodeDirectory(agentPath, false);
  else privateDirectory(agentPath, true);
  const npm = join(agent, "npm"), modules = join(npm, "node_modules");
  const coordination = await openCoordination();

  function installation() {
    for (const path of [npm, modules]) {
      if (check) check(path, true);
      else privateDirectory(path, true);
    }
    return digest([stamp(safeFile(join(npm, publicLock), check)), stamp(safeFile(join(modules, hiddenLock), check))]);
  }

  function decode(raw: string | undefined): CandidateRecord | undefined {
    if (raw === undefined) return;
    if (Buffer.byteLength(raw) > 16384) throw new Error("Oversize Embedded candidate record");
    const record = JSON.parse(raw) as CandidateRecord;
    if (record.version !== 1) throw new Error("Unsupported Embedded candidate record version");
    return record;
  }

  return { agent, npm, modules, read: () => decode(coordination.read()), installation, installedId: () => installedBuild(npm, check).id,
    watch: coordination.watch, close: coordination.close,
    async publish(commit: string): Promise<CandidateRecord> {
      // Serialize local build-lock users as well as peer processes, since Windows
      // package inspection awaits reads while holding the build lock.
      return serialized(agent, () => withCandidatePreparation(agent, async retain => {
        if (commit !== installation()) throw new Error("npm commit changed during Embedded publication");
        const previous = decode(coordination.read());
        if (previous?.candidate.commit === commit) return previous;
        const build = installedBuild(npm, check);
        const generation = await retain(build);
        try {
          const server = dirname(resolveRetainedDependency(generation.root, "pi-better-server/package.json"));
          const manifest = JSON.parse(readFileSync(join(server, "package.json"), "utf8"));
          const contract = join(server, "src/runtime/embedded-preflight.json");
          if (typeof manifest.version !== "string" || !/^\d+\.\d+\.\d+(?:[-+][\w.+-]{1,60})?$/.test(manifest.version)) {
            throw new Error("Invalid installed Server version");
          }
          const range = (value: unknown) => typeof value === "string" && value.length <= 256 ? value : "";
          const candidate: Candidate = { commit, buildId: build.id, serverVersion: manifest.version, abi: process.versions.modules,
            node: range(manifest.engines?.node), sdk: range(manifest.peerDependencies?.["@earendil-works/pi-coding-agent"]),
            contract: lstatSync(contract, { throwIfNoEntry: false }) ? contractFrom(JSON.parse(readFileSync(contract, "utf8"))) : null };
          checkCommit(build, check);
          const record = { version: 1 as const, candidate };
          const encoded = JSON.stringify(record);
          for (;;) {
            const current = coordination.read();
            if (commit !== installation()) throw new Error("npm commit changed during Embedded publication");
            if (coordination.replace(current, encoded)) return record;
          }
        } finally { closeSync(generation.leaseFd); }
      }));
    },
    decision(candidate: Candidate, risks: Risk[], settle?: Pick<Decision, "state" | "claim">) {
      for (;;) {
        const raw = coordination.read();
        if (candidate.commit !== installation()) return;
        const current = decode(raw);
        if (current?.candidate.commit !== candidate.commit || current.candidate.buildId !== candidate.buildId) return;
        const existing = current.decision;
        const same = existing && digest(existing.risks) === digest(risks);
        if (settle && (!same || existing.claim !== settle.claim || existing.state !== "pending")) return;
        if (!settle && same) return { decision: existing, claimed: false };
        const decision: Decision = { risks, ...(settle ?? { state: "pending", claim: randomUUID() }) };
        if (coordination.replace(raw, JSON.stringify({ ...current, decision }))) return { decision, claimed: !settle };
      }
    },
    async acquire(candidate: Candidate) {
      return serialized(agent, async () => {
        if (candidate.commit !== installation()) return;
        const build = installedBuild(npm, check);
        if (candidate.buildId !== build.id) return;
        const generation = await retainCandidateGeneration(agent, build);
        try { if (candidate.commit === installation()) return generation; }
        catch (error) { closeSync(generation.leaseFd); throw error; }
        closeSync(generation.leaseFd);
      });
    },
  };
}

const operations = new Map<string, Promise<unknown>>();
function serialized<T>(key: string, run: () => T | Promise<T>) {
  const pending = (operations.get(key) ?? Promise.resolve()).catch(() => undefined).then(run);
  operations.set(key, pending);
  const clear = () => { if (operations.get(key) === pending) operations.delete(key); };
  void pending.then(clear, clear);
  return pending;
}
