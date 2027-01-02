# pi-better-goal

`pi-better-goal` is a Pi extension for goal tracking with background-aware continuation.

## Quick Answer

Use `pi-better-goal` when a Pi session should keep an explicit objective visible until the foreground work and registered background activity are both done. It tracks active versus elapsed time and wakes the foreground when background work drains.

## Screenshots

<p><img src="https://raw.githubusercontent.com/1aboveio/pi-better-harness/main/docs/images/package-gallery/pi-better-goal.png" alt="pi-better-goal rendered in Pi" width="49%" /><img src="https://raw.githubusercontent.com/1aboveio/pi-better-harness/main/docs/images/package-gallery/overview/pi-better-goal.png" alt="pi-better-goal package overview" width="49%" /></p>

## Core Features

### Activity Provider Contract

New providers register `activityVersion: 1`, `getActivity(ctx)`, and
`onActivityChanged(notify, ctx)`. Each snapshot supplies `nextDeadline` as an
absolute millisecond timestamp or `null`. Notifications observe the captured
workspace, session, and branch; they do not authorize a model turn. Goal owns
continuation admission and transcript writes. Callbacks from replaced execution
generations are ignored. Deadline timers are cancelled while the Goal is held,
paused, complete, or foreground-busy, and recalculated on re-entry.

Unversioned providers retain legacy compatibility: at most one scheduled
collection every 2,000 ms per provider while observation is needed. This cost is
reported as `compatibilityIntervalMs` in its activity snapshot. Notifying
providers are cached between events and deadlines, even when legacy providers
need a compatibility check. A v1 provider without notifications is refused; it
never falls back to a global scanner. Elapsed-clock rendering reads only session
memory and does not collect activity.

- `/goal` runtime for starting, pausing, resuming, completing, and clearing the current objective.
- `/goal settings` opens an interactive settings page in the TUI. Select a row with Up/Down and toggle with Space/Enter; changes save immediately, and Escape closes the page. Automatic continuation, conversational resume, and **Pause on Esc** default to `on`. **Auto-start Goals** defaults to `off` and is also available directly on the `/harness-settings` main page. Automatic continuation controls idle and background-drain wakes; conversational resume controls the agent's Escape-pause resume tool; Pause on Esc controls whether editor Escape pauses the active goal. Goal kickoff and `/goal resume` remain available with these controls off. For scripts or non-interactive sessions, use `/goal settings auto-continue on|off`, `/goal settings conversational-resume on|off`, `/goal settings pause-on-escape on|off`, or `/goal settings auto-run on|off`; bare `/goal settings` prints the saved values outside the TUI.
- `escape` pauses the active goal by default, and it stays paused while you talk to the agent. With **Pause on Esc** off, observed editor Escape leaves the goal active while preserving native streaming interruption and menu/dialog cancellation. Automatic continuation remains independent. Hosts without terminal/focus inspection and unknown custom editors retain generic abort-to-pause behavior because they cannot identify Escape reliably. With conversational resume enabled, say "go" (the agent then calls `goal_resume`) or use `/goal resume`. `/goal pause` resumes only through `/goal resume`. Paused goals are never poked.
- Background work that finishes while an `ask_user_question` is pending is handed to the agent right after the answer.
- A compact goal widget that does not replace Pi's footer.
- Background activity tracking for subagents and other registered providers.
- An idle Goal needs an actionable reason to send another model request. Each eligible Todo step from the original stable-ID roster can trigger one turn. For a scoped standalone Goal, `update_goal` with `status:"continue"` takes a `nextAction` and a `scopeAction` naming the accepted criterion, gap, smallest sufficient action, and return condition. Use `status:"human"` when a person must act. When `/goal` shows an unknown next step, `/goal resume` authorizes one manual turn or a workflow scheduler recheck.
- `PI_BETTER_GOAL_MAX_NO_PROGRESS_RETRIES` limits identical retries (default 10). `PI_BETTER_GOAL_MAX_AUTOMATIC_CONTINUATIONS` limits automatic sends, including those triggered by background results. It inherits the retry limit when unset or invalid. For example, set the retry limit to 3 and the send limit to 50 to allow longer runs while stopping repeated outcomes early. Reaching either limit holds automatic continuation until `/goal resume`.
- Identical outcomes back off linearly from 60 to 600 seconds by default. A verified workflow unit that was initially open can renew the allowance once when it succeeds. Conversation, reloads and changing output cannot refill the send allowance. Pi's network retry policy remains independent.
- When a completion check accepts the evidence but an earlier Goal's detached Todo remains open, changing reports or inspection results count toward the same retry limit. Before the hold, completing a step, receiving user input or finishing background work resets the count. The limit still applies to the remaining steps. During this check, `/goal pause` and `/goal resume` control the earlier Goal without replacing the current Todo. Once held, even closing the last step leaves automatic continuation on hold until `/goal resume`.
- Permission failure reports remain available to the agent as diagnostic evidence. They do not pause Goal or require a one-turn `/goal resume` release. The agent can retry, wait, or continue other authorized work; tool and sandbox permissions remain enforced independently. Repeated unchanged work still reaches the ordinary no-progress hold. Legacy permission-paused goals resume normally with `/goal resume`.
- An observable-progress stall state for active goals.

