export const SUPERVISOR_STRUCTURED_TOOLS = ["supervisor_read_git", "supervisor_read_ci", "supervisor_read_mcp"] as const;
export const SUPERVISOR_READ_TOOLS = ["supervisor_read_session", "supervisor_read_file", ...SUPERVISOR_STRUCTURED_TOOLS] as const;
export type SupervisorReadTool = typeof SUPERVISOR_READ_TOOLS[number];
export type SupervisorStructuredTool = typeof SUPERVISOR_STRUCTURED_TOOLS[number];

export interface SupervisorToolAllowlist {
    version: 1;
    tools: readonly SupervisorReadTool[];
}

export function parseSupervisorToolAllowlist(value: unknown): SupervisorToolAllowlist | undefined {
    if (!value || typeof value !== "object" || Array.isArray(value)) return;
    const { version, tools } = value as Partial<SupervisorToolAllowlist>;
    if (Object.keys(value).length !== 2 || version !== 1 || !Array.isArray(tools)
        || tools.length > SUPERVISOR_READ_TOOLS.length || new Set(tools).size !== tools.length
        || !tools.every(name => SUPERVISOR_READ_TOOLS.includes(name))) return;
    return { version, tools: [...tools] };
}
