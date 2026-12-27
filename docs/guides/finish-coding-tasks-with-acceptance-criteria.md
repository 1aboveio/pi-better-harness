# Finish Pi coding tasks against acceptance criteria

Use a saved Goal when a Pi coding task should stay open until you can point to a result for each acceptance criterion. Harness stores the objective, criteria, and optional Todo checklist on the session branch. The Goal extension manages execution, including pause, resume, and completion checks.

## Set up Goal & Todo

Install Pi Better Harness, which includes the Goal extension, and start a Pi session.

```sh
npx pi-better-harness install
```

**Auto-start Goals** is off by default. Leave it off to inspect the saved criteria before starting. To start new Goals with acceptance criteria automatically, enable **Auto-start Goals** in `/harness-settings`. See [other install options](../../packages/pi-better-harness/docs/usage.md#install) and [Goal preferences](../../packages/pi-better-goal/README.md#core-features).

## Try an evidence-gated task

In a scratch directory, create a module and a check for it, then launch Pi in that directory.

```sh
printf 'export const answer = 41;\n' > answer.mjs
printf 'import assert from "node:assert/strict";\nimport { answer } from "./answer.mjs";\nassert.equal(answer, 42);\n' > check.mjs
node check.mjs
```

The initial check should fail with `41 !== 42`. Ask Pi to save the Goal and Todo below without starting implementation yet. These are tool arguments for the agent in Pi.

```json
{
  "goal": {
    "objective": "Correct the exported answer",
    "doneWhen": ["node check.mjs exits 0", "check.mjs is unchanged"],
    "boundaries": ["Only edit answer.mjs"]
  },
  "todo": [
    { "step": "Correct the exported answer", "status": "pending" },
    { "step": "Run the existing check", "status": "pending" },
    { "step": "Verify the check is unchanged", "status": "pending" }
  ]
}
```

1. Have the agent pass those arguments to `update_todo`. Use `/goal` to inspect the saved objective and `/goal resume` to start work. Ask the agent to capture a checksum of `check.mjs` before editing so it can verify the file afterward.
2. After changing `answer.mjs` to export `42`, run `node check.mjs` again. It should exit `0`. Compare the checksum with the saved value and mark each verified Todo step complete.
3. Have the agent call `update_goal` with `status: "complete"` and an `evidence` entry for each criterion. Each entry uses the exact `criterion` text from `doneWhen` and a `result` that names the observation, such as `node check.mjs exited 0 after the edit`.

An agent completion request with an open Todo step or missing criterion evidence is refused. A checked-off Todo alone leaves the Goal open. Review the evidence in the session because the completion check requires supplied results and cannot establish their truth independently.

## Pause or pick up the same Goal

Use `/goal pause` to hold the Goal and `/goal resume` to continue it. Resume the same saved Pi session and branch to recover its Goal and Todo after a reload. Already delegated work keeps its execution owner when the Goal is paused. A ready Todo step with a stable ID can trigger a follow-up once. If no next step is known, check `/goal` and use `/goal resume` for one manual turn. A workflow rechecks its scheduler first. A retry hold requires `/goal resume` or `alt+g`.

To switch tasks in this session, enter `/goal <new objective>` or invoke the new workflow skill. Check both objectives in the confirmation dialog. Press Esc to keep the current task and plan. For headless sessions, see [switching tasks](../../packages/pi-better-goal/docs/usage.md#switch-tasks-in-the-same-session).

See [Goal & Todo usage](../../packages/pi-better-harness/docs/usage.md#goal--todo) and [how to run a background build or test](run-builds-and-tests-in-the-background.md).
