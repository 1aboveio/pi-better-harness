// Generated fixed launch domain from packages/pi-better-subagents/managed-node-version.mjs. Do not edit directly.
export function assertManagedSubagentNode() {
    const [major, minor, patch] = process.versions.node.split(".").map(Number);
    const supportedNode22 = major === 22 && (minor > 22 || (minor === 22 && patch >= 2));
    if (!supportedNode22 && major < 24)
        throw new Error("Managed subagents require Node 22.22.2 or later in the Node 22 line, or Node 24 or newer");
}