### Scope and evidence for standalone Goals

`get_goal` lists the accepted criteria, their sources and recent result references. Use `update_goal` with `status:"observe"` to link a pass or failure to a result on the current branch. The completion audit also checks any remaining required Todo, linked ledger, and applicable workflow requirements.

For account isolation, cite the output of a verification tool that checks both accounts on the affected resource. A tool result can contain a JSON receipt such as `{"kind":"account-isolation","resource":"profile/42","owner":{"account":"owner-42","allowed":true},"other":{"account":"account-17","allowed":false}}`. Report the failed check using `status:"require"` and `scopeSource.kind:"isolation"` so Goal records the resource and both accounts. A later result for that same check subject must show the owner allowed and the other account denied before the audit can pass. Older failure records without the resource and account identities still block agent completion until the original subject can be established from a recorded failed check.

Use `status:"require"` with the exact source excerpt for a user correction or applicable loaded project rule. A quotation can be a clause inside a sentence. For an auto-started Goal, quote the objective and its explicit acceptance criteria from the user's original request. A reworded draft can be saved for explicit start. When the user edits the objective, record new evidence for that objective.

A `validate` action restates the accepted criterion or specifies `verification: { readPath: "refresh.txt" }` with the action `Read refresh.txt`. Todo tied to an accepted criterion still gates completion. The exact checked read may be listed as supporting work, which does not gate the audit or trigger an automatic turn on its own. To run an existing check in the background, use `dispatch` with its exact launch arguments.

Use `status:"check"` before declared expansion, worker or background dispatch, or extra validation. An exact launch check survives reload until the owning session claims it. After a claim, inspect the original result or receipt before trying again. A second action for the same criterion needs a new observed failure. Existing permission checks still control operation execution, and ordinary shell commands retain their current behavior.

Set `PI_BETTER_GOAL_SCOPE_MODE=compare` before starting Pi to inspect legacy and candidate automatic follow-up decisions without sending the scoped follow-up or admitting a new scoped launch. Comparison preserves the session records, launch receipts, and holds. Inspect existing receipts before switching back to enforcement.

## Goal & Todo in Harness

Harness saves the Goal objective, its acceptance criteria, boundaries and Todo steps.
The Goal extension manages execution, including timing, pause, resume and completion
checks. `/goal` shows the current Goal and its execution status. Use `/goal pause`
or `/goal resume` on a saved Goal or unfinished Todo, including older checklists.
Explicit resume starts work once. Pausing stores the hold before interrupting the
foreground turn. Already delegated tasks keep their execution owners.

In `/harness-settings`, **Auto-start Goals** defaults to Off. Turn it on to start a newly
saved Goal with acceptance criteria, explicitly reopened work, or an issue workflow
invoked with `/skill:rush-issues` or `/skill:resolve-issues`. Saving a checklist, opening a session and changing a setting do not
start execution. A workflow-owned Goal keeps its coordinator and completion gates.

A Goal with recorded acceptance criteria requires completion evidence for each criterion.
If the criteria are empty, verify the objective. Open Todo steps and open items in an
associated work ledger block agent-requested completion. The user can mark a running
Goal complete directly with `/goal complete`. Explicitly reopening completed work
with `update_todo({ goal: { objective, status: "active" } })` keeps its Todo and original workflow checks. With auto-start off, use `/goal resume` to restart it.

