// Generated fixed launch domain from packages/pi-better-subagents/shared-task-application.ts. Do not edit directly.
import * as PiCodingAgent from "@earendil-works/pi-coding-agent";
const { createBashToolDefinition, DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES } = PiCodingAgent;
import { validateTimeout } from "./shared-task-exec.domain.mjs";
export const RUN_APPLICATION_TOOL = "run_application";
const MAX_EXECUTABLE_CHARS = 4096;
const MAX_ARGS = 1024;
const MAX_ARG_CHARS = 131_072;
const parameters = {
    type: "object",
    additionalProperties: false,
    properties: {
        executable: {
            type: "string", minLength: 1, maxLength: MAX_EXECUTABLE_CHARS,
            description: "Executable name or absolute path. Started directly, never through a shell.",
        },
        args: {
            type: "array", items: { type: "string", maxLength: MAX_ARG_CHARS }, maxItems: MAX_ARGS,
            description: "Literal arguments, passed verbatim. No quoting, expansion, globbing, pipes or redirects.",
        },
        timeout: {
            type: "number",
            description: "Timeout in seconds (optional). The sandbox command time limit still applies.",
        },
    },
    required: ["executable"],
};
export function validateRunApplicationParams(params) {
    if (!params || typeof params !== "object" || Array.isArray(params) ||
        Reflect.ownKeys(params).some((key) => key !== "executable" && key !== "args" && key !== "timeout")) {
        throw new Error("run_application accepts only executable, args, and timeout.");
    }
    const { executable, args: declaredArgs, timeout: declaredTimeout } = params;
    const args = declaredArgs ?? undefined;
    const timeout = declaredTimeout ?? undefined;
    if (typeof executable !== "string" || !executable.trim() || executable.length > MAX_EXECUTABLE_CHARS ||
        executable.includes("\u0000")) {
        throw new Error(`run_application executable must be a non-empty string of at most ${MAX_EXECUTABLE_CHARS} characters.`);
    }
    if (args !== undefined && (!Array.isArray(args) || args.length > MAX_ARGS ||
        args.some((arg) => typeof arg !== "string" || arg.includes("\u0000") || arg.length > MAX_ARG_CHARS))) {
        throw new Error(`run_application args must be an array of at most ${MAX_ARGS} strings, each at most ${MAX_ARG_CHARS} characters.`);
    }
    if (timeout !== undefined && typeof timeout !== "number") {
        throw new Error("Invalid timeout: must be a positive, supported number of seconds");
    }
    validateTimeout(timeout);
    return { executable, args: args ?? [], timeout: timeout };
}
export function createRunApplicationToolDefinition(cwd, run) {
    return {
        name: RUN_APPLICATION_TOOL,
        label: "Run application",
        description: `Run one executable directly with a literal argument list. No shell parses the arguments, so pipes, redirects, globs, variables and quoting are not interpreted. Output is truncated to last ${DEFAULT_MAX_LINES} lines or ${DEFAULT_MAX_BYTES / 1024}KB (whichever is hit first); if truncated, full output is saved to a temp file. Optionally provide a timeout in seconds.`,
        promptSnippet: "Run an executable directly with literal arguments (no shell parsing).",
        parameters,
        async execute(id, params, signal, onUpdate, ctx) {
            const { executable, args, timeout } = validateRunApplicationParams(params);
            let exitCode = null;
            const output = createBashToolDefinition(cwd, {
                exposeSessionEnvironment: false,
                operations: { async exec(_command, directory, options) {
                        const result = await run({ kind: "argv", execPath: executable, execArgs: args }, directory, { onData: options.onData, signal: options.signal, timeout: options.timeout });
                        exitCode = result.exitCode;
                        return result;
                    } },
            });
            const command = timeout === undefined ? { command: executable } : { command: executable, timeout };
            const result = await output.execute(id, command, signal, onUpdate, ctx);
            const text = result.content.find(block => block.type === "text")?.text ?? "(no output)";
            if (exitCode !== null && exitCode !== 0)
                throw new Error(text);
            return { content: [{ type: "text", text }], details: { ...result.details, exitCode } };
        },
    };
}
