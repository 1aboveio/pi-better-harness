import { createHash, randomUUID } from "node:crypto";
import { closeSync, lstatSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { checkCommit, installedBuild, lockBuildStore, safeFile, type CheckWindowsPath } from "./installed-build.ts";
import { ensurePrivateDirectory, privateDirectory, resolveRetainedDependency, retainCandidateGeneration } from "./generation.ts";

export const candidateRecord = "current.json";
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

/** The build store's writer fence also serializes publication and prompt claims. The
 * dedicated directory carries upgrade-only notifications across foreground processes. */
export async function openCandidateJournal(agentPath: string) {
  const agent = realpathSync(agentPath);
  const windows = process.platform === "win32";
  const native = windows ? await import("pi-better-server/src/runtime/windows-directory.ts") : undefined;
  const check: CheckWindowsPath | undefined = native?.checkWindowsPrivateChild;
  if (native) native.ensureWindowsCodeDirectory(agentPath, false);
  else privateDirectory(agentPath, true);
  const directory = join(agent, "embedded-preflight-v1");
  const npm = join(agent, "npm"), modules = join(npm, "node_modules");
  if (native) native.ensureWindowsCodeDirectory(directory);
  else ensurePrivateDirectory(directory);
  const path = join(directory, candidateRecord);

  function installation() {
    for (const path of [npm, modules]) {
      if (check) check(path, true);
      else privateDirectory(path, true);
    }
    return digest([stamp(safeFile(join(npm, publicLock), check)), stamp(safeFile(join(modules, hiddenLock), check))]);
  }

  function read(): CandidateRecord | undefined {
    if (!lstatSync(path, { throwIfNoEntry: false })) return;
    const stat = safeFile(path, check);
    if (stat.size > 16384n) throw new Error("Oversize Embedded candidate record");
    const record = JSON.parse(readFileSync(path, "utf8")) as CandidateRecord;
    if (record.version !== 1) throw new Error("Unsupported Embedded candidate record version");
    return record;
  }

  function write(record: CandidateRecord) {
    const temporary = join(directory, `candidate-${randomUUID()}.tmp`);
    try {
      writeFileSync(temporary, JSON.stringify(record), { flag: "wx", mode: 0o600 });
      renameSync(temporary, path);
    } finally { rmSync(temporary, { force: true }); }
  }

  return { agent, directory, npm, modules, read, installation, installedId: () => installedBuild(npm, check).id,
    async publish(commit: string): Promise<CandidateRecord> {
      // Opening a writer while an async Windows read owns it can block the same
      // event loop. All local operations on this journal enter the same queue.
      return serialized(directory, async () => {
        const lock = lockBuildStore(directory, check);
        try {
          if (commit !== installation()) throw new Error("npm commit changed during Embedded publication");
          const previous = read();
          if (previous?.candidate.commit === commit) return previous;
          const build = installedBuild(npm, check);
          const generation = await retainCandidateGeneration(agent, build, true);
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
            if (commit !== installation()) throw new Error("npm commit changed during Embedded publication");
            const record = { version: 1 as const, candidate };
            write(record);
            return record;
          } finally { closeSync(generation.leaseFd); }
        } finally { lock.close(); }
      });
    },
    decision(candidate: Candidate, risks: Risk[], settle?: Pick<Decision, "state" | "claim">) {
      return serialized(directory, () => {
        const lock = lockBuildStore(directory, check);
        try {
          if (candidate.commit !== installation()) return;
          const current = read();
          if (current?.candidate.commit !== candidate.commit || current.candidate.buildId !== candidate.buildId) return;
          const existing = current.decision;
          const same = existing && digest(existing.risks) === digest(risks);
          if (settle && (!same || existing.claim !== settle.claim || existing.state !== "pending")) return;
          if (!settle && same) return { decision: existing, claimed: false };
          const decision: Decision = { risks, ...(settle ?? { state: "pending", claim: randomUUID() }) };
          write({ ...current, decision });
          return { decision, claimed: !settle };
        } finally { lock.close(); }
      });
    },
    async acquire(candidate: Candidate) {
      return serialized(directory, async () => {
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
