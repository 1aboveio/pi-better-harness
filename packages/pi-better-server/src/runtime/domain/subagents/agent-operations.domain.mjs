// Generated fixed launch domain from packages/pi-better-subagents/agent-operations.ts. Do not edit directly.
import { agentsCatalogTool } from "./agents-catalog-tool.domain.mjs";
import { executeAgentsCommand, executeAgentsCommandContext, registerAgentCommands, } from "./agent-commands.domain.mjs";
import { resolveRoleAssignment } from "./role-assignment.domain.mjs";
export function createAgentOperations(deps = {}) {
    return {
        async openCatalog(ctx) {
            await executeAgentsCommandContext("", ctx, deps);
        },
        registerCommands(pi) {
            registerAgentCommands(pi, deps);
        },
        createDiscoveryTool(Type) {
            return agentsCatalogTool(Type, deps);
        },
        executeCommand(args, host) {
            return executeAgentsCommand(args, host, deps);
        },
        resolveRoleAssignment(assignments, ui) {
            return resolveRoleAssignment(assignments, ui);
        },
    };
}