## Settings Storage

Goal preferences are saved only in Pi's global `~/.pi/agent/settings.json` under
`piBetterHarness.goal` (or `$PI_CODING_AGENT_DIR/settings.json` when overridden).
The payload retains `version: 1` and the boolean `autoContinue`,
`conversationalResume`, `pauseOnEscape`, and `autoStartFromOutcome` fields. The
first three default to `true`; `autoStartFromOutcome` defaults to `false`.
Updates preserve other Pi settings and other `piBetterHarness` keys.

On first read, an existing `extensions/pi-better-goal-preferences.json` in the
agent directory is validated and migrated when the global Goal key is absent.
An existing global key is authoritative, and subsequent changes write only
`settings.json`. Invalid preferences report an error instead of being replaced
with defaults.

## Skill-Owned Workflows

Skills that own execution and their own task plan can opt in through `SKILL.md` frontmatter:

```yaml
metadata:
  workflow-role: coordinator
```

Invoke the skill with Pi's `/skill:name` command, or supervise it with `/goal /skill:name task`. The goal extension resolves the command against Pi's registry, persists its source, and expands the skill on kickoff and continuation (including after session resume). A bound command that disappears or changes source pauses the goal. `/goal /template task` also re-expands prompt templates on continuation; `/goal /extension-command task` dispatches the extension command once, then continues with ordinary goal supervision to avoid repeating side effects. Plain-language goals work as before. Legacy slash-shaped goals without a binding pause on resume rather than running without the skill. `/harness-settings workflow` shows a coordinator skill owner. When the workflow is done, complete the goal (`update_goal`), which also releases ownership. When it hands back unfinished work, call `release_workflow`, or use `/harness-settings workflow clear` to release ownership manually. `release_workflow` also pauses an active Goal bound to that coordinator as a handback, preserving its objective and incomplete status. Resuming that Goal with `/goal resume` or by saying "continue" with conversational resume enabled rebinds the coordinator it was created with, provided the skill is still registered at its original source; automatic continuation and synthetic input never reacquire ownership. Unrelated ordinary Goals are unchanged.

A skill that is only an alias of a coordinator declares the target instead of a role:

```yaml
metadata:
  workflow-alias-of: rush-issues
```

Invoking the alias (`/skill:resolve-issues`, or `/goal /skill:resolve-issues task`) records the target coordinator, with the target's registered path, as the workflow owner, so its task plan, continuation instructions, and plan tools behave exactly as if the target had been invoked. The target must be a registered `workflow-role: coordinator` skill; an unregistered target, a non-coordinator target, or a chain of aliases is refused with a notice.

