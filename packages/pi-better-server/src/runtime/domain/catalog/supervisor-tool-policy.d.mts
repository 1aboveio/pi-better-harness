export declare const SUPERVISOR_STRUCTURED_TOOLS: readonly ["supervisor_read_git", "supervisor_read_ci", "supervisor_read_mcp"];
export declare const SUPERVISOR_READ_TOOLS: readonly ["supervisor_read_session", "supervisor_read_file", "supervisor_read_git", "supervisor_read_ci", "supervisor_read_mcp"];
export type SupervisorReadTool = typeof SUPERVISOR_READ_TOOLS[number];
export type SupervisorStructuredTool = typeof SUPERVISOR_STRUCTURED_TOOLS[number];
export interface SupervisorToolAllowlist {
    version: 1;
    tools: readonly SupervisorReadTool[];
}
export declare function parseSupervisorToolAllowlist(value: unknown): SupervisorToolAllowlist | undefined;
