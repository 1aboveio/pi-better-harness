import { createHash } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { registerHooks } from "node:module";
import { basename, dirname, join, relative, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const [source, dependencies, agent, transport] = process.argv.slice(2);
const loaded = new Set();
const inside = (root, path) => {
    const name = relative(root, path);
    return name !== ".." && !name.startsWith(`..${sep}`);
};
registerHooks({ resolve(specifier, context, next) {
    const resolved = next(specifier, context);
    if (resolved.url.startsWith("file:")) {
        const file = realpathSync(fileURLToPath(resolved.url));
        if (!inside(source, file) && !inside(dependencies, file)) throw new Error(`Unexpected module resolution: ${file}`);
        loaded.add(file);
    }
    return resolved;
} });

const runtime = "packages/pi-better-server/src/";
const { startDaemon } = await import(pathToFileURL(join(source, runtime, "server.ts")).href);
const { WorkClient } = await import(pathToFileURL(join(source, runtime, "runtime/work-client.mjs")).href);
const logs = [];
const daemon = await startDaemon({ serverDir: transport, daemonIdleMs: 0, sessionIdleMs: 0, log: line => logs.push(line) });
const client = new WorkClient(daemon.socketPath, agent);
try {
    const { instanceId } = await client.ready;
    // A request joins the startup recovery promise and returns its diagnostic.
    // With healthy recovery, the deliberately absent grant is refused by the host.
    const refusal = await client.request("runtime_launch_subagent", {}).then(() => null, error => error.message);
    const { subagentManagement } = await client.request("runtime_get_status");
    const modules = ["server.ts", "runtime/subagent-launch.ts", "runtime/mutation-store.ts",
        "runtime/domain/coordinator/src/subagent-launch.mjs", "runtime/domain/subagents/managed-launch-host.domain.mjs"]
        .map(name => runtime + name).map(name => {
            const path = join(source, name);
            if (!loaded.has(path)) throw new Error(`Expected startup module was not loaded: ${name}`);
            return { name, sha256: createHash("sha256").update(readFileSync(path)).digest("hex") };
        });
    const sdk = join(dependencies, "@earendil-works/pi-coding-agent");
    if (!loaded.has(join(sdk, "dist/index.js"))) throw new Error("Expected the locked Pi SDK to be loaded");
    const packageRoots = new Set();
    for (const file of loaded) {
        if (!inside(dependencies, file)) continue;
        let root = dirname(file);
        while (inside(dependencies, root) && root !== dependencies) {
            const parent = dirname(root);
            if (basename(parent) === "node_modules" || basename(parent).startsWith("@") && basename(dirname(parent)) === "node_modules") {
                packageRoots.add(root);
                break;
            }
            root = parent;
        }
    }
    const packages = Object.fromEntries([...packageRoots].sort().map(root => [
        `node_modules/${relative(dependencies, root).split(sep).join("/")}`,
        JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version,
    ]));
    console.log(JSON.stringify({ instanceId, refusal, subagentManagement, logs, modules, sdkPath: sdk, packages, node: process.version }));
} finally {
    client.close();
    await daemon.stop();
}
