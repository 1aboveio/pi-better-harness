# pi-better-harness

Harness-owned task context and Todo, alongside the core Pi Better Harness extensions.

Use it to manage the tools used most often in Pi:

- `pi-better-sandbox` for an opt-in write sandbox around Pi's foreground tools
- `pi-better-subagents` for detached subagent runs and completion callbacks
- `pi-better-background-tasks` for durable shell tasks and command watchers
- `pi-better-server` provides the shared task runtime and opt-in remote session commands.
- `pi-better-ssh` for safe synchronous remote commands over reusable SSH connections
- `pi-better-goal` for explicit triggers and background-aware continuation
- Harness Goal & Todo for persistent Goals, optional checklists, and context reminders

`pi-better-read-aloud` is intentionally not included yet.

## Install

Install the component packages and the Harness-owned runtime:

```sh
npx pi-better-harness install
```

Use project-local Pi settings:

```sh
npx pi-better-harness install --local
```

The installer keeps component identities, loads only Harness-owned extensions from
its bundle, and removes a retired Plan registration in the selected scope.
Alternatively, load the complete bundle with `pi install npm:pi-better-harness`.

Open `/harness-settings` or `/better-harness-settings` for the same tabbed menu. Use ←/→ to switch tabs, ↑/↓ to choose a row, Enter to open it and Esc to go back. `/goal` and `/subagents` also have direct entries. [See all settings tabs](../README.md#harness-settings).

Both Harness install methods include the shared server for subagents and background tasks. Remote session commands are off by default. Set `PI_BETTER_SERVER_ENABLE_REMOTE=1` before starting Pi to enable `/harness-settings remote` and `/harness-settings detach`. The same variable enables the `pi-remote` CLI.

Normal bundle installs and updates mask a separately installed `pi-better-plan`
whenever Harness is loaded. Its tools, `/plan`,
widget, and prompt hooks are not registered with the session. Both load orders
are covered; its factory listeners are cleaned up before Todo starts. The old
registration and cached files can remain, but settings and saved histories are
untouched. Removing or excluding Harness allows the standalone package to load
again. The explicit installer removes the selected registration instead.

<a id="outcome--todo"></a>
## Goal & Todo

Save a Goal using `update_todo` with a `goal` object containing an `objective`,
optional `doneWhen` criteria and `boundaries`. Supply `todo` to record the steps.
Use `newTask: true` for unrelated work when no unfinished Goal owns execution. The previous `outcome`
field remains an alias for `goal`. Old sessions and settings work without migration.

The panel shows the objective and task progress. **Ready** means work is
recorded and ready to start. Click **Start Goal** to start a saved Goal or an
unfinished Todo. `/goal resume` also starts saved work or resumes a paused Goal.
**Pause** and **Resume** keep the checklist. `/harness-settings todo expand` and `/harness-settings todo collapse` control
how many steps are visible. Use **Auto-start Goals** in `/harness-settings` to enable automatic execution. It defaults to Off.

The Goal bar shows status, decision mode and active time above the objective.
**Ask me** leaves questions to you. **Autopilot** delegates routine answers for
this Goal. Approvals stay with you. Both modes use the automatic continuation
setting in `/goal settings`. Open **···** or `/harness-settings todo controls`
to inspect the Goal or its decision history. For an idle, plain-text Goal you
can edit the objective and set a token budget. The budget counts foreground
model tokens reported at the end of each budgeted run, even if you pause the Goal
mid-run. Conversations started while paused do not count. A run can exceed the
budget. Further automatic continuation stops until you increase or
remove the budget and resume. The Todo heading shows the completion count. The
collapsed view shows up to five relevant rows; the expanded view shows all rows.
Click to toggle. `/harness-settings todo` reveals the compact overview and
returns it to automatic display; `/harness-settings todo expand`, `/harness-settings todo collapse`, `/harness-settings todo hide`,
and `/harness-settings todo show` control its display. Use `get_todo` to read the full objective, acceptance criteria, boundaries and plan. A Goal can exist without a
checklist. A finished or cleared checklist does not complete or remove the Goal.

At the next prompt, Harness reminds the model of the Goal and any unfinished
Todo, including a checklist saved without a Goal. If compaction removes the
reminder, Harness restores it from the current branch. When only the checklist
changes, the model receives the updated steps without another copy of the Goal.
Harness skips the checklist when it is complete, its Goal is paused or closed,
or a workflow owns the plan. Reminders never start a new turn.

Click a subagent or background-task row to open its existing navigator details.
Enter and keyboard controls remain available, and editor input stays passive.
Harness packages do not write to Pi's status bar. Goal holds and resume
instructions remain available through `/goal`; permission checks are unchanged.

Workflow task plans retain their own schema, revision checks and source requirements.
To replace a running, paused or budget-limited Goal, enter `/goal <objective>` or
invoke the new coordinator skill and confirm the switch. In headless mode use
`/goal --replace <objective>`. The `update_todo` and `dynamic_workflow` tools
cannot authorize a switch. When defining a dynamic workflow for an active Goal,
use the exact objective returned by `get_goal`. If you provide `goalId`, it must
also match. Omit `newTask` for corrections to the current task.
Session state follows the active branch and survives
compaction and reload. Existing Plan histories remain readable as Todo.

### Durable work ledgers

**Project work ledger** is a separate setting, default Off. When enabled, the same `update_todo` / `get_todo` interface keeps a
high-level work record that is independent of session history:

- `update_todo` with a `ledger` payload creates or updates a ledger, or attaches
  and detaches the session reference.
- `get_todo` with a `ledger` selector lists this project's ledgers or reads one by
  id. Without a selector, `get_todo` returns the common work-plan view and, when
  associated, the current ledger summary.
- A ledger update requires the revision last read and changes only the named items
  and fields. A stale revision is refused atomically. Omitted items, completed
  evidence, and history entries are preserved.

Items carry a stable id, status, completion conditions, progress, next step,
blocker and recovery condition, and completion evidence. Completed items keep
their evidence, and every accepted revision adds a history entry. Completing an
item requires evidence; marking one blocked requires both a blocker and a
recovery condition. The overall ledger cannot complete while items remain open.

Ledgers are stored under the Pi agent directory, keyed by the canonical project
directory, not in the session or repository. Listing or creating one does not
associate it with the session, inject old work, start a Goal, or change the
session Goal and Todo, workflow plan, or display mode. Session association
and recovery reminders are separate work. Turning the ledger setting off removes
ledger views, queries, mutations, and hints, but never deletes records or changes
Goal pause/authorization state. Re-enabling restores the association and hints
from the stored record.

Workflow-owned rows stay canonical: their stage, status, and delivery projection
continue to come from `workflow-plan.ts` and task-plan.json. The ledger adds the
overall goal and continuity context without mirroring or replacing those rows.
Ordinary Todo items do not acquire implement/review/CI stages.

### Associate a ledger with a session

Use `/harness-settings ledger` to inspect and explicitly select a durable record:

- `/harness-settings ledger list` shows this project's ledgers and marks the associated one.
- `/harness-settings ledger attach <id>` selects an existing ledger for this session.
- `/harness-settings ledger switch <id>` replaces the current selection with another ledger.
- `/harness-settings ledger detach` removes the session reference but keeps the ledger.
- `/harness-settings ledger show` prints the associated ledger while the ledger setting is on.

Attaching stores only a reference. It does not copy the ledger, start a Goal,
authorize old work, or alter permissions. Resuming the same session restores the
reference and reads the current record again. A clean new session in the same
project starts unassociated even when ledgers exist; `/harness-settings ledger list` discovers
them but does not adopt one. A fork or clone follows its copied branch and keeps
the same reference without copying the ledger. Selecting a different ledger
continues that same id, history, completed evidence, and revision sequence.

With the ledger setting on, Harness adds a bounded reminder built from
the durable record after compaction, resume, branch restoration, explicit attach,
or enabling the setting. It lists the overall outcome, totals, and only a few
unfinished items. Detaching or switching removes stale ledger reminders from the
next model request. The reminder is context, not permission: confirm the current
human request and the Goal's pause state before acting. Turning the ledger off stops its reminders. Hiding the Todo hides the ledger count and keeps the reference.

The existing Todo surface gains one compact ledger line when an association
exists, for example `ledger 1/3 complete · 2 open · next: Ship API`. It is not a
second checklist or widget; workflow rows remain canonical. Completing the
session Goal is refused while the associated ledger is active and has open
high-level items. Closing those items does not complete the ledger automatically,
and completing a Todo or workflow plan never completes an unfinished high-level
outcome. While the ledger setting is off, `/harness-settings ledger list` and `/harness-settings ledger show`
disclose no ledger content; `/harness-settings ledger detach` can still clear the reference.

## Ordinary Startup

Nothing changes about how you start Pi:

```sh
pi
```

The sandbox extension starts inactive. `/harness-settings sandbox on` enables it for the current
session; `/harness-settings sandbox default on` persists opt-in across startup, new session,
resume, fork, and reload. It ships no launcher. See
[the sandbox package](https://github.com/1aboveio/pi-better-harness/tree/main/packages/pi-better-sandbox#readme)
for the full policy.

## Linked Worktrees

When the working directory is inside a linked Git worktree (`git worktree add`),
the worktree is the project context root. Pi sends the global `AGENTS.md` from the
agent directory and context files at or below the worktree root, and leaves out
files loaded from the main checkout or from any ancestor above the worktree. A
worktree without its own context file therefore starts without the main checkout's
file instead of inheriting it.

Ordinary repositories keep every ancestor context file. `--no-context-files` still
loads nothing, because the extension filters the loaded list and adds no rules of
its own. Subagents keep the same boundary, including a worker launched inside a
worktree.

The boundary follows where Pi selected a file, not what a filename symlink points
at: a worktree `AGENTS.md` that links to the main checkout stays local, an
inherited main `AGENTS.md` that links into the worktree stays out, and the global
file survives even when it links outside the agent directory. This needs a Pi host
that rebuilds the prompt from `systemPromptOptions` after the hook (Pi 1.x). An
older host keeps the prompt it loaded and stays unchanged.

## Included Tools

After installation, Pi can use these model-callable tools:

| Extension | Tools |
| --------- | ----- |
| `pi-better-sandbox` | none — it replaces the built-in `bash`, `write`, and `edit` tools rather than adding any |
| `pi-better-subagents` | `subagent_spawn`, `subagent_spawn_batch`, `subagent_list`, `subagent_output`, `subagent_result`, `subagent_stop` |
| `pi-better-background-tasks` | `bg_task_spawn`, `bg_task_watch`, `bg_task_list`, `bg_task_status`, `bg_task_log`, `bg_task_stop`, `bg_task`, `bg_status` |
| `pi-better-ssh` | `ssh_session`, `remote_bash`, `ssh_profile`, `ssh_mux` |
| `pi-better-goal` | `get_goal`, `update_goal`, `get_background_activity` |
| Harness Goal & Todo | `update_todo`, `get_todo` — optional ledger payload/selector when Long-term work ledger is on |

The goal extension also provides the `/goal` and `/harness-settings better-activity` commands.

## Keep An SSH Connection Open

1. In a local Pi terminal with OpenSSH and tmux, type `ssh ops@build.example`. Use the target alias even when SSH config routes it through `ProxyJump`. Interactive menus are unsupported.
2. Complete authentication in the private terminal. Pi returns automatically when the OpenSSH master is ready. Opening the connection runs no diagnostics.
3. Once Pi is idle, press **Left** in an empty editor, select the SSH row and press **Enter** to view the live terminal read-only. Press **Esc** to return to Pi. The connection stays open.
4. When you request an identity or disk check, Pi asks permission to read the hostname and account and prompts you to confirm the target on first use. Approve each further read separately. Press **x** twice on the SSH row to disconnect.

See the [SSH package guide](https://github.com/1aboveio/pi-better-harness/tree/main/packages/pi-better-ssh#keep-an-ssh-connection-open) for terminal requirements.

## Coordinated Execution

For substantial work, Harness Todo can track the foreground coordinator's milestones. Workflows with their own records can continue to use them. Identify ready, authorized independent units, including separate per-host migrations, and start them concurrently within resource constraints before waiting. Serialize only for real dependencies, shared writes, resource or capacity limits, or explicit rollout or availability requirements; record the reason.

Use foreground tools for small, tightly coupled, or interactive work. Use `subagent_spawn` or `subagent_spawn_batch` only as permitted by the active `manual`, `adaptive`, or `coordinator` delegation mode. Manual forbids proactive subagents, not parallel foreground or background execution; an explicit user request or active workflow requirement may still authorize delegation. Use `bg_task_spawn` or `bg_task_watch` for independent long-running commands or waits. Continue unblocked foreground work after launch instead of polling workers.

Ask once about an unresolved material operational availability tradeoff while independent preparation continues. A host-local failure does not block other independent hosts unless there is evidence of a shared cause. Concurrency never bypasses safety, authorization, or workflow prerequisites. This policy adds no auto-launcher, scheduler, or reminder loops.

Mark distinct ready milestones `in_progress` concurrently only when their work is actually underway. Track per-host deliverables as distinct milestones, not individual worker processes. The subagent and background-task registries own run status; the plan owns milestones, dependencies, integration, and verification. Before completing verification, the plan, or the active goal, ensure every relevant subagent and background task is terminal and inspect and integrate its result or failure.

Sandbox control is human-only. `/harness-settings sandbox`, `/harness-settings sandbox on`, `/harness-settings sandbox off`,
`/harness-settings sandbox default on|off`, `/harness-settings sandbox deny ...`, and `/harness-settings sandbox rules` are slash
commands with no tool equivalent, so the model cannot change its own
confinement or edit the paths it is confined away from. `/harness-settings sandbox off` and
`/harness-settings sandbox default off` additionally need interactive confirmation and are
refused where there is no interactive UI.

### What is and is not confined

Reads and network access are **unrestricted** — this sandbox only limits writes.
Writes are confined for the integrated first-party execution paths: Pi's built-in
`bash`, `write`, and `edit` tools, user-entered `!` / `!!` commands, local
`pi-better-background-tasks` launches, and `pi-better-subagents` children.

Pi's own process, arbitrary `pi.exec` calls, and unrelated third-party extension
code are **not** confined. This is a tool-execution sandbox, not a boundary
around Pi itself.

Confinement is **per surface**. Each integrated surface denies its own control
plane — the files naming what it will run next — but not every other surface's.
With more than one first-party surface installed, a confined process on one can
still write another's control plane. Read the guarantee as "this surface's
writes are confined", not "no unconfined execution can be arranged anywhere".

## Install Individual Packages

Use these when you want only one part of the harness:

```sh
pi install npm:pi-better-sandbox
pi install npm:pi-better-subagents
pi install npm:pi-better-background-tasks
pi install npm:pi-better-ssh
pi install npm:pi-better-server
pi install npm:pi-better-goal
```

## Update Or Remove

For an installer-managed setup, run `npx pi-better-harness@latest install` to update Harness, Server and both task clients together. Add `--local` for a project install. For a direct bundle install, run `pi update npm:pi-better-harness`.

```sh
npx pi-better-harness uninstall
npx pi-better-harness uninstall --local
```

## Source

Repository: https://github.com/1aboveio/pi-better-harness
