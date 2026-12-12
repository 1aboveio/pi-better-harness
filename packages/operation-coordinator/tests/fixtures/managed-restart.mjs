import { createHash } from "node:crypto";
import { readFileSync, readSync, realpathSync, writeSync } from "node:fs";
import { createRequire, registerHooks, syncBuiltinESMExports } from "node:module";
import { basename, dirname, join, relative, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createInterface } from "node:readline";

const [source, dependencies, agent, transport] = process.argv.slice(2);
const metadataWrites = [];
if (process.argv[6] === "pause-after-epoch") {
    const fs = createRequire(import.meta.url)("node:fs");
    const rename = fs.renameSync;
    fs.renameSync = function (from, to) {
        rename(from, to);
        if (basename(to) === "meta.json" && dirname(to).endsWith("/runs/sa_fixture_1")) {
            metadataWrites.push({ pid: process.pid, path: to, stack: new Error().stack.split("\n").slice(1, 8) });
        }
    };
    syncBuiltinESMExports();
    const { DatabaseSync } = await import("node:sqlite");
    const exec = DatabaseSync.prototype.exec;
    DatabaseSync.prototype.exec = function (sql) {
        const result = exec.call(this, sql);
        if (sql === "COMMIT" && this.prepare("SELECT 1 FROM sqlite_master WHERE name='subagent_management'").get()) {
            const owner = this.prepare("SELECT instance, epoch FROM subagent_management WHERE singleton=1").get();
            if (owner?.epoch === 2) {
                DatabaseSync.prototype.exec = exec;
                const stack = new Error().stack.split("\n").slice(1, 7);
                writeSync(1, `${JSON.stringify({ paused: true, owner, pid: process.pid, stack })}\n`);
                // Use an inherited blocking FIFO descriptor. Node may put its
                // ordinary stdio streams into nonblocking mode.
                const release = Buffer.alloc(1);
                try {
                    if (readSync(3, release, 0, 1, null) === 1 && release[0] === 1) return result;
                    writeSync(2, "Recovery fixture lost its release signal\n");
                } catch (error) {
                    writeSync(2, `Recovery fixture barrier failed: ${error}\n`);
                }
                process.exit(1);
            }
        }
        return result;
    };
}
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
const sdk = join(dependencies, "@earendil-works/pi-coding-agent");
const sdkEntry = join(sdk, "dist/index.js");
if (!loaded.has(sdkEntry)) throw new Error("Expected the locked Pi SDK to be loaded by the daemon");
const { getAgentDir, VERSION: sdkVersion } = await import(pathToFileURL(sdkEntry).href);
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
        "runtime/domain/coordinator/src/subagent-launch.mjs", "runtime/domain/subagents/managed-launch-host.domain.mjs",
        "runtime/domain/subagents/registry.domain.mjs"]
        .map(name => runtime + name).map(name => {
            const path = join(source, name);
            if (!loaded.has(path)) throw new Error(`Expected startup module was not loaded: ${name}`);
            return { name, sha256: createHash("sha256").update(readFileSync(path)).digest("hex") };
        });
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
    console.log(JSON.stringify({ instanceId, pid: process.pid, refusal, subagentManagement, logs, modules, sdkPath: sdk, packages,
        sdkVersion, sdkAgentDir: getAgentDir(), node: process.version, metadataWrites }));
    if (process.argv[6] === "observe") {
        for await (const line of createInterface({ input: process.stdin })) {
            const scope = JSON.parse(line);
            const snapshot = await client.get(scope);
            console.log(JSON.stringify({ instanceId, rows: snapshot.rows, status: snapshot.status }));
        }
    }
} finally {
    client.close();
    await daemon.stop();
}