After every successful context compaction (Pi's `session_compact` event) while a coordinator owns the session, the goal extension re-injects the skill so the model sees it before its next step; the compaction summary keeps run state but not the skill's rules, and the summary itself is left unchanged. If the skill directory ships `scripts/rehydrate.mjs` (checked first) or `rehydrate.mjs`, it runs as `node <script> --cwd <session cwd>` (no shell, 10-second timeout, stderr ignored) and its trimmed stdout becomes the message; empty output injects nothing, so the script decides whether a run is in progress. Without a script, or when it fails or times out, the message is: "Your context was just compacted while you coordinate the `<name>` workflow. Before your next step, read `<SKILL.md path>` in full, with no line limit." The message is a `workflow-rehydrate` custom message: inside a running agent loop (or before an overflow retry) it steers the next model call; otherwise it is appended without starting a turn.

### Scheduler-backed workflow gates

A coordinator that ships the resolve-issues scheduler (`scripts/next-actions.mjs` in its skill directory, or in a sibling `resolve-issues` skill) keeps its Goal from ending while the run still has work. The extension first runs `node next-actions.mjs --run <run dir> --slots 1 --peek --json` (read-only, 20-second timeout), where the run directory is the folder of the task plan bound through `update_todo` with `workflow.path` and `workflow.revision`. For completion and handback only, if the sole due action is `sync`, it reruns with `--sync` to obtain a fresh issue tree. This live check has a four-minute timeout to accommodate the tree fetcher's network attempts and follow-ups. Because `--peek` suppresses scheduler bookkeeping but not issue-tree cache writes, the live check uses a temporary copy of the scheduler's plan, tree, bookkeeping, review, and result inputs; it does not write the bound run. Heartbeat probes never request live synchronization. A failed or incomplete tree fetch that produces `sync` still refuses completion or handback; cached evidence is not treated as live. Output that is not a well-formed due list is a failure, not an empty run: a due entry without an `action` invalidates the whole answer instead of being dropped, so it cannot hide due work.

How a gate reports an unverifiable run follows the workflow that owns it. The issue workflows (`rush-issues` and `resolve-issues`) always have a scheduler available (rush-issues through its `resolve-issues` dependency), so only that scheduler can declare their run finished: a missing plan, a missing scheduler, a scheduler error, a timeout, or invalid output refuses completion and leaves the Goal active and the workflow bound. A coordinator that ships no scheduler, such as a release workflow, has no run authority to consult, so its completion gate keeps the fail-open warning that avoids deadlocking it.

- **Completion.** `update_goal` complete is refused, with each due action (action, unit, first 200 characters of detail), unless the scheduler reports `finish` and nothing else is due (an empty due list means workers are still running, so it is refused too). An unverifiable issue-workflow run is refused as well, with the step that restores it: bind the task plan with `update_todo({workflow:{path,revision}})`, rebind the run with `/skill:<coordinator>`, or fix the scheduler. The Goal stays active.
- **Pause.** `release_workflow` is refused unless every unfinished unit is quiet (nothing due for it) or blocked `human-decision` with `humanItem` 2-5. A unit blocked `retry-ci` or any other reason the run retries itself, or a `human-decision` item 1, is named in the refusal and the Goal stays active. Execution failures keep the fail-open warning here, so a genuine human hold can always hand the run back.
- **Auto-bind.** With **Auto-start Goals** on, invoking `/skill:rush-issues` or `/skill:resolve-issues` with no active goal (none, or a completed one) creates and activates a Goal whose objective is the invocation text, exactly as `/goal <invocation>` would, without sending the command a second time. A paused or active Goal is left alone.
- **Review handback.** When the scheduler reports `review-handback` with `resumeRequired`, Goal checks the named blockers and dependent units against the bound plan. If every open unit is a verified hold or depends on one, the Goal pauses and shows the review blocker and progress. Independent work and observed waits take precedence. `/goal resume` returns to the same coordinator to address the findings. The scheduler keeps the stopped review on hold until the relevant evidence changes. Older scheduler output without a verified blocker list stays available for manual recheck.
- **Wait timer.** A scheduler deadline triggers another check. Only newly actionable work can start a turn. A verified human-only handoff pauses the Goal. Missing scheduler evidence stays visible for manual recheck. `autoContinue` off disables the timer.

When `pi-better-plan` is installed, it defers its prompt, checklist, and `update_plan` tool to a skill-owned task plan. Skills without this metadata retain normal goal and plan behavior. The skill itself owns its planning format and worker policy; the harness does not enumerate skills or impose a shared workflow schema. The former `pi-better-plan-workflow: coordinator` metadata remains supported for installed skills.

## Install

```sh
pi install npm:pi-better-goal
```

Try it for one run:

```sh
pi -e npm:pi-better-goal
```

## When To Use

Use this package for longer Pi sessions where subagents, background tasks, or other providers may still be active after the foreground message is idle.

Do not use it when you only need a note or checklist outside Pi's runtime state.

## Compatibility

| Requirement | Support |
|-------------|---------|
| Pi | Required |
| Install method | `pi install npm:pi-better-goal` |
| Background providers | Works with registered providers |
| Pi host and development runtime | Node.js 22.19.0 or newer, matching Pi |

## Update Or Remove

```sh
pi update npm:pi-better-goal
pi remove npm:pi-better-goal
```

## More Detail

- Repository: https://github.com/1aboveio/pi-better-harness
- Detailed notes: https://github.com/1aboveio/pi-better-harness/blob/main/packages/pi-better-goal/docs/usage.md
- License: MITNC-1.0. See `LICENSE` in the npm package.
