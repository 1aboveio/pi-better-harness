// Generated fixed launch domain from packages/pi-better-background-tasks/src/prompt.ts. Do not edit directly.
export const BACKGROUND_TASKS_SECTION = "background_tasks";
import { EXECUTION_POLICY_TEXT, FOREGROUND_EXECUTION_POLICY_TEXT, publishExecutionPolicy, supportsPromptSections } from "./shared-execution-policy.domain.mjs";
export const BACKGROUND_TASKS_PROMPT = [
    "Background tasks: never wait in the foreground.",
    "",
    "- Never use foreground `sleep` to wait or poll, whether alone, before another command, or inside a loop. The sole permitted foreground sleep is at most 3 s immediately after `pkill`, `kill`, or `systemctl stop`, while the process exits.",
    "- Use `bg_task_spawn` and `bg_task_watch` instead of `nohup`, `&`, or `disown`.",
    "- Treat the wait, not the check, as the long part. Waiting for `gh pr checks` to pass is a `bg_task_watch`, not `sleep 300; gh pr checks`.",
    "- Waiting on an external system (`gh run view`, `gh pr checks`, `mergify queue show`, a redeploy, a dev server, `cloud-init`): `bg_task_watch` with the check command and `success_when`. For a PR you just enqueued, `watch_delivery`.",
    "- Waiting on your own long command (tests, build, migration): `bg_task_spawn`, then `wait_for_operations`. Do not sleep and re-read the log.",
    "- Waiting for a server you just started: `bg_task_spawn` the server, then `bg_task_watch` on a readiness check (`curl -fsS ...`).",
    "- Retry until a condition with one `bg_task_watch`, never `for i in ...; do ...; sleep N; done`.",
    "- If a dependency is pending and no watcher is running, start `bg_task_watch`; do not loop short sleeps.",
    "- Nothing here automatically diverts a foreground command. A sleep or monitor loop submitted through foreground `bash` blocks the turn.",
    "- Omit `timeout_seconds` on `bg_task_spawn` unless you need a bound. Raise it on `bg_task_watch` for a wait longer than 15 minutes, and leave `callback` alone: do not poll.",
    "- Write the check so a broken check is visible; do not end it with `exit 0` or `|| true`.",
    "- When the Background tasks sandbox restricts writes, only the project root(s) are writable; /tmp and home caches are read-only.",
    "- Stop tasks you started for a turn-scoped purpose before finishing the turn.",
].join("\n");
export function publishBackgroundTasksGuidance(options, guidance = BACKGROUND_TASKS_PROMPT) {
    const target = options;
    const sections = (target.sections ??= {});
    sections[BACKGROUND_TASKS_SECTION] = guidance;
    return options;
}
const DIRECT_GUIDANCE = BACKGROUND_TASKS_PROMPT
    .replace(". For a PR you just enqueued, `watch_delivery`.", ".")
    .replace("`bg_task_spawn`, then `wait_for_operations`. Do not sleep and re-read the log.", "`bg_task_spawn`, then keep Pi open for its completion callback. Inspect `bg_task_status` and the actual log evidence when notified.");
export function deliverBackgroundTasksPrompt(event, direct = false) {
    const guidance = direct ? DIRECT_GUIDANCE : BACKGROUND_TASKS_PROMPT;
    const executionPolicy = direct ? FOREGROUND_EXECUTION_POLICY_TEXT : EXECUTION_POLICY_TEXT;
    if (!supportsPromptSections(event.systemPromptOptions)) {
        const policy = event.systemPrompt.includes(executionPolicy) ? "" : `${executionPolicy}\n\n`;
        return { systemPrompt: `${event.systemPrompt}\n\n${policy}${event.systemPrompt.includes(guidance) ? "" : guidance}` };
    }
    const options = event.systemPromptOptions;
    publishExecutionPolicy(options, executionPolicy);
    publishBackgroundTasksGuidance(options, guidance);
    return undefined;
}
