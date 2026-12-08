// Generated fixed launch domain from packages/pi-better-subagents/shared-sdk-main.ts. Do not edit directly.
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import * as util from "node:util";
const sdk = "@earendil-works/pi-coding-agent";
function sdkMainIn(dist) {
    const manifest = join(dirname(dist), "package.json");
    if (basename(dist) === "dist" && existsSync(manifest)
        && JSON.parse(readFileSync(manifest, "utf8")).name === sdk) {
        return realpathSync(join(dist, "main.js"));
    }
}
export function resolveSharedSdkMain() {
    // An SDK host may load an extension through DefaultResourceLoader while
    // Node resolves its retained .mjs dependencies in a separate package tree.
    for (const { scriptName } of util.getCallSites?.(32) ?? []) {
        if (!scriptName.startsWith("file:"))
            continue;
        const path = fileURLToPath(scriptName);
        if (basename(path) !== "loader.js" && basename(path) !== "runner.js")
            continue;
        const extensions = dirname(path);
        const core = dirname(extensions);
        if (basename(extensions) !== "extensions" || basename(core) !== "core")
            continue;
        const main = sdkMainIn(dirname(core));
        if (main)
            return main;
    }
    // Bundled Pi supplies its own SDK modules to the extension loader.
    const entry = process.argv[1];
    if (entry && existsSync(entry)) {
        const cli = realpathSync(entry);
        if (basename(cli) === "cli.js") {
            const parent = dirname(cli);
            const main = sdkMainIn(basename(parent) === "bundle" ? dirname(parent) : parent);
            if (main)
                return main;
        }
    }
    return realpathSync(fileURLToPath(new URL("./main.js", import.meta.resolve(sdk))));
}
