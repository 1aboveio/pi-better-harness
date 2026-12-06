import { registerHooks } from "node:module";

const cli = new URL("../../src/cli.ts", import.meta.url).href;
const sourceRuntime = new URL("./source-runtime.ts", import.meta.url).href;
const fixtureModule = "data:text/javascript," + encodeURIComponent(`export { startSourceRuntime as startDaemon } from ${JSON.stringify(sourceRuntime)};`);

// The real guardian launches the source CLI. Supply fixture metadata only at
// its daemon entry, including when it starts a new child after a crash.
registerHooks({
    resolve(specifier, context, next) {
        if (specifier === "./server.ts" && context.parentURL === cli) return { url: fixtureModule, shortCircuit: true };
        return next(specifier, context);
    },
});
