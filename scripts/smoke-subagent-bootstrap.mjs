// Run from the checkout against a clean npm installation of the Harness tarball.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { continuationModels, startContinuationModel } from "../packages/pi-better-server/test/support/subagent-offline-model.ts";

const install = resolve(process.argv[2]);
const harness = join(install, "node_modules/pi-better-harness");
const workers = dirname(createRequire(join(harness, "package.json")).resolve("pi-better-subagents/package.json"));
const { childRuntimeCommand, spawnDetached } = await import(pathToFileURL(join(workers, "spawn.ts")).href);
const sdkRoot = join(install, "node_modules/@earendil-works/pi-coding-agent");
const sdk = JSON.parse(readFileSync(join(sdkRoot, "package.json"), "utf8"));
const { getPackageDir } = await import(pathToFileURL(join(sdkRoot, sdk.exports["."].import)).href);
const cli = join(sdkRoot, sdk.bin.pi);
const binDir = join(install, "node_modules/.bin");
assert.ok(existsSync(join(binDir, process.platform === "win32" ? "pi.cmd" : "pi")));
process.env.PATH = [binDir, process.env.PATH].join(delimiter);

const workspace = mkdtempSync(join(tmpdir(), "subagent workspace "));
const agentDir = join(workspace, "agent");
const model = await startContinuationModel(workspace);
try {
    mkdirSync(agentDir);
    writeFileSync(join(agentDir, "models.json"), JSON.stringify(continuationModels(model.baseUrl)));
    const prompt = 'Echo "$value" & a prompt with spaces';
    const key = createHash("sha256").update(prompt).digest("hex");
    const planPath = join(workspace, "preflight.json");
    const plan = { model: "test/escalated", tools: ["read"], providers: ["test"], modelGroups: [], declarations: [], fingerprints: [] };
    const logPath = join(workspace, "events.jsonl");
    const env = { PI_CODING_AGENT_DIR: agentDir, PI_SUBAGENT_PREFLIGHT: planPath, PI_OFFLINE: "1", PI_SKIP_VERSION_CHECK: "1" };
    const publicTool = process.argv.includes("--public-tool");
    const args = ["--no-extensions", "--no-skills", "--no-session", "--tools", publicTool ? "read,subagent_spawn" : "read",
        "--model", plan.model, "--mode", "json", "--print"];
    const checkWindows = process.argv.includes("--check-windows");
    if (checkWindows) {
        assert.equal(process.platform, "win32");
        env.PI_TEST_CONSOLE_REPORT = join(workspace, "console.json");
        args.push("--extension", fileURLToPath(new URL("./fixtures/subagent-console.mjs", import.meta.url)));
    }
    if (publicTool) {
        args.push("--extension", join(harness, "extensions/subagents/index.ts"));
        writeFileSync(join(workspace, `tool-call-${key}.json`), JSON.stringify({
            name: "subagent_spawn", arguments: { prompt: "Report your run ID", callback: false },
        }));
    }
    args.push(prompt);
    writeFileSync(planPath, JSON.stringify(plan));
    const command = publicTool ? { file: process.execPath, fileArgs: [cli, ...args] }
        : childRuntimeCommand(workers, args, getPackageDir);
    async function launch() {
        const child = spawnDetached({ ...command, cwd: workspace, env, logPath });
        const exit = await child.exit;
        return { exit, output: readFileSync(logPath, "utf8") };
    }
    const { exit, output } = await launch();
    assert.equal(exit, 0, output);
    if (checkWindows) {
        const evidence = JSON.parse(readFileSync(env.PI_TEST_CONSOLE_REPORT, "utf8"));
        assert.ok(evidence.inputDesktop && evidence.control.visible && !evidence.bootstrap.visible && !evidence.cli.visible);
        console.log("Win32 desktop observation", evidence);
    }
    const events = output.split(/\r?\n/).filter(line => line.startsWith("{")).map(line => JSON.parse(line));
    if (publicTool) {
        const result = events.find(event => event.type === "tool_execution_end" && event.toolName === "subagent_spawn");
        assert.ok(result && !result.isError && result.result?.details?.runId, JSON.stringify(result) ?? output);
    } else {
        const request = JSON.parse(readFileSync(join(workspace, `request-${key}.json`), "utf8"));
        assert.deepEqual(request, { model: "escalated", prompt });
        const assistant = events.find(event => event.type === "message_end" && event.message.role === "assistant");
        assert.equal(assistant?.message.content.find(part => part.type === "text")?.text, "INITIAL ANSWER", output);
        writeFileSync(planPath, JSON.stringify({ ...plan, tools: ["missing-test-tool"] }));
        const refused = await launch();
        assert.equal(refused.exit, 1, refused.output);
        assert.match(refused.output, /child preflight failed:.*missing-test-tool/i);
        if (process.platform === "win32") {
            writeFileSync(join(workspace, "package.json"), JSON.stringify({ bin: { pi: "absent-cli.js" } }));
            assert.throws(() => childRuntimeCommand(workers, args, () => workspace), /ENOENT.*absent-cli\.js/);
        }
    }
    console.log(`${publicTool ? "Registered subagent tool" : "Detached bootstrap and mandatory preflight"} passed on ${process.platform}-${process.arch}, Node ${process.version}, Pi ${sdk.version} (${sdk.bin.pi}).`);
} finally {
    await model.close();
    rmSync(workspace, { recursive: true, force: true, maxRetries: 5 });
}
