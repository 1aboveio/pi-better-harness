import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { currentOwnerIdentity, ownerIdentityVerified, type DaemonOwnerIdentity } from "../daemon-owner.ts";
import { isPrivateRuntimePath } from "./windows-native.ts";

const lifetimeMs = 20_000;
const authorityDir = (root: string) => join(root, "supervisor-console-admission");
const sha = (text: string) => createHash("sha256").update(text).digest("hex");

function privateDirectory(path: string) {
  const stat = lstatSync(path);
  if (!stat.isDirectory() || !isPrivateRuntimePath(path, stat)) throw new Error("Supervisor Console authority refused.");
}

/** Only the authenticated local Web Console handler issues one of these ephemeral grants. */
export function prepareSupervisorConsoleGrant(root: string, instanceId: string, payload: Record<string, unknown>) {
  const directory = authorityDir(root);
  mkdirSync(directory, { mode: 0o700, recursive: true });
  privateDirectory(directory);
  const id = randomUUID();
  const secret = randomBytes(32).toString("hex");
  const path = join(directory, `${id}.json`);
  writeFileSync(path, JSON.stringify({ version: 1, instanceId, actor: currentOwnerIdentity(id), createdAt: Date.now(),
    secretHash: sha(secret), payloadHash: sha(JSON.stringify(payload)) }), { flag: "wx", mode: 0o600 });
  return { authority: { id, secret }, close() { rmSync(path, { force: true }); } };
}

/** Consume the proof before reading or mutating the journal. A retry requires a fresh Web request. */
export function acceptSupervisorConsoleGrant(root: string, instanceId: string, authority: unknown, payload: unknown): Record<string, unknown> {
  const refused = () => new Error("Supervisor review requires an authenticated local Web Console request.");
  const proof = authority as { id?: unknown; secret?: unknown } | null;
  if (!proof || typeof proof.id !== "string" || !/^[0-9a-f-]{36}$/.test(proof.id) ||
    typeof proof.secret !== "string" || !/^[0-9a-f]{64}$/.test(proof.secret) || !payload || typeof payload !== "object" || Array.isArray(payload)) throw refused();
  const directory = authorityDir(root);
  const path = join(directory, `${proof.id}.json`);
  try {
    privateDirectory(directory);
    const stat = lstatSync(path);
    if (!stat.isFile() || !isPrivateRuntimePath(path, stat) || stat.size > 4096) throw refused();
    const record = JSON.parse(readFileSync(path, "utf8")) as {
      version: number; instanceId: string; actor: DaemonOwnerIdentity; createdAt: number; secretHash: string; payloadHash: string;
    };
    const now = Date.now();
    if (record.version !== 1 || record.instanceId !== instanceId || !Number.isSafeInteger(record.createdAt) ||
      record.createdAt > now || now - record.createdAt > lifetimeMs || typeof record.secretHash !== "string" || !/^[0-9a-f]{64}$/.test(record.secretHash) ||
      !timingSafeEqual(Buffer.from(record.secretHash, "hex"), Buffer.from(sha(proof.secret), "hex")) || record.payloadHash !== sha(JSON.stringify(payload)) ||
      record.actor?.token !== proof.id || !Number.isSafeInteger(record.actor.pid) || record.actor.pid <= 0 || !ownerIdentityVerified(record.actor)) throw refused();
    rmSync(path);
    return payload as Record<string, unknown>;
  } catch { throw refused(); }
}
