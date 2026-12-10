// Generated fixed launch domain from packages/pi-better-subagents/shared-task-tools.ts. Do not edit directly.
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
export const WEB_TOOLS_PACKAGE = "npm:@juicesharp/rpiv-web-tools";
export function defaultSubagentTools() {
    return {
        applyPatch: true,
        trusted: [{ name: "web_fetch", package: WEB_TOOLS_PACKAGE }, { name: "web_search", package: WEB_TOOLS_PACKAGE }],
    };
}
export function isNetworkTool(name) {
    return ["web_fetch", "web_search", "firecrawl_scrape", "firecrawl_extract", "mcp", "mcpScript", ...SSH_TOOL_NAMES].includes(name) ||
        name.startsWith("mcp__");
}
export const RESERVED_TOOL_NAMES = Object.freeze(["read", "write", "edit", "bash", "run_application", "grep", "find", "ls", "powershell", "apply_patch", "process_list"]);
const HARNESS_PACKAGES = /(^|[/:])pi-better-[a-z-]+$/;
const SSH_PACKAGE = /(^|[/:])pi-better-ssh$/;
const SSH_TOOL_NAMES = ["remote_bash", "ssh_profile", "ssh_mux"];
export function parseSubagentTools(value) {
    if (value === undefined)
        return defaultSubagentTools();
    if (!value || typeof value !== "object")
        throw new Error("Invalid subagent tool settings.");
    const v = value;
    if (typeof v.applyPatch !== "boolean" || !Array.isArray(v.trusted))
        throw new Error("Invalid subagent tool settings.");
    const trusted = [];
    for (const entry of v.trusted) {
        const e = entry;
        if (!e || typeof e.name !== "string" || !e.name || typeof e.package !== "string" || !e.package) {
            throw new Error("Invalid trusted subagent tool entry.");
        }
        if (RESERVED_TOOL_NAMES.includes(e.name))
            throw new Error(`${e.name} cannot be a trusted tool.`);
        if (!trusted.some((t) => t.name === e.name && t.package === e.package))
            trusted.push({ name: e.name, package: e.package });
    }
    return { applyPatch: v.applyPatch, trusted };
}
export function toolPackage(tool) {
    const info = tool.sourceInfo;
    if (!info?.path || info.path.startsWith("<"))
        return undefined;
    const base = info.baseDir ?? dirname(info.path);
    if (!existsSync(join(base, "package.json"))) {
        return { name: tool.name, package: info.path, root: info.path };
    }
    const pkg = info.source && info.source !== "builtin" ? info.source : base;
    return { name: tool.name, package: pkg, root: base };
}
export function supportsChildProvider(name, pkg, root) {
    if (RESERVED_TOOL_NAMES.includes(name))
        return false;
    const harnessOwners = [pkg, root].map(id => id.replace(/\/+$/, "")).filter(id => HARNESS_PACKAGES.test(id));
    return !harnessOwners.length || (SSH_TOOL_NAMES.includes(name) && harnessOwners.every(id => SSH_PACKAGE.test(id)));
}
export function discoverTrustedTools(tools) {
    const found = [];
    for (const tool of tools) {
        if (RESERVED_TOOL_NAMES.includes(tool.name))
            continue;
        const owner = toolPackage(tool);
        if (!owner)
            continue;
        if (!supportsChildProvider(tool.name, owner.package, owner.root))
            continue;
        if (!found.some((t) => t.name === owner.name && t.package === owner.package)) {
            found.push(tool.sourceInfo?.source === "builtin" ? { ...owner, source: "builtin" } : owner);
        }
    }
    return found.sort((a, b) => a.name.localeCompare(b.name) || a.package.localeCompare(b.package));
}
export function packageLabel(pkg) {
    return pkg.startsWith("npm:") ? pkg.slice(4) : pkg;
}
