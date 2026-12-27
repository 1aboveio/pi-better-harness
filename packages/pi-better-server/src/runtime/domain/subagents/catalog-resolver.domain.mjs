// Generated fixed launch domain from packages/pi-better-subagents/catalog-resolver.ts. Do not edit directly.
import { DiagnosticCodes, hasBlockingDiagnostic, shortRoleName, SUGGESTION_REVIEWER_ROLE_ID, USER_PROXY_ROLE_ID, } from "./catalog-schema.domain.mjs";
import { sessionPreferences } from "./agent-session-settings.domain.mjs";
const CAPABILITIES = {
    grantedByCatalog: false,
    note: "Tool selection, extension loading, sandbox, workspace, and nested delegation stay on the existing spawn path. A role name or instruction does not grant or remove capabilities.",
};
const DECISION_ROLE_IDS = new Set([USER_PROXY_ROLE_ID, SUGGESTION_REVIEWER_ROLE_ID]);
export function resolveSelection(snapshot, selector) {
    if (selector.agentId && selector.roleId) {
        const diagnostic = blockedDiagnostic(DiagnosticCodes.ambiguousSelector, `Choose either agent ${selector.agentId} or role ${selector.roleId} for one run, or split the work into two runs. No launch was selected.`);
        return { status: "clarification-needed", launchable: false, diagnostics: [diagnostic] };
    }
    if (!selector.agentId && !selector.roleId) {
        return {
            status: "not-found",
            launchable: false,
            diagnostics: [blockedDiagnostic(DiagnosticCodes.missingSelector, "Pass an agent id or a role id. Catalog-free launches stay on the existing spawn path.")],
        };
    }
    if (selector.roleId)
        return resolveRole(snapshot, selector.roleId);
    return resolveAgent(snapshot, selector.agentId);
}
export function listCatalog(snapshot) {
    const entries = [...snapshot.roles.values(), ...snapshot.agents.values(), ...snapshot.blocked];
    return entries
        .map((entry) => {
        const resolved = entry.kind === "role"
            ? resolveRole(snapshot, entry.id)
            : resolveAgent(snapshot, entry.id);
        return {
            kind: entry.kind,
            id: entry.id,
            name: entry.definition?.name,
            description: entry.definition?.description,
            scope: entry.scope,
            path: entry.duplicate ? undefined : entry.path,
            winningSource: entry.duplicate ? undefined : entry.scope,
            roleId: entry.definition?.kind === "agent" ? entry.definition.roleId : undefined,
            launchable: resolved.launchable,
            schemaLaunchable: entry.schemaLaunchable,
            blocked: !resolved.launchable,
            diagnostics: resolved.diagnostics,
        };
    })
        .sort((left, right) => `${left.kind}\0${left.id}`.localeCompare(`${right.kind}\0${right.id}`));
}
export function inspectCatalog(snapshot, id) {
    const entry = findEntry(snapshot, id);
    if (!entry) {
        const isAgent = id.trim().toLowerCase().startsWith("agent.");
        const diagnostic = blockedDiagnostic(isAgent ? DiagnosticCodes.unknownAgent : DiagnosticCodes.unknownRole, isAgent
            ? `No catalog definition has id ${id}. Check the id, or reload after adding the file. Display names and filenames are not ids.`
            : `No role named ${shortRoleName(id)}. ${validRolesSentence(snapshot)} Check the name, or reload after adding the file. Display names and filenames are not ids.`, id);
        return {
            found: false,
            id,
            roleFound: false,
            validation: [diagnostic],
            launchable: false,
            restrictions: [],
            capabilities: CAPABILITIES,
            shadowed: [],
            snapshotDigest: snapshot.digest,
        };
    }
    const resolved = entry.kind === "role" ? resolveRole(snapshot, id) : resolveAgent(snapshot, id);
    const effective = resolved.effective;
    return {
        found: true,
        id,
        kind: entry.kind,
        name: effective?.name ?? entry.definition?.name,
        description: effective?.description ?? entry.definition?.description,
        winningSource: effective?.source ?? originOf(entry),
        shadowed: entry.unused.map((item) => ({
            scope: item.scope,
            path: item.path,
            contentDigest: item.contentDigest,
            reason: item.reason,
        })),
        roleId: effective?.roleId ?? (entry.definition?.kind === "agent" ? entry.definition.roleId : undefined),
        roleFound: entry.kind === "role" ? entry.structurallyValid : Boolean(effective?.roleSource),
        instructionMode: effective?.instructionMode,
        instructions: effective?.instructions,
        fields: effective ? { model: effective.model, effort: effective.effort, tier: effective.tier } : undefined,
        skills: effective?.skills,
        toolAllowlist: effective?.toolAllowlist,
        validation: resolved.diagnostics,
        launchable: resolved.launchable,
        restrictions: effective?.restrictions ?? entry.definition?.executionRestrictions ?? [],
        capabilities: CAPABILITIES,
        snapshotDigest: snapshot.digest,
    };
}
export const catalogResolutionMetrics = { assemblies: 0, hits: 0 };
const resolutions = new Map();
function resolveCached(snapshot, id, compute) {
    const entry = findEntry(snapshot, id);
    if (!entry)
        return compute();
    const roleId = entry.definition?.kind === "agent" ? entry.definition.roleId : undefined;
    const role = roleId ? findEntry(snapshot, roleId) : undefined;
    const key = JSON.stringify([{ ...entry, unused: undefined }, role && { ...role, unused: undefined }, snapshot.savedSettings?.[id], roleId && snapshot.savedSettings?.[roleId],
        snapshot.sessionSettings?.[id], roleId && snapshot.sessionSettings?.[roleId]]);
    const cached = resolutions.get(key);
    if (cached) {
        catalogResolutionMetrics.hits++;
        const result = structuredClone(cached);
        result.entry = entry;
        if (result.effective)
            result.effective.snapshotDigest = snapshot.digest;
        return result;
    }
    catalogResolutionMetrics.assemblies++;
    const result = compute();
    if (new TextEncoder().encode(key).byteLength <= 64 * 1024)
        resolutions.set(key, structuredClone(result));
    if (resolutions.size > 512)
        resolutions.delete(resolutions.keys().next().value);
    return result;
}
function resolveRole(snapshot, roleId) {
    return resolveCached(snapshot, roleId, () => resolveRoleUncached(snapshot, roleId));
}
export function resolveUserProxyRole(snapshot) {
    return resolveDecisionRole(snapshot, USER_PROXY_ROLE_ID);
}
export function resolveSuggestionReviewerRole(snapshot) {
    return resolveDecisionRole(snapshot, SUGGESTION_REVIEWER_ROLE_ID);
}
function resolveDecisionRole(snapshot, roleId) {
    const result = resolveRoleUncached(snapshot, roleId, true);
    if (result.launchable)
        return result.effective;
}
function resolveAgent(snapshot, agentId) {
    return resolveCached(snapshot, agentId, () => resolveAgentUncached(snapshot, agentId));
}
function resolveRoleUncached(snapshot, roleId, decisionCall = false) {
    const entry = findEntry(snapshot, roleId);
    if (!entry || entry.kind !== "role") {
        return {
            status: "not-found",
            launchable: false,
            diagnostics: [blockedDiagnostic(DiagnosticCodes.unknownRole, `Unknown role ${shortRoleName(roleId)}. ${validRolesSentence(snapshot)} It was not launched.`, roleId)],
        };
    }
    if (entry.duplicate || !entry.definition || entry.definition.kind !== "role") {
        return blockedEntry(snapshot, entry, entry.diagnostics);
    }
    const definition = entry.definition;
    const preferences = sessionPreferences(definition, snapshot.sessionSettings, snapshot.savedSettings);
    const diagnostics = [...entry.diagnostics];
    if (!entry.schemaLaunchable) {
        diagnostics.push(blockedDiagnostic(DiagnosticCodes.notLaunchable, `Role ${roleId} is listed but not launchable. Resolve the diagnostics on ${entry.path} before launching it.`, roleId, entry.path, entry.scope));
    }
    if (!decisionCall && DECISION_ROLE_IDS.has(roleId)) {
        diagnostics.push(decisionRoleLaunchDiagnostic(entry, roleId));
    }
    const launchable = !hasBlockingDiagnostic(diagnostics);
    return {
        status: launchable ? "resolved" : "blocked",
        launchable,
        entry,
        diagnostics,
        effective: {
            kind: "role",
            id: definition.id,
            name: definition.name,
            description: definition.description,
            instructionMode: "role",
            instructions: definition.body,
            model: fieldFromRole(preferences.model),
            effort: fieldFromRole(preferences.effort),
            tier: fieldFromRole(preferences.tier),
            skills: fieldFromRole(preferences.skills),
            toolAllowlist: definition.toolAllowlist,
            launchable,
            diagnostics,
            source: originOf(entry),
            snapshotDigest: snapshot.digest,
            restrictions: definition.executionRestrictions,
            capabilities: CAPABILITIES,
        },
    };
}
function resolveAgentUncached(snapshot, agentId) {
    const entry = findEntry(snapshot, agentId);
    if (!entry || entry.kind !== "agent") {
        return {
            status: "not-found",
            launchable: false,
            diagnostics: [blockedDiagnostic(DiagnosticCodes.unknownAgent, `Unknown agent ${agentId}. It was not launched as an anonymous role.`, agentId)],
        };
    }
    if (entry.duplicate || !entry.definition || entry.definition.kind !== "agent") {
        return blockedEntry(snapshot, entry, entry.diagnostics);
    }
    const agent = entry.definition;
    const roleEntry = findEntry(snapshot, agent.roleId);
    const diagnostics = [...entry.diagnostics];
    if (!roleEntry || roleEntry.kind !== "role" || !roleEntry.definition || roleEntry.definition.kind !== "role" || !roleEntry.structurallyValid) {
        diagnostics.push(blockedDiagnostic(roleEntry ? DiagnosticCodes.unusableRole : DiagnosticCodes.missingRole, roleEntry
            ? `Role ${agent.roleId} is present but not a usable base role. Agent ${agentId} stays listed and will not launch until that role is repaired.`
            : `Role ${agent.roleId} is not in the catalog. Agent ${agentId} stays listed and will not launch until the role is restored or roleId is repaired.`, agentId, entry.path, entry.scope));
        return {
            status: "blocked",
            launchable: false,
            entry,
            diagnostics,
            effective: baseEffective(snapshot, entry, agent, diagnostics, undefined),
        };
    }
    const role = roleEntry.definition;
    if (DECISION_ROLE_IDS.has(role.id))
        diagnostics.push(decisionRoleLaunchDiagnostic(entry, role.id));
    if (!roleEntry.schemaLaunchable) {
        diagnostics.push(...roleEntry.diagnostics.filter((item) => item.blocking).map((item) => ({ ...item, id: agentId })));
        diagnostics.push(blockedDiagnostic(DiagnosticCodes.unusableRole, `Role ${role.id} blocks launch (${roleEntry.path}). Agent ${agentId} inherits nothing into a launch until that role is launchable. Inspection still shows the role's current defaults.`, agentId, entry.path, entry.scope));
    }
    if (!entry.schemaLaunchable && !hasBlockingDiagnostic(diagnostics)) {
        diagnostics.push(blockedDiagnostic(DiagnosticCodes.notLaunchable, `Agent ${agentId} is not launchable.`, agentId, entry.path, entry.scope));
    }
    const launchable = entry.schemaLaunchable && roleEntry.schemaLaunchable && !hasBlockingDiagnostic(diagnostics);
    const effective = baseEffective(snapshot, entry, agent, diagnostics, {
        role,
        roleEntry,
        launchable,
    });
    return {
        status: launchable ? "resolved" : "blocked",
        launchable,
        entry,
        diagnostics,
        effective,
    };
}
function baseEffective(snapshot, entry, agent, diagnostics, inheritance) {
    const mode = agent.instructionMode;
    const overrides = sessionPreferences(agent, snapshot.sessionSettings, snapshot.savedSettings);
    const defaults = inheritance ? sessionPreferences(inheritance.role, snapshot.sessionSettings, snapshot.savedSettings) : {};
    const instructions = inheritance
        ? combineInstructions(inheritance.role.body, agent.body, mode)
        : agent.body;
    return {
        kind: "agent",
        id: agent.id,
        name: agent.name,
        description: agent.description,
        roleId: agent.roleId,
        instructionMode: mode,
        instructions,
        model: inheritance ? inheritField(overrides, defaults, "model") : absentField(),
        effort: inheritance ? inheritField(overrides, defaults, "effort") : absentField(),
        tier: inheritance ? inheritField(overrides, defaults, "tier") : absentField(),
        skills: inheritance ? inheritSkillPaths(overrides.skills, defaults.skills) : absentField(),
        toolAllowlist: inheritance?.role.toolAllowlist,
        launchable: inheritance?.launchable ?? false,
        diagnostics,
        source: originOf(entry),
        roleSource: inheritance ? originOf(inheritance.roleEntry) : undefined,
        snapshotDigest: snapshot.digest,
        restrictions: [
            ...agent.executionRestrictions,
            ...(inheritance?.role.executionRestrictions ?? []),
        ],
        capabilities: CAPABILITIES,
    };
}
function combineInstructions(roleBody, agentBody, mode) {
    if (mode === "replace")
        return agentBody;
    if (roleBody.trim().length === 0)
        return agentBody;
    if (agentBody.trim().length === 0)
        return roleBody;
    return `${roleBody.replace(/\n$/, "")}\n\n${agentBody.replace(/^\n/, "")}`;
}
function inheritField(overrides, defaults, key) {
    if (Object.prototype.hasOwnProperty.call(overrides, key) && overrides[key] !== undefined) {
        return {
            value: (overrides[key] ?? null),
            source: "agent-override",
            explicit: true,
        };
    }
    if (defaults[key] !== undefined && defaults[key] !== null) {
        return {
            value: defaults[key],
            source: "role-default",
            explicit: false,
        };
    }
    return absentField();
}
function inheritSkillPaths(override, roleDefault) {
    if (override !== undefined) {
        return { value: override === null ? null : [...override], source: "agent-override", explicit: true };
    }
    if (roleDefault !== undefined && roleDefault !== null) {
        return { value: [...roleDefault], source: "role-default", explicit: false };
    }
    return absentField();
}
function fieldFromRole(value) {
    if (value === undefined || value === null)
        return absentField();
    return { value, source: "role-default", explicit: false };
}
function absentField() {
    return { value: null, source: "absent", explicit: false };
}
function validRoleNames(snapshot) {
    return [...snapshot.roles.keys()].filter(id => !DECISION_ROLE_IDS.has(id)).map(shortRoleName).sort();
}
function validRolesSentence(snapshot) {
    const names = validRoleNames(snapshot);
    return names.length > 0 ? `Valid roles: ${names.join(", ")}.` : "No roles are defined.";
}
function findEntry(snapshot, id) {
    return snapshot.roles.get(id) ?? snapshot.agents.get(id) ?? snapshot.blocked.find((entry) => entry.id === id);
}
function originOf(entry) {
    if (entry.duplicate)
        return undefined;
    return { scope: entry.scope, path: entry.path, contentDigest: entry.contentDigest, id: entry.id };
}
function blockedEntry(snapshot, entry, diagnostics) {
    const withSummary = diagnostics.some((item) => item.code === DiagnosticCodes.duplicateId || item.code === DiagnosticCodes.invalidShadow)
        ? [...diagnostics]
        : [...diagnostics, blockedDiagnostic(entry.duplicate ? DiagnosticCodes.duplicateId : DiagnosticCodes.notLaunchable, entry.duplicate
                ? `Id ${entry.id} is duplicated in ${entry.scope} and was not selected.`
                : `Id ${entry.id} is not launchable.`, entry.id, entry.path, entry.scope)];
    return {
        status: "blocked",
        launchable: false,
        entry,
        diagnostics: withSummary,
        effective: entry.definition ? {
            kind: entry.kind,
            id: entry.id,
            name: entry.definition.name,
            description: entry.definition.description,
            roleId: entry.definition.kind === "agent" ? entry.definition.roleId : undefined,
            instructionMode: entry.definition.kind === "agent" ? entry.definition.instructionMode : "role",
            instructions: entry.definition.body,
            model: absentField(),
            effort: absentField(),
            tier: absentField(),
            skills: absentField(),
            launchable: false,
            diagnostics: withSummary,
            source: originOf(entry),
            snapshotDigest: snapshot.digest,
            restrictions: entry.definition.executionRestrictions,
            capabilities: CAPABILITIES,
        } : undefined,
    };
}
function decisionRoleLaunchDiagnostic(entry, roleId) {
    return blockedDiagnostic(DiagnosticCodes.notLaunchable, `${roleId} is reserved for Autopilot decisions and cannot be launched as a subagent.`, entry.id, entry.path, entry.scope);
}
function blockedDiagnostic(code, message, id, path, scope) {
    return {
        severity: "error",
        code,
        message,
        id,
        path,
        scope,
        blocking: true,
        structural: false,
    };
}
