// Generated fixed launch domain from packages/pi-better-subagents/supervisor-client.mjs. Do not edit directly.
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { realpathSync } from "node:fs";
import { createCatalogHostAdapter } from "./catalog-host-admission.domain.mjs";
import { createAgentSessionSettings } from "./agent-session-settings.domain.mjs";
import { openSharedCatalog } from "./shared-catalog.domain.mjs";
import { resolveSelection } from "./catalog-resolver.domain.mjs";
import { OPERATIONS_ATTEMPT_ID_ENV, OPERATIONS_CONVERSATION_ID_ENV, OPERATIONS_RUN_ID_ENV } from "./operation-bridge-types.domain.mjs";
import { readMeta } from "./registry.domain.mjs";
let knownAssignment;
export function supervisorAssignment(owner) {
    const runId = process.env[OPERATIONS_RUN_ID_ENV];
    if (!runId || !/^[a-zA-Z0-9_-]{1,128}$/.test(runId) || process.env[OPERATIONS_CONVERSATION_ID_ENV] !== owner.sessionId)
        return;
    const attemptId = process.env[OPERATIONS_ATTEMPT_ID_ENV] ?? runId;
    if (knownAssignment?.runId === runId && knownAssignment.agentDir === owner.agentDir && knownAssignment.sessionId === owner.sessionId &&
        knownAssignment.workspace === owner.workspace && knownAssignment.ref.attemptId === attemptId)
        return knownAssignment.ref;
    try {
        if (realpathSync(getAgentDir()) !== owner.agentDir)
            return;
    }
    catch {
        return;
    }
    const binding = readMeta(runId)?.assignment;
    if (binding?.owner.kind !== "worker-conversation" || binding.owner.sessionId !== owner.sessionId || binding.owner.workspace !== owner.workspace)
        return;
    const ref = { assignmentId: binding.assignmentId, attemptId };
    knownAssignment = { runId, ...owner, ref };
    return ref;
}
export async function openSupervisorClient(pi, ctx, signal) {
    const settings = createAgentSessionSettings(pi);
    settings.restore(ctx);
    // Pi loads extensions independently. Bind this request to its own live host context.
    const host = createCatalogHostAdapter();
    host.noteCatalogHostContext(ctx, () => settings.snapshot());
    let catalog;
    try {
        catalog = await openSharedCatalog(ctx.cwd, getAgentDir(), ctx.sessionManager.getSessionId(), undefined, signal, host.catalogHostAuthority);
    }
    catch (error) {
        host.closeCatalogHost();
        throw error;
    }
    return {
        close() { catalog.close(); host.closeCatalogHost(); },
        review: catalog.review,
        decision: catalog.decision,
        sharedReadDiagnosis: catalog.sharedReadDiagnosis,
        async role() {
            settings.restore(ctx);
            const snapshot = await catalog.get(settings.snapshot());
            const selected = resolveSelection(snapshot, { roleId: "role.supervisor" });
            if (!selected.launchable || !selected.effective)
                return;
            const { instructions, model, effort } = selected.effective;
            return { revision: snapshot.revision, instructions, model: model.value, effort: effort.value };
        },
    };
}
