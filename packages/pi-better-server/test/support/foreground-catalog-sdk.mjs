import { createAgentSession, DefaultResourceLoader, initTheme, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { basename, dirname } from "node:path";
import subagents from "../../../pi-better-subagents/index.ts";
import { foregroundProfile } from "../../../pi-better-subagents/shared-runtime-profile.ts";

const { PI_CODING_AGENT_DIR: agentDir, CATALOG_WORKSPACE: cwd, CATALOG_BACKEND: backend } = process.env;
const profile = foregroundProfile(agentDir);
if (backend === "embedded") {
    const { startSharedEmbeddedBackground } = await import("../../src/runtime/embedded.ts");
    foregroundProfile(agentDir, "backgroundTasks", { client: new URL(import.meta.url), async verifyState() {} });
    profile.offerEmbedded({ start: () => startSharedEmbeddedBackground(agentDir, { sharedSubagents: true, ordinarySubagents: true }) });
}

const settingsManager = SettingsManager.inMemory({});
initTheme(settingsManager.getTheme(), false);
const resourceLoader = new DefaultResourceLoader({ cwd, agentDir, settingsManager, noExtensions: true, noSkills: true,
    noContextFiles: true, noThemes: true, noPromptTemplates: true, extensionFactories: [subagents],
    additionalExtensionPaths: JSON.parse(process.env.CATALOG_EXTENSIONS) });
await resourceLoader.reload();
const { session } = await createAgentSession({ cwd, agentDir, settingsManager, resourceLoader, sessionManager: SessionManager.inMemory(cwd) });
const runner = session.extensionRunner;
const notes = [];
await session.bindExtensions({ mode: "tui", uiContext: { ...runner.getUIContext(), notify: message => notes.push(message) } });
const context = () => runner.createContext();
async function select(provider, id) {
    const model = context().modelRegistry.find(provider, id);
    if (!model) throw new Error(`Fixture could not find ${provider}/${id}: ${JSON.stringify(resourceLoader.getExtensions().errors)}`);
    await session.setModel(model);
}
await select(...JSON.parse(process.env.CATALOG_CURRENT));
const decision = await profile.start();
process.send({ ready: true, decision, sessionId: session.sessionManager.getSessionId(), pid: process.pid });

const registry = context().modelRegistry;
const getAvailable = registry.getAvailable.bind(registry);
let reads = 0;
registry.getAvailable = () => { reads++; return getAvailable(); };
for (const provider of JSON.parse(process.env.CATALOG_REMOVE ?? "[]")) registry.unregisterProvider(provider);
let release;
const observers = [];
let deliveries = 0;
process.on("message", async ({ id, tool, params, action, grant }) => {
    const rename = fs.renameSync;
    const available = registry.getAvailable;
    let modelView;
    try {
        if (action === "stop") {
            release?.();
            observers.forEach(detach => detach());
            await runner.emit({ type: "session_shutdown", reason: "quit" });
            session.dispose();
            if (backend === "embedded") await profile.stopEmbedded();
            process.disconnect();
            return;
        }
        if (action === "pause") {
            const start = profile.start.bind(profile);
            profile.start = () => {
                profile.start = start;
                return new Promise(resolve => {
                    release = () => start().then(resolve);
                    process.send({ paused: true, reads });
                });
            };
        }
        if (action === "switch") {
            await select(...params.current);
            registry.unregisterProvider(params.remove);
        }
        if (action === "resume") release();
        if (action === "malformed-availability") {
            const current = session.model;
            registry.getAvailable = () => available().map(model => {
                if (model.provider !== current.provider || model.id !== current.id) return model;
                const malformed = { ...model };
                delete malformed.reasoning;
                return malformed;
            });
        }
        if (action === "observers") {
            while (observers.length < params.count) {
                const unrelated = SessionManager.inMemory(cwd);
                unrelated.appendCustomEntry("unrelated-session", {});
                const scope = { workspace: cwd, sessionId: unrelated.getSessionId(), branchIds: unrelated.getBranch().map(entry => entry.id) };
                observers.push(profile.embedded().attachSubagentRecipient({
                    scope: () => scope,
                    activity(runs) { deliveries += runs.length; return true; },
                    reconcile() {},
                    enqueue(event) { if (event.claim()) deliveries++; },
                }));
            }
        }
        if (grant) {
            fs.renameSync = (from, to) => {
                if (basename(dirname(String(from))) === "subagent-launch-admission" && String(from).endsWith(".json.tmp")) {
                    const payload = JSON.parse(fs.readFileSync(from, "utf8"));
                    modelView = payload.foregroundModelView;
                    if (grant === "missing") delete payload.foregroundModelView;
                    if (grant === "version") payload.version = 99;
                    if (grant === "malformed") payload.foregroundModelView = { current: 1, available: [] };
                    fs.writeFileSync(from, JSON.stringify(payload));
                }
                return rename(from, to);
            };
            syncBuiltinESMExports();
        }
        const result = tool && await runner.getToolDefinition(tool).execute(`fixture-${id}`, params, undefined, undefined, context());
        process.send({ id, result, reads, notifications: notes.length, deliveries, modelView,
            ...(action === "switch" && { sessionId: session.sessionManager.getSessionId() }) });
    } catch (error) { process.send({ id, error: error.stack ?? String(error), reads }); }
    finally {
        if (action === "malformed-availability") registry.getAvailable = available;
        if (grant) { fs.renameSync = rename; syncBuiltinESMExports(); }
    }
});
