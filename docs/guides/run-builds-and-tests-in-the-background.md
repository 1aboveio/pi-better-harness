# Run builds and tests in the background in Pi

Start a long build or test command with `bg_task_spawn` to get a task ID and keep using the Pi prompt while the process runs. When the task finishes, Pi can surface a completion notice and the agent can read its exit status and logs.

## Install Background Tasks

Install the extension and start Pi in your project. Skip the separate install if you already use the [Pi Better Harness bundle](../../packages/pi-better-harness/docs/usage.md#install).

```sh
pi install npm:pi-better-background-tasks
```

## Try a background test

In a scratch directory with Node.js, create a test that runs for ten seconds, then start Pi there.

```sh
printf '%s\n' 'import assert from "node:assert/strict";' \
  'import { test } from "node:test";' \
  'import { setTimeout } from "node:timers/promises";' \
  'test("addition", async () => { await setTimeout(10_000); assert.equal(2 + 2, 4); });' \
  > background.test.mjs
```

Ask Pi to run `node --test background.test.mjs` with `bg_task_spawn`, return the task ID as soon as it starts, and report the result when it finishes. The agent passes these tool arguments in Pi.

```json
{
  "name": "addition test",
  "command": "node --test background.test.mjs",
  "callback": true,
  "timeout_seconds": 60
}
```

1. While the test runs, ask Pi a separate question such as “What does this test cover?” Use the task row or `bg_task_status` with the returned `id` to inspect the run.
2. After the completion notice, check `bg_task_status` for `succeeded` and exit code `0`, then read `bg_task_log` for the test's TAP summary. The expected result is one passing test.
3. Change the last `assert.equal` argument to `5` and start a new run. This time status should be `failed`, and the log should contain the assertion failure. Keep the first failing step visible when reporting the result.

For a project build, substitute its normal command, such as `npm run build`. If you combine several validation steps in one shell command, use `require_successful_steps: true` when you need [the step gate](../../packages/pi-better-background-tasks/docs/usage.md#chained-commands-and-the-step-gate) to surface an earlier unhandled failure.

## Completion and reload behavior

Completion callbacks are on by default. Ordinary callbacks wait until the foreground is idle. With Harness installed, **Completion delivery** in `/harness-settings` can also deliver callbacks during a run. Setting `callback: false` suppresses the model follow-up. Cancelling a task suppresses its completion callback.

After `/reload`, look up the ID from the same session. Local task logs are bounded and stored under the OS temporary directory. Copy important results to a durable location before temporary files are cleaned up. The local process still depends on the host staying up. For a remote build that should survive losing the SSH connection, see [SSH and tmux setup](../../packages/pi-better-background-tasks/docs/usage.md#spawn--ssh).

See [Background Tasks tools and ownership](../../packages/pi-better-background-tasks/docs/usage.md#tools), [completion callbacks](../../packages/pi-better-background-tasks/docs/usage.md#completion-callbacks), and [a recorded Pi session](../native-pi-comparison.md#background-task).
