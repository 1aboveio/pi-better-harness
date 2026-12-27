import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import * as direct from "../catalog-runtime.ts";
import * as hosted from "../../pi-better-server/src/runtime/domain/subagents/catalog-runtime.domain.mjs";

test("worker admission refuses the User Proxy by role or named agent, including a personal role override", async t => {
    const userRoot = mkdtempSync(join(tmpdir(), "user-proxy-role-"));
    t.after(() => rmSync(userRoot, { recursive: true, force: true }));
    const roles = join(userRoot, "agents", "roles");
    const agents = join(userRoot, "agents", "agents");
    mkdirSync(roles, { recursive: true });
    mkdirSync(agents);
    writeFileSync(join(roles, "proxy.md"), `---
schema: pi-agent/v1
kind: role
id: role.user-proxy
name: Personal Proxy
defaults:
  model: test/available
  effort: off
---
Edited instructions.
`);
    writeFileSync(join(agents, "named.md"), `---
schema: pi-agent/v1
kind: agent
id: agent.named
name: Named Proxy
roleId: role.user-proxy
---
Named agent instructions.
`);
    const host = {
        cwd: userRoot, userRoot, projectTrusted: true, foregroundModel: "test/available",
        registry: { getAvailable: () => [{ provider: "test", id: "available", reasoning: false }] },
    };
    for (const runtime of [direct, hosted]) {
        const snapshot = runtime.loadLaunchSnapshot(host);
        for (const selector of [{ role: "user-proxy" }, { role: "role.user-proxy" }, { agent: "agent.named" }]) {
            const prepared = await runtime.prepareCatalogJob(snapshot, {
                prompt: "Run an ordinary worker", tools: "read,bash,write", model: "test/available", ...selector,
            }, host);
            assert.equal(prepared.status, "blocked");
            assert.match(prepared.message, /reserved for Auto Mode decisions/);
        }
    }
});
