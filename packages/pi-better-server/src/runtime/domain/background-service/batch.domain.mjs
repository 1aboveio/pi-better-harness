// Generated fixed launch domain from packages/pi-better-background-tasks/src/batch.ts. Do not edit directly.
import { randomUUID } from "node:crypto";
import { readTaskIntent } from "./failures.domain.mjs";
import { validateCommandSpec } from "./process.domain.mjs";
import { resolveSshCommand } from "./shared-ssh-core/index.domain.mjs";
import { resolveManagedChannel } from "./managed-ssh.domain.mjs";
import { spawnTask } from "./runtime.domain.mjs";
function mergeJob(shared, job) {
    return { ...shared, ...Object.fromEntries(Object.entries(job).filter(([, value]) => value !== undefined)) };
}
export function spawnTaskBatch(pi, params, defaultCwd, callbackOrigin, getActiveSession, dependencies = {}, runtime = { spawnTask }) {
    const spawnOne = runtime.spawnTask;
    if (!Array.isArray(params.jobs) || params.jobs.length < 1 || params.jobs.length > 100) {
        throw new Error("jobs must contain between 1 and 100 background tasks.");
    }
    for (const field of ["name", "command", "argv", "batchId", "batchName"]) {
        if (params.shared && Object.hasOwn(params.shared, field)) {
            throw new Error(`Invalid batch shared field ${field}: each job must supply its own command, argv, and name; batch identity is assigned by the launcher.`);
        }
    }
    const jobs = params.jobs.map((job, index) => {
        try {
            if (!job || typeof job !== "object" || Array.isArray(job))
                throw new Error("job must be an object");
            const merged = mergeJob(params.shared, job);
            readTaskIntent(merged);
            validateLaunchStrings({
                command: merged.command,
                argv: merged.argv,
                cwd: merged.cwd ?? defaultCwd,
                env: merged.env,
                ssh: merged.ssh,
                remote: merged.remote,
            });
            if (merged.ssh && "session_id" in merged.ssh) {
                if (!merged.command?.trim() || merged.remote?.session === "direct")
                    throw new Error("Managed SSH jobs require a command and remote tmux.");
                resolveManagedChannel(pi, callbackOrigin, merged.ssh);
            }
            else if (merged.ssh) {
                resolveSshCommand({ command: merged.command, cwd: merged.cwd ?? defaultCwd, env: merged.env, ssh: merged.ssh });
            }
            else {
                validateCommandSpec(merged);
            }
            return merged;
        }
        catch (error) {
            throw new Error(`Invalid batch job ${index + 1}: ${errorMessage(error)}`);
        }
    });
    const result = {
        batchId: `bg_batch_${randomUUID()}`,
        ...(params.batchName !== undefined ? { batchName: params.batchName } : {}),
        launched: [],
        failed: [],
    };
    for (const [index, job] of jobs.entries()) {
        try {
            const meta = spawnOne(pi, { ...job, batchId: result.batchId, batchName: result.batchName }, defaultCwd, callbackOrigin, getActiveSession, dependencies);
            result.launched.push({ job: index + 1, id: meta.id, ...(meta.name !== undefined ? { name: meta.name } : {}) });
        }
        catch (error) {
            result.failed.push({ job: index + 1, ...(job.name !== undefined ? { name: job.name } : {}), error: errorMessage(error) });
        }
    }
    return result;
}
export function formatBatchLaunch(result) {
    const label = result.batchName ? `${result.batchName} (${result.batchId})` : result.batchId;
    return [
        `Batch ${label}: ${result.launched.length} launched, ${result.failed.length} failed to launch.`,
        ...result.launched.map((job) => `Job ${job.job}${job.name ? ` (${job.name})` : ""}: ${job.id}`),
        ...result.failed.map((job) => `Job ${job.job}${job.name ? ` (${job.name})` : ""}: failed to launch: ${job.error}`),
        "Inspect, log, or stop each task by its id. Do not wait or poll in the foreground.",
    ].join("\n");
}
function validateLaunchStrings(value, path = "launch") {
    if (typeof value === "string") {
        if (value.includes("\0"))
            throw new Error(`${path} must not contain NUL bytes`);
    }
    else if (value && typeof value === "object") {
        for (const [key, child] of Object.entries(value)) {
            if (key.includes("\0"))
                throw new Error(`${path} keys must not contain NUL bytes`);
            validateLaunchStrings(child, `${path}.${key}`);
        }
    }
}
function errorMessage(error) {
    return error instanceof Error ? error.message : String(error);
}
