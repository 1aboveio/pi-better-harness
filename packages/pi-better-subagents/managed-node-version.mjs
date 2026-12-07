export function assertManagedSubagentNode() {
    const [major, minor] = process.versions.node.split(".").map(Number);
    if (major < 24 && !(major === 22 && minor >= 19)) throw new Error("Managed subagents require Node 22.19.0 or later on Node 22, or Node 24 or newer");
}
