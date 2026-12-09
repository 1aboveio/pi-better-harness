// Generated fixed launch domain from packages/pi-better-subagents/supervisor-tool-policy.ts. Do not edit directly.
export const SUPERVISOR_STRUCTURED_TOOLS = ["supervisor_read_git", "supervisor_read_ci", "supervisor_read_mcp"];
export const SUPERVISOR_READ_TOOLS = ["supervisor_read_session", "supervisor_read_file", ...SUPERVISOR_STRUCTURED_TOOLS];
export function parseSupervisorToolAllowlist(value) {
    if (!value || typeof value !== "object" || Array.isArray(value))
        return;
    const { version, tools } = value;
    if (Object.keys(value).length !== 2 || version !== 1 || !Array.isArray(tools)
        || tools.length > SUPERVISOR_READ_TOOLS.length || new Set(tools).size !== tools.length
        || !tools.every(name => SUPERVISOR_READ_TOOLS.includes(name)))
        return;
    return { version, tools: [...tools] };
}
