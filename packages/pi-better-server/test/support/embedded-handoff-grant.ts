import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { EmbeddedHost } from "../../../pi-better-background-tasks/src/shared-runtime-profile.ts";
// @ts-expect-error Generated canonical native identity.
import { readAdmissionStartToken } from "../../src/runtime/domain/background-service/process-identity.domain.mjs";

export function requestHandoffBackground(workspace: string) {
  return async (host: EmbeddedHost, tool: string, params: object, parametersDigest?: string, sessionId = "owner", key: string = randomUUID(), branchIds = ["original-branch"]) => {
    const grants = join(host.root, "background-tool-admission");
    mkdirSync(grants, { recursive: true, mode: 0o700 });
    const id = randomUUID(), secret = randomBytes(32).toString("hex"), path = join(grants, `${id}.json`);
    const client = host.connect();
    writeFileSync(path, JSON.stringify({ id, version: 2, instanceId: host.instanceId,
      secretHash: createHash("sha256").update(secret).digest("hex"), key, tool, params, parametersDigest,
      owner: { kind: "parent-session", workspace, sessionId }, branchIds,
      pid: process.pid, start: readAdmissionStartToken(process.pid), projectTrusted: true }), { flag: "wx", mode: 0o600 });
    try { await client.ready; return await client.request("runtime_background_tool", { authority: { id, secret } }); }
    finally { client.close(); rmSync(path, { force: true }); }
  };
}
