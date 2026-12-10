// Generated fixed launch domain from packages/pi-better-sandbox/files.ts. Do not edit directly.
import { constants } from "node:fs";
import { access as fsAccess, mkdir as fsMkdir, readFile as fsReadFile, writeFile as fsWriteFile, } from "node:fs/promises";
import { compileWritePolicy, evaluateWriteAccess, evaluateReadAccess, } from "./shared-sandbox-core.domain.mjs";
export class ForegroundSandboxWriteDeniedError extends Error {
    decision;
    policy;
    constructor(decision, policy, kind = "write") {
        super(explainDenial(decision, policy, kind));
        this.name = "ForegroundSandboxWriteDeniedError";
        this.decision = decision;
        this.policy = policy;
    }
}
function explainDenial(decision, policy, kind) {
    const attempt = kind === "directory" ? "create directory" : "write";
    const refused = `Foreground sandbox refused to ${attempt} ${decision.path}; nothing was changed on disk.`;
    if (decision.reason === "outside-writable-root")
        return `${refused} Writes are confined to ${policy.writableRoot}.`;
    if (decision.reason === "write-denied")
        return `${refused} ${decision.deniedBy} is a write-denied path.`;
    return `${refused} The selected file permissions do not allow this write.`;
}
function policyKey(policy) {
    return JSON.stringify(policy);
}
export function createForegroundWriteGuard(controller, seams = {}) {
    let compiledKey;
    let compiled;
    return function assertWritable(absolutePath, kind = "write") {
        const plan = controller.requireLaunchPlan();
        if (!plan.confined)
            return absolutePath;
        const key = policyKey(plan.policy);
        if (compiled === undefined || key !== compiledKey) {
            compiled = compileWritePolicy(plan.policy, seams);
            compiledKey = key;
        }
        const decision = evaluateWriteAccess(absolutePath, compiled, seams);
        if (!decision.allowed) {
            throw new ForegroundSandboxWriteDeniedError(decision, compiled, kind);
        }
        return decision.path;
    };
}
export function createForegroundReadGuard(controller, seams = {}) {
    return (absolutePath) => {
        const plan = controller.requireLaunchPlan();
        if (!plan.confined)
            return absolutePath;
        const decision = evaluateReadAccess(absolutePath, compileWritePolicy(plan.policy, seams), seams);
        if (!decision.allowed)
            throw new Error(`Foreground sandbox refused to read ${decision.path}: ${decision.reason}.`);
        return decision.path;
    };
}
const localWriteOperations = {
    writeFile: (path, content) => fsWriteFile(path, content, "utf-8"),
    mkdir: (dir) => fsMkdir(dir, { recursive: true }).then(() => { }),
};
const localEditOperations = {
    readFile: (path) => fsReadFile(path),
    writeFile: (path, content) => fsWriteFile(path, content, "utf-8"),
    access: (path) => fsAccess(path, constants.R_OK | constants.W_OK),
};
export function createSandboxedWriteOperations(controller, options = {}) {
    const assertWritable = createForegroundWriteGuard(controller, options);
    const local = options.localOperations ?? localWriteOperations;
    return {
        async mkdir(dir) {
            return local.mkdir(assertWritable(dir, "directory"));
        },
        async writeFile(absolutePath, content) {
            return local.writeFile(assertWritable(absolutePath), content);
        },
    };
}
export function createSandboxedEditOperations(controller, options = {}) {
    const assertWritable = createForegroundWriteGuard(controller, options);
    const assertReadable = createForegroundReadGuard(controller, options);
    const local = options.localOperations ?? localEditOperations;
    return {
        readFile: (absolutePath) => local.readFile(assertReadable(absolutePath)),
        async access(absolutePath) {
            return local.access(assertWritable(absolutePath));
        },
        async writeFile(absolutePath, content) {
            return local.writeFile(assertWritable(absolutePath), content);
        },
    };
}
