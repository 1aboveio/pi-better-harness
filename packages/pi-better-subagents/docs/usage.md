# pi-better-subagents

A better subagent extension for [pi](https://github.com/earendil-works/pi-coding-agent).

Not a clone of Claude Code's subagents — a rethink of what a subagent system
should be: **autonomous, non-blocking, and safe by default.** You delegate work
and keep going; each subagent runs on its own in an isolated process, confined to
what it needs, and reports back when it's done. No blocking waits, no
back-channel for it to stall on, no unbounded blast radius.

```
launch is the result · completion triggers fetch · the foreground never blocks
```

## Delegation Mode

Set `delegationMode` in the user config described under
[Tool scoping](#tool-scoping-allowlist) to `manual`, `adaptive`, or
`coordinator` (default `adaptive`). This controls foreground delegation guidance,
not child permissions or catalog definitions. `/subagents settings` (or simply
`/subagents`) opens the terminal settings page. Delegation mode, the concurrency cap, and
Git workspace appear together. Run timeout and the two alert intervals come next,
followed by skills, the Agents catalog, and Reset to defaults. As in
`/harness-settings`, the cursor marks the active row and its help appears
below the list. On Run timeout, Space selects **24 hours** and Enter edits
the duration. Each alert has a separate interval in minutes. Enter `0`
to turn that alert off. Open **Skill exposure** and choose **Load all skills**, **Load no skills**,
or **Load selected skills only**. The last option opens the same picker as the
**Selected skills** row. It lists loaded skills by name and description.
Press Space to toggle a skill, Enter to apply, or Esc to cancel. Typing
filters the list without losing checked items. A saved path missing from current
discovery stays visible as unavailable and survives apply. Applying an empty selection
switches to **Load no skills**. Manual Add skill path remains available inside the picker; a path must be
absolute and exist. Invalid input stays in the editor with an explanation rather
than being dropped.
Edits automatically persist for this session, including across reloads; Escape
closes the page without undoing them.
Enter edits the cap as a positive whole number or a timing value in minutes;
Escape cancels an unfinished edit. Ctrl+S saves the session’s delegation, workspace,
timing, and skill settings as defaults. Reset to defaults restores them from the saved
config. Sandbox permissions remain in `/harness-settings sandbox`.

Command equivalents also work outside the terminal UI:

```text
/subagents mode manual|adaptive|coordinator
/subagents cap 6
/subagents tool-wait 5
/subagents stuck 10
/subagents save
/subagents reset
```

The cap defaults to 6 and applies to both single and batch launches. Lowering it
below the running count leaves existing work untouched and blocks new admissions
until capacity becomes available. Slots already reserved by an in-flight launch
remain admitted. Settings apply to this parent Pi process, not
all Pi sessions on the machine. Saving preserves unrelated config keys and
clears the mode, cap, timing-alert, and skill session overrides. The command form
asks for confirmation when a UI is available. Reset restores saved defaults
without changing config.

`/reload` retains session overrides; new sessions use config, while resuming or
navigating a branch restores its settings. On the navigator `main` sheet, `m`
cycles the session mode and `ctrl+s` saves only that mode default.

- **Manual:** no proactive delegation, including in plan mode. A user request or
  explicit workflow requirement may still delegate.
- **Adaptive:** delegate useful, substantial independent work while continuing
  foreground work; keep small or coupled tasks local.
- **Coordinator:** use `agents_catalog` to discover current roles and delegate
  every nontrivial task owned by an available role, passing the role by its
  short name (`role: "developer"`). The foreground owns
  orchestration, cross-role decisions, unowned or ambiguous work, integration,
  and final verification. Current role descriptions, including custom catalog
  overrides, determine ownership.

All modes retain the no-polling rule and require inspection of delegated results
before final verification. `pi-better-plan` follows the active mode when a plan
is present; without this extension it uses adaptive guidance.

## Principles

- **The foreground never blocks.** Launching a subagent *is* the deliverable —
  `subagent_spawn` starts a detached `pi -p` child and returns immediately,
  leaving the session free for the human. When the child finishes, it sends a
  lightweight trigger; the foreground calls `subagent_result` and presents the
  result (as a `followUp` by default; optional busy steering is described below). The foreground
  is nudged once, at completion — never on a wait/poll loop.
- **Subagents are autonomous; communication is one-way (parent → child).** The
  parent front-loads everything the child needs into the spawn; the child runs to
  completion and **returns a result**. There is no mid-task child→parent blocking
  call for a subagent to waste wall-clock on — a child missing a piece of info
  resolves it from what it was given, or records it unavailable and returns.
- **Sandboxing is opt-in.** Fresh Subagents settings start Off. Enable the
  Subagents profile in `/harness-settings sandbox` or request `sandbox:true` for kernel confinement.
  An enabled human profile cannot be bypassed with `sandbox:false`. Explicit
  saved profiles and session choices retain their values.
- **Observable.** A live status widget and on-demand queries show each run's
  elapsed time and token/cost spend.

### Observable progress

Subagent health uses the shared 60-second quiet and 5-minute stalled defaults,
while preserving its stricter child-event semantics: active tool calls,
compaction, and model retry/error phases explain silence rather than becoming
stale. For a cross-extension override, set `PI_BETTER_STALL_QUIET_MS` and
`PI_BETTER_STALL_MS` in milliseconds. Existing subagent `config.json` health
thresholds continue to take precedence for subagent health.

## Tools

| Tool | Blocks? | What it does |
|------|---------|--------------|
| `subagent_spawn` | never | Launch a task in a background subagent; returns a run id at once. Params: `prompt`, `name`, `model`, `tools` (allowlist), `exclude_tools`, `skills` ([skill exposure](#skill-exposure)), `sandbox`, `sandbox_dir`, `callback`, `clean`, `cwd`, `isolation`, `git_clone_workspace`, `recover_in_clone`, `approve`, `allow_nested`, optional `session_id` or `session_name` (continue a saved conversation), and the [timing](#run-timing-deadline-ceiling-tool-wait-stuck) overrides `deadline_minutes`, `grace_minutes`, `max_minutes`, `tool_wait_minutes`, `stuck_minutes`. |
| `subagent_spawn_batch` | never | Launch several independent subagents at once. Each job becomes a normal run. Params: `batchName`, `shared` (options applied to every job), `jobs[]` (each needs `prompt`; optional per-job `session_id` or `session_name` continues a saved conversation), `onCapacity` (`reject` or `launch-available`). |
| `subagent_settings` | never | Read-only effective settings and capacity snapshot. No parameters. Returns `delegationMode`, `maxConcurrent`, `toolWaitMinutes`, `stuckMinutes`, per-setting `sources`/`timingSources` (`environment`, `session`, `config`, or `default`), a stable settings `revision`, `runningCount`, `pendingCount`, `occupiedSlots`, and `availableSlots`. Timing values already account for the same environment precedence a launch uses. The limit is a ceiling, not a target; spawn admission rechecks live capacity. |
| `subagent_list` | never | Compact list for the current folder and descendants across foreground sessions (default 10 rows / 1 KiB page). Each row includes `session_id`. Params: `all` (machine-global search), `limit` (default 10, max 100), `cursor`, `max_bytes` (max 4 KiB), `status` (`running`, `completed`, `failed`, `killed`, `exited`, durable `orphaned`, `lost`). Incident counts are compact; no spend/tool histories. Abandoned launch records are reported separately and are never counted as runs. |
| `subagent_output` | never | Bounded current-session excerpt (default 1 KiB / 10 lines). Params: `id`, `lines` (`tail_lines` is a deprecated alias), `cursor` (a returned `nextCursor`, `statusCursor`, or `incidentCursor`), `max_bytes` (max 4 KiB; raw 16 KiB default, 64 KiB max), `mode` (`raw` pages retained log bytes), `tail` (raw mode: start from the newest retained byte and page backwards; the final step returns an append-ready cursor), `include` (`["cost"]`, `["tools"]`, or both: opt-in spend and tool-count lines), `all` (foreign-session id). Missing/unreadable logs are gaps, not empty healthy output. |
| `subagent_result` | never | Finished-run answer for the current session (2048-byte page). Params: `id`, `cursor` (a returned `nextCursor` continues the answer; `statusCursor` / `incidentCursor` also accepted), `max_bytes` (maximum 8192 bytes), `lines` (optional line cap per answer page), `mode` (`raw`), `tail` (raw mode: newest bytes first), `include` (`["cost"]`, `["tools"]`, or both), `all` (foreign-session id). Failures and exceptional lifecycle facts come before progress; no tool-name histories. TUI folding is display-only. |
| `subagent_stop` | never | SIGTERM a running run's process group. The run is terminal, so its completion callback (one per run id) reports `killed`. An abandoned launch record (see below) is removed instead of stopped, and a run a concurrent launch owns is preserved. |

## Finding a saved conversation

`subagent_list()` searches the current folder and its descendants, including runs
from other foreground sessions. Use `subagent_list({ all: true })` for a global
search. Each row shows both the attempt id and `session_id`; use the session id
when continuing work. A continuation keeps that session id while receiving a new
attempt id.

```javascript
subagent_list()
subagent_list({ all: true })
```

Local name lookup follows the same folder scope. A duplicate name is not resolved
by choosing the newest conversation; use one of the reported session ids instead.

## Continuing a saved conversation

Use the same spawn tool for new work and follow-up work:

```javascript
subagent_spawn({ name: "implementation", prompt: "Implement the change." })
subagent_spawn({ session_id: "<saved-session-id>", prompt: "Fix the review findings." })
subagent_spawn({ session_name: "implementation", prompt: "Fix the review findings." })
```

A launch without a session selector starts a new conversation. With a selector,
`prompt` is the next user turn; the original task and role are already saved.
Each attempt gets a new run id, log, timing record, and capacity slot while the
native session id and history stay the same. The launch recipe preserves the
worker's role, tools, skill exposure, model, and workspace, including uncommitted
changes. Repeating a launch-only option is accepted only with the saved value;
a different `skills` list is refused rather than silently dropped. A continuation
whose frozen tool loadout can no longer be admitted (for example its trusted
package is gone) is refused before anything is spawned, instead of reopening the
saved conversation with different tools.

A run stopped with `subagent_stop` (status `killed`) can be continued the same
way. Stopping ends that execution, not the saved conversation or its
uncommitted workspace: the next attempt reopens the same history and records
`resumedFrom`, while the stopped attempt's status, log, and result stay as they
were. A run that ended `failed` or `lost` is still refused; this path recovers
interrupted work, it does not retry a failed run. The stopped child must also
have exited: if the stop signal has not taken effect yet (for example the
process was suspended), continuation is refused until that recorded child exits.
The saved history and workspace stay intact while the stop settles.

`session_name` is an exact display-name match within the current folder and its
descendants. Several attempts of the same conversation count once. If several
conversations share the name, spawn reports matching session ids and refuses to
guess. Use `subagent_list({ all: true })` to find conversations elsewhere and
pass `session_id`. `name` remains a new-launch label.

Single and batch launches save native Pi sessions and completed launch recipes
durably in the Pi agent directory. No retention flag or release tool is needed.
Temporary event logs can be cleaned up independently. Missing or manually deleted
history is never recreated by continuation. Older recipes pointing at temporary
session files remain usable only while those original files exist.

A different foreground session may continue a conversation. The new attempt's
callback goes to its caller; previous attempts keep their original evidence.
Only a completed conversation with an existing workspace and verified saved
history can continue. One conversation admits one writer: active or orphaned
attempts and live writer leases refuse competing launches. Continuation requires
a runtime with `node:sqlite` (Node 24 recommended).

Current mandatory human permissions apply on every attempt. A change that would
alter confinement or replace recorded tool implementations refuses continuation.
Only explicit model/effort escalation changes the saved model choice; a continued
worker does not silently inherit the caller's model or re-resolve its role.

Use per-job `session_id` or `session_name` in `subagent_spawn_batch`. A batch may
mix fresh and continued jobs. Keep one job per conversation; the writer lease
rejects competing jobs.

If new parameters are missing after an npm upgrade, run `/reload` in Pi.
Updating files on disk does not replace extension code already loaded in a live
session.

## Waiting without occupying a worker slot

When Background Tasks is loaded, eligible workers receive a guarded bridge to
supervised local commands. The bridge retains the worker's captured permissions
and applies the current Background Tasks policy as well. Explicit tool exclusions
and clean loadouts can withhold the bridge.

An explicit tool list containing `wait_for_operations` must also contain
`acknowledge_operation_result` and either `bg_task_status` or `bg_task_log`.
The launcher checks this after permission filtering and refuses an incomplete
combination. A default loadout with no authorized evidence reader withholds
waiting instead of adding permissions.

A worker starts a long validation command, continues independent work, then calls
`wait_for_operations` with its owned task ids. Call this tool directly as the only
tool call in its assistant message. A nested codemode call cannot deliver the
SDK termination boundary. The minimum Pi SDK version is 1.0.0.

Parking saves the wait result at the end of the native conversation. The attempt
then exits cleanly and releases its capacity slot. Its attempt status remains
`completed`, but its park disposition means the assignment is unfinished. The
navigator shows the wait phase and retains the row while the wait is pending.
Closing that row cancels automatic resumption.

Once all dependencies are terminal, the same saved conversation can resume with
a new attempt id. The resumed worker can read operations launched by its earlier
attempt. It inspects status and logs, then calls `acknowledge_operation_result`
with the exact revisions and an interpretation note. Success, failure, cancellation,
timeout and lost execution all settle a dependency; the worker must interpret the
outcome before proceeding.

Resumption requires the owning parent session and eligible branch to be active.
Capacity, Goal, workflow, permissions, writer ownership and cancellation are
checked again. Full capacity leaves the wait ready. Missing or conflicting
recovery evidence leaves it held with a reason. The runner survives worker and Pi
exit, but v1 does not run an unattended model after Pi shuts down.

## Reporting completion

Bound assignments use `report_assignment_result` with evidence from inside the
assigned workspace. A sibling results directory is outside that boundary. An
existing workspace source file can be evidence; read-only workers need not write
a new artifact. Use `offset` and `max_bytes` to retain an excerpt from a file
larger than 65,536 bytes.

Before accepting an unblocked incomplete report with concrete `remaining_work`,
the child allows one chance to continue that work. A normal model stop without
an accepted report can use the same correction allowance to submit or correct
the report. The allowance belongs to the current attempt, survives reload, and
keeps the original deadline and permissions. Concrete blockers, aborted/error
stops, parked work and expired deadlines do not trigger correction. Accepted
reports remain immutable; exhausted correction retains the incomplete or
unverified result for the coordinator.

## Codemode batch launches

Enable native codemode alongside the existing direct
tools with `defaultTools: ["+codemode"]` and `codemode.mode: "on"`. SDK sessions
must also load Pi's `createCodemodeExtension()`. This support is for the
foreground coordinator. Child codemode is enabled separately by the default
tool set and preserves sandbox tool admission.

`subagent_spawn_batch` returns the same readable text to direct callers and a
structured launch receipt to codemode scripts. No text parsing is needed:

```javascript
const receipt = await tools.subagent_spawn_batch({
  batchName: "inspection",
  shared: { tools: "read,bash" },
  jobs: [
    { role: "explorer", prompt: "Map the request handling path." },
    { role: "reviewer", prompt: "Review the current changes for regressions." }
  ]
});
store("inspection-launch", receipt);
text(receipt);
```

| Field | Meaning |
|-------|---------|
| `status` | `launched`: every effective job launched; `partial`: some launched and some failed or were skipped; `not-launched`: none launched; `clarification-needed`: selection needs a human decision and nothing launched. These are launch outcomes, never completion outcomes. |
| `batchId`, `batchName` | Assigned batch identity and optional label. No batch ID is assigned for clarification. |
| `launched` | `{ job, name, id, modelNote? }` for each created run. |
| `failed` | `{ job, name, reason }` for launch failures, including later jobs not attempted after a reject-mode launch failure. |
| `skipped` | `{ job, name }` for jobs omitted because capacity was full in `launch-available` mode. |
| `message`, `choices` | Explanation and selection options on a clarification receipt. |

`job` is a 1-based position in the effective batch order, after any confirmed
role split. All three job lists are always present. Invalid input and whole-batch
capacity rejection still throw, so codemode callers must catch those errors.
Returned partial or no-launch receipts do not throw; inspect `status` and every
list instead of treating a fulfilled promise as complete success.

Await the launch call and print or retain its receipt before returning from the
script. Codemode `store()` writes persist only if the script succeeds; launched
runs are not rolled back if the script later fails, times out, or is interrupted.
Use the durable run registry to recover IDs when needed, and `subagent_stop` to
stop a run. Script cancellation is not a stop request. Collect results after
completion callbacks with `subagent_result`; do not poll or keep a script open
waiting for completion. Callbacks and capacity/catalog guarantees remain owned
by the existing harness runtime.

## Run timing (deadline, ceiling, tool wait, stuck)

When a limit stops the run, `subagent_result` identifies the limit, the last recorded work, open tool calls and the available files. Unfinished checks remain unverified. The same read works with `callback:false`.

Timeout control belongs to the harness, not to the prompt or the skill that
launched the run. A time limit written into a prompt is enforced by nothing, and
a parent that only notices late tends to kill a child that was still making
progress. Every run gets a tool-wait alert, stall detection, and a 60-minute hard
timeout by default. Soft deadlines remain opt-in because total runtime does not
distinguish a slow agent from a stalled one.
Choose **Run timeout** in `/subagents settings`. Enter a duration in minutes, type **24 hours**, or press Space to select **24 hours**. Ctrl+S saves the choice for future sessions. Changes apply to
new attempts, not runs already in progress.

| Control | Default | What happens |
|---------|---------|--------------|
| Soft deadline (`deadline_minutes`) | Off | When configured, the child gets one steering message (delivered through Pi's steer queue after its current tool call finishes): stop starting new work, commit or save what is done, and report what is complete, what is not, and where the work is. The parent gets one wake saying so. |
| Grace (`grace_minutes`) | 5 | Grace starts when the steering message actually reaches the child, which is after its current tool call. While the message is still waiting behind a running tool call, the deadline stop is held, so a test run that began just before the deadline is not killed mid-run. If the child has not finished by the end of grace, the harness stops it; the ordinary completion callback reports `killed; stopped: deadline`. A child that completes inside grace is not stopped; its surfaces say `deadline: finished in grace`. |
| Hard ceiling (`max_minutes`) | 60 | When configured, the run is stopped at once, without grace or a steer, and reported as `stopped: ceiling`. The ceiling bounds the run, including a tool call that never ends and an orphaned run (child gone, its process group still alive). |
| Tool-wait window (`tool_wait_minutes`) | 5 | One tool call that stays open this long sends one factual parent wake for that call, including when it is a normal long test. Parallel calls alert independently. The alert never stops, cancels, or restarts the run, and a later call can alert on its own. |
| Stuck window (`stuck_minutes`) | 10 | No progress (see below) for this long wakes the parent once (`stuck`). It never stops the run. After new progress, a later stuck spell wakes again. Time inside a running tool call is excluded, so tool waiting and no-progress are reported separately. |

`max_minutes: 0` uses the 24-hour maximum. For other controls, `0` turns the control off. `null` or an omitted value means "inherit": on
`subagent_spawn` that is the configured default; on a `subagent_spawn_batch` job
it is the `shared` value, then the configured default. Values are minutes and
may be fractional. A job's own number (including `0`) wins over `shared`.

**Known limits of the deadline hold.**

- Active runs fail when they reach 24 hours, including while waiting for a tool.
  Progress and daemon restarts preserve the original deadline.
- The parent reads at most the last 32 MiB of a child log after `/reload`. It
  also records the calls it last saw open in the run's metadata on each
  supervision tick, so a reload normally keeps the hold and the not-stuck
  accounting even when the call's start is outside that window. The record is
  written by the tick, so a call that started less than one tick (15 s) before
  the reload is not covered; and a record whose call ended while the window was
  lost keeps the hold, and keeps the run from being reported stuck, until the
  next observed turn proves that batch ended (a newer retained message followed
  by its tool call start). Opt into a ceiling when the run needs a hard
  wall-clock bound.
- The child confirms delivery by matching the steer's exact text in its
  conversation. If another extension rewrites user input (an input-transform
  hook), the text no longer matches, no receipt is written, and grace silently
  counts from when the steer was sent instead of when it arrived.

**Progress**, defined simply: any successful tool call that is not an exact
repeat of an earlier call in the same run. "Exact repeat" means the same tool
name and the same arguments, with null and absent optional fields treated alike
(as in #336) and key order ignored. A successful file-mutating tool (`edit`,
`write`, `multi_edit`, `apply_patch`, `str_replace`, `write_file`, and similarly
named tools), a `git commit`, and a success directly after a failed call always
count, even when repeated. Re-reading the same file or re-running the same command with the same
arguments does not reset the stuck window, so a read-only research child making
distinct calls is never flagged, while one looping on the same read is. The
harness remembers up to 4096 distinct calls per run as fixed-size hashes of the
name and normalized arguments; past that the oldest is forgotten, so a call from
long ago counts again. Time the child spends waiting on a running tool call does not count toward the
stuck window, so a child in the middle of a 20-minute test run is waiting, not
stuck — including after `/reload`: the call the parent saw open is stored in the
run's metadata, so a bounded log read that no longer contains its start does not
turn it into "no progress". That same open-call evidence drives the independent
tool-wait alert: each call alerts once after its configured window, and the
durable marker survives `/reload`. A hanging command can be bounded by the sandbox command time limit; the run
ceiling separately bounds the whole run.
The other stuck signal is the existing escalation: the same operation failing
three times wakes the parent once as an `Action required` incident
([failure observations](failure-observations.md)).

**Where the reason shows.** `subagent_list` rows, `subagent_output`,
`subagent_result`, and completion callbacks carry `stopped: deadline`,
`deadline: wrapping up`, `deadline: finished in grace` (completed after the
deadline), `deadline: passed` (ended some other way after the deadline, for
example it crashed or a user stopped it), `stopped: ceiling`, or `stuck`. The spawn response lists the limits in force.

**Global defaults.** Precedence is spawn parameter, then the session timeout
choice (for `max_minutes`), then environment, then `config.json`, then the
built-in default:

| Setting | Environment | `config.json` |
|---------|-------------|---------------|
| Soft deadline | `PI_SUBAGENT_DEADLINE_MINUTES` | `deadlineMinutes` |
| Grace | `PI_SUBAGENT_GRACE_MINUTES` | `graceMinutes` |
| Hard ceiling | `PI_SUBAGENT_MAX_MINUTES` | `maxMinutes` |
| Tool-wait window | `PI_SUBAGENT_TOOL_WAIT_MINUTES` | `toolWaitMinutes` |
| Stuck window | `PI_SUBAGENT_STUCK_MINUTES` | `stuckMinutes` |

**Durability and delivery.** The policy and its one-shot markers (steer
requested, deadline wake, tool-wait marker per call, stuck wake, stop reason)
are stored in the run's metadata at launch, so `/reload` keeps the deadline and
never repeats a wake.
The parent checks timing on its 15-second supervision tick. The steer travels
through a request file in the run directory, read by a small harness extension
loaded into every child (it registers no tools and runs no commands). When the
message enters the child's conversation, the extension writes a receipt file
next to the request; grace starts at that time. The extension runs in the
trusted Pi process, and the child's confined tools cannot write the run
directory, so a child cannot forge a receipt. Without a receipt and with no
tool call running (for example, a child started without the extension), grace
runs from when the steer was requested. Wakes follow `callback:false` and session ownership like other callbacks.
Runs launched before this feature have no timing record and are not timed.

Output-control parameters are spelled the same across subagents and background
tasks: `max_bytes` and `lines`. The older spellings `maxBytes` and `tail_lines`
are deprecated aliases; both work, and the canonical name wins when both are
given.

## Non-blocking, by construction

- **Process isolation.** Each run is a `detached` + `unref`'d `pi -p` process.
  Its context can't clog the parent, its crash can't corrupt parent state, and
  its output is durable in a log file.
- **Completions trigger one batched turn that fetches durable results.** Ordinary
  terminal callbacks stay in the harness queue while the foreground agent is
  busy by default. Once Pi is idle, they accumulate for 100 ms and share one
  `pi.sendMessage(..., { deliverAs: "followUp", triggerTurn: true })` notification
  with background-task completions from the same Pi host. Each row contains only
  source, id, label, terminal status, and the `subagent_result` lookup. Full
  results and logs stay in durable tools and are never embedded in the callback.
  Set `PI_BETTER_CALLBACK_BATCH_MS` to `0` through `5000` milliseconds to tune
  the accumulation window; invalid values use 100 ms. `agent_settled` schedules
  the aggregate without starting a model run inside the lifecycle handler.
  Completions arriving during that model run, including bounded overflow,
  stay queued for the next available boundary. A failed handoff keeps the
  pending records retryable, and `/reload` recovers records explicitly marked
  pending. `callback:false` sends no model message; read the durable result later
  with `subagent_result`.
- **One completion per run.** A run's ordinary notification is identified by
  its run id, so a terminal run is reported once even if its status wording
  changes (failure notes, observation gaps) between queueing and delivery.
  Stopped runs are terminal too: `subagent_stop`, a navigator Close, the reload
  drain, or cleanup that finalizes an orphaned run from its log records the same
  pending completion, so the caller receives one `killed`/`completed`/`failed`
  row instead of discovering the outcome by polling `subagent_list()`. A run
  stopped while the session is shutting down is recovered by the next session.
- **Optional busy steering.** In `/harness-settings`, set **Completion delivery** to **During run** to receive ordinary completions during
  foreground work. Changes autosave to the current session branch and apply
  immediately; **Ctrl+S** saves the choice as the user default for future
  sessions, including standalone callback packages. **When idle** is the
  default. The former `PI_BETTER_CALLBACK_WHILE_BUSY` environment variable is
  no longer supported. Completions spanning multiple accumulation windows during
  one tool call stay together until the final active tool ends, then share one
  compact `steer` notification without triggering a new run. Parallel and nested
  tools are tracked together by both extensions. While busy with no active tool,
  the normal accumulation window applies. Manual compaction and branch
  summarization hold callbacks until an agent run starts or Pi becomes idle.
  Idle delivery remains
  `{ deliverAs: "followUp", triggerTurn: true }`. The same byte budget, queued overflow,
  dedupe, delivery receipts, retry, ownership checks, and `callback:false` rules
  apply to both modes; a completion handed off by steer is not sent again at
  idle. Urgent health/failure alerts are unchanged.
- **The prompt guidelines forbid polling.** The foreground agent is told, in the
  tool guidelines, that spawning is done and it must not loop on `output`/`result`
  or sleep to wait.

## Autonomy & safety

Subagents start unconfined in fresh settings. Without published settings, an
omitted `sandbox` also starts unconfined. Explicit `sandbox:true` enables task
confinement without requiring another extension; `sandbox:false` cannot bypass
an enabled human profile. Saved enabled profiles and session choices stay enabled.

- **Task sandbox (opt-in, macOS and Linux).** Pi startup, authentication,
  provider transport, and session persistence run as trusted runtime operations.
  Admitted task tools run under `sandbox-exec` or Linux Bubblewrap. Project files
  default to Write & delete and outside files to Write. Task access to `~/.pi`
  follows the outside and credential-file rules; runtime
  control files remain protected. Commands use private scratch plus explicit
  runtime exceptions for `/tmp` and the current user's macOS temporary and MDS
  cache directories when Outside is Read or Read/write. Credential and control
  denials retain precedence. See the permission details below.
- **Tool allowlist.** Confined children admit only verified read/write/edit/bash
  implementations, guarded `run_application`, the guarded `apply_patch`, and the selected extension tools with verified providers. The fixed `process_list` adapter is available with Process access
  set to Read. Other requested tools are reported as unavailable, with the reason.
- **No runaway recursion.** Confined children cannot spawn nested agents.
  `allow_nested:true` loads nested-agent support only for unconfined children.

### Write sandbox

The shared `sandbox-core` and `task-sandbox` modules enforce task operations in
Main, Subagents, and Background tasks. All three sandbox switches default Off.
When enabled, Subagents
use Project files = Write & delete and Outside project = **Write**: tasks write
across home and temp (tool caches such as `~/.gradle` and `~/.npm` just work), but
outside the workspace they can only remove or rename files in temp, hidden home
entries, and worktree folders (`.worktrees/`, `*-worktrees/`). Credential files
default to Write & delete, so authenticated CLIs can maintain their credential
databases and token state. Tasks can also modify or delete these credentials,
subject to stricter protected-path rules. Set Stored credentials to Read to
deny writes or Off to hide them. Explicit saved profiles keep their values.
Shell startup files, `~/.pi`, `~/.claude`,
`~/.agents`, and harness state cannot be written, removed, or renamed. Rename-based
saves and git commits in a sibling repository fail under Write; set Outside
project to Write & delete when a task needs that. Linux uses a stricter fallback
where ordinary home folders are read-only. See
[pi-better-sandbox](../../pi-better-sandbox/README.md) and
[ADR 0008](../../../docs/adr/0008-write-without-delete.md). Commands and network
default On. A subagent's project root is its selected workspace (`cwd` / `sandbox_dir`),
or its disposable clone. `/harness-settings sandbox off` changes Main, not Subagents.

Pi runs as the trusted runtime so it can take settings/authentication locks,
connect to its provider, and persist sessions. A mandatory guard loads before
the task can run. Its immutable launch snapshot controls shell commands and
kernel-confined file workers. Task access to `~/.pi` follows the outside and
credential-file rules; there are no writable lock exceptions. Runtime code,
configuration, and control files remain protected from task writes.

Commands Off still permits file tools according to their file permissions.
Process access defaults to Off. Set it to Read for the fixed `process_list`
tool, which returns current-user PIDs and names only, even with Commands Off.
It accepts a literal name filter and a bounded limit, not shell commands or
process-control actions. It does not expose arguments or environments, and
does not start an emulator or allocate test resources. The setting governs
the fixed adapter only, not every OS process operation available through bash
or trusted tools. New launches capture changes; running children retain their
launch-time setting. Raw macOS `/bin/ps` remains subject to setuid execution
restrictions. With Process Read and Commands On, the task PATH includes a
protected non-setuid compatibility entry for exactly
`ps -p PID -o lstart= -o comm=`. It returns the current-user process's start time
and executable path, without exposing arguments or environment. The harness
requires Xcode Command Line Tools to build this fixed helper; failure refuses
identity queries without disabling other commands. This does not alter absolute
`/bin/ps` or callers that replace PATH. See [ADR 0024](../../../docs/adr/0024-sandbox-process-identity-compatibility.md)
and [ADR 0011](../../../docs/adr/0011-fixed-read-only-process-inventory.md).
Network Off blocks task network access while Pi's provider transport remains
available. The confined file worker has an 8 MiB file limit and rejects larger
files explicitly; use confined commands for larger files when commands are On.

`read`, `write`, `edit`, `bash`, and `run_application` have guarded adapters.
With Run applications On and Shell scripts Off, a requested `bash` capability is
replaced by `run_application`, subject to `exclude_tools`; a read-only tool
selection does not gain application execution. Direct `run_application` takes
`executable: string`, `args: string[]`, and optional `timeout: number` and
spawns without a shell inside the OS sandbox. Shell scripts Off also blocks
explicit shell-interpreter launches, including aliases. Applications such as
`pnpm` and `pytest` can still invoke scripts internally, so this is not a ban
on every descendant shell or a guarantee of termination.

The Command time limit is an immutable maximum per command. A smaller requested
timeout wins; omitting or increasing the request cannot bypass the cap. Cleanup
covers ordinary process-group descendants, not deliberate daemons. This limit
is separate from the subagent run ceiling. Shell scripts defaults On and the
limit defaults to No limit, including for legacy profiles. To opt in, set
Subagents → Sandbox On, Run applications On, Shell scripts Off, and Command time
limit to 10 min in `/harness-settings sandbox`, then press Ctrl+S. New launches capture the policy;
running children keep theirs. An incompatible older consumer is rejected rather
than silently dropping these restrictions.

Select tools in the role, worker defaults or spawn request. Loading a tool grants access to call it. Use `/harness-settings sandbox` to edit the resource rules.
[Sandbox tool loading and permission to use tools](../../../docs/adr/0027-sandbox-tools-and-permissions.md) defines the contract.

- **Guarded:** `apply_patch`, a harness adapter with the Codex tool's name,
  schema and patch format. Every add, update, move and delete goes through the
  guarded file operations, so the Project files / Outside project levels apply:
  Write refuses deletes and moves outside disposable places, Read refuses
  writes, credential files and protected paths are refused. The whole patch is
  checked first; no file is left half-patched, and a failure part-way reports
  what was and wasn't applied. It is added for a child that may `edit` or
  `write`, or asks for it.
- **Extension tools:** the child loads the selected provider and checks its
  canonical source at dispatch. A single user-installed extension entrypoint is
  loaded by itself. Known network tools require Network access On. The extension
  runs in the trusted Pi process, outside guarded file operations.
  If a trusted tool is inherited from the defaults, registers in the child, and
  is then inactive (for example, because the extension requires a different
  model), the child logs the omission once and continues without it. Missing
  registrations and unavailable explicitly requested tools still fail preflight.

Other tools are disabled in confined children. One that only joined the default
loadout is omitted from the child and listed in launch output with the reason;
one the caller named in `tools` refuses the launch with the reason. The launch
line shows what was admitted, for example
`Runtime: isolated · guarded apply_patch · trusted web_fetch (@juicesharp/rpiv-web-tools)`.
Provider extensions are trusted runtime code; arbitrary extension tools are not
admitted merely because their names were requested. Confined children disable project
runtime configuration and inherited extension discovery. Startup or backend
failure never falls back to an unconfined child.

You still start Pi normally. The subagent package's internal launcher requires
Pi SDK 1.0.0 or newer.

### Git-mutating subagents and linked worktrees

Confined bash commands default to `GIT_OPTIONAL_LOCKS=0`, unless the inherited
environment or the call supplies a value. This keeps inventory commands such as
`git status` from creating an optional `index.lock` in the parent repository's
linked-worktree metadata. On macOS, Outside project = Write can permit creation
there but refuse unlink, leaving an empty lock even when status exits zero.
The default skips optional index refreshes; it does not disable required locks
for `git add` or commits, grant metadata removal, or remove existing locks.

### Git workspaces

Single and batch launches give each Git writer an independent checkout of the
source HEAD. **Git workspace** in `/subagents settings` selects **Clone** (the
default) or **Worktree** for new launches. Ctrl+S saves the selection. Clone
keeps Git metadata inside the checkout. Worktree shares the source object store.
A read-only launch, an explicit `sandbox_dir`, or `isolation:false` can use the
supplied directory. The explicit `git_clone_workspace:true` option keeps its
existing branch and upstream selection.

`subagent_result` reports the checkout or its saved result. Inspect and apply the
changes you want. Cleanup verifies an independent copy before reclaiming an idle
checkout and its Worktree registration. The saved files include the exact Git
index, working files, ignored outputs and local commits. Identical file contents
share storage. After cleanup, use `pi-subagents-recover <run-id> <new-directory>`
to inspect an independent copy, including an unsuccessful attempt. An eligible
continuation restores its saved workspace and history.

When sandbox rules block a Git metadata update in Worktree, the parent can
review the existing changes or continue with `session_id` and
`recover_in_clone:true`. The handoff verifies the copy under the conversation's
writer lease. The next attempt uses the same sandbox policy. If Git has an open
transaction or recovery cannot verify the copy, inspect the original directory
reported in the result.

The mandatory task guard is independent of optional guardrails extensions.
Adding a package to the tool map does not make its tools safe to execute outside
the task boundary.

## Skill exposure

A child otherwise inherits the whole user-level skills catalog, which dominates
its system prompt even when the task already names the one `SKILL.md` it needs.
`skills` bounds that exposure:

| `skills` | Child argv | Effect |
| --- | --- | --- |
| omitted | (no flag) | discover the user catalog |
| `[]` | `--no-skills` | no skills at all |
| `["/abs/SKILL.md", …]` | `--no-skills --skill <path>…` | exactly those skills |

Precedence, highest first: the launch option (or the batch job's value, then
`shared`), a catalog role/agent's `defaults.skills` / `overrides.skills`
([catalog](agent-catalog.md#portable-preferences-vs-host-controls)), the current
session's `/subagents settings` choice, saved `defaultSkills`, then discovery.
Each level distinguishes "not set" from `[]`, so `[]` disables discovery rather
than falling through to a wider default. The session choice applies to the next
launch even before Ctrl+S.

`/harness-settings agents` edits the catalog's own value: the Skills row shows the effective mode
and whether it comes from the agent override, the base role, the session or
global default, or discovery, and offers Inherit, No skill catalog, or Selected
skills. `/subagents` edits the session choice first, then saves it as the global
`defaultSkills`. Both Selected skills screens use the same checkbox picker. Its
available entries come from the skills Pi already loaded for the current session
through `ctx.getSystemPromptOptions().skills`; saved paths that are not in that
list stay visible as unavailable. If the host reports no loaded skills, the
picker says so and manual Add skill path remains available. See
[catalog operations](agent-catalog-operations.md#skill-exposure-edits).

Relative paths resolve against the child's workspace. The effective choice is
frozen in the launch recipe and printed at launch as
`Skills: none (--no-skills) · source launch`, so a continuation reproduces it.
A recipe written before this option existed has no `skills` key and keeps
discovery. There is no `exclude_skills`: Pi cannot drop single entries from a
discovered catalog without also taking over discovery.

Discovery and an empty list are different choices. A continuation may repeat
only the frozen choice: `skills: []` is refused for a conversation launched with
discovery, including a recipe written before this option. A conversation that
froze `[]` accepts an identical `[]` and refuses paths.

### Project context in a linked worktree

A child keeps its parent's working directory. When that directory is inside a
linked Git worktree, the worktree is the project context root: the child receives
the global `AGENTS.md` from the agent directory and the context files at or below
the worktree root, not the main checkout's file or any ancestor above it. Ordinary
repositories keep every ancestor context file. The parent session applies the same
boundary, so a standalone Subagents install behaves like the bundled one.

The boundary follows where Pi selected a file, not what a filename symlink points
at. It needs a Pi host that rebuilds the prompt from `systemPromptOptions` after
the `before_agent_start` hook (Pi 1.x); an older host keeps the prompt it loaded.

## Tool scoping (allowlist)

Precedence, highest first: the per-call `tools` param → `config.json`
`defaultTools` → a built-in default (`read, bash, edit, write, codemode, web_search,
web_fetch`; just `read, bash` in a `clean` child). `exclude_tools` subtracts on
top.

Default children explicitly load native `codemode` even
with extension discovery disabled. Custom tool lists must include `codemode`;
`exclude_tools: "codemode"` removes it.
In confined children, nested tool calls pass through the task guard. Direct
classifier and image-model globals are disabled there because they bypass tool
hooks. Unconfined children retain native model globals.

User configuration lives in
`~/.pi/agent/settings.json` under `piBetterHarness.subagents` (under
`PI_CODING_AGENT_DIR` when set). The old user config migrates on first use.
Its keys override the package's `config.json`,
which is still read as a compatibility fallback. Settings saves write only the
user file, so saved mode and cap survive reinstalls and upgrades without freezing
other shipped defaults. To retain custom keys from an older package-local config,
copy those keys into the user file before upgrading. Already-overwritten values
cannot be recovered automatically.

The effective config also sets:

- `defaultModel` — model for spawns that don't specify one (`null` = inherit the
  foreground model).
- `defaultSkills` — skill exposure when neither the launch nor a catalog role or
  agent chooses one. Omit it (or set `null`) for discovery, `[]` for no skills,
  or absolute paths for exactly those skills. `/subagents settings` writes
  `null` when **Load all skills** is saved, so it overrides an older path
  list. See [skill exposure](#skill-exposure).
- `delegationMode` — foreground policy (`manual`, `adaptive`, or `coordinator`;
  default `adaptive`). `/subagents mode ...` changes only the current session.
  `/subagents save` saves mode and cap together as config defaults.
- `maxConcurrent` — positive whole-number concurrency cap (**default 6**).
  `/subagents cap <number>` overrides it for this session. Both single and batch
  admissions respect the cap; existing runs are never stopped by a cap change.
  Use `/subagents settings` to edit both controls or `/subagents reset` to return
  to saved defaults.

## The allowlist also decides what LOADS

For confined children, the requested list selects verified task adapters and
extension providers. A worker mapping takes precedence over an active
user-installed entrypoint. Previously saved trusted-package records can
identify a provider for a selected tool. Nested spawning and
inherited extension discovery are currently unavailable under confinement.

The mapping behavior below applies to unconfined children and to admitted
runtime dependencies:

The `tools` allowlist selects the tools a child can call and the extensions
that supply them. Provider packages and user-selected runtime hooks can load
independently of this list. An isolated child launches as

```
pi -p --mode json --no-extensions -e <package backing a requested tool> ...
```

The default editable worker gets the Harness `apply_patch` adapter. An explicit
`process_list` request loads the bounded current-user inventory adapter. Each
can use an ordinary provider override. The default web tools load their
configured package. Both execution modes use the selected tools without an additional permission checkbox.

Two settings map tools and providers to extensions.

- `toolExtensions` — tool name → package(s) providing it. Built-ins (`read`,
  `bash`, `edit`, `write`) need no entry.
- `providerExtensions` — provider → auth package. Model auth is not tool-shaped:
  `xai/grok-4.5` needs `pi-xai-oauth` loaded whatever tools it was granted.

The built-in map loads `pi-ollama-cloud` for `ollama-cloud` models, so a role
resolved against that provider works without a manual entry. An entry for the
same provider replaces the built-in one, and an empty list disables it. A mapped
package that is not installed still fails the launch with the explicit
missing-extension error rather than starting without provider auth.

A required tool with no possible provider fails admission. If an extension
could supply the name, the worker checks the active registration during
startup. Both failures identify the missing tool.

`clean:true` skips tool, provider and default extension mappings. Harness still
installs its required worker controls.
For unconfined children, `allow_nested:true` loads this package into the child;
without it, nested spawning is unavailable. Confined children disable nesting
regardless of this flag until a verified adapter exists.

`inheritExtensions: true` in `config.json` restores the old load-everything
behavior. It is **operator-only** — no spawn parameter can reach it, so the child
model cannot widen its own runtime. It also re-exposes the failure below.

### Default runtime extensions

For middleware such as a request queue, add `defaultExtensions` under
`piBetterHarness.subagents` in your personal `<agent-dir>/settings.json`.
For example, with `pi-llm-queue` already installed in the user profile:

```json
{
  "piBetterHarness": {
    "subagents": { "defaultExtensions": ["npm:pi-llm-queue"] }
  }
}
```

Use one string, an array, or `null` to clear the list. The default is `[]`.
Project settings, role definitions, legacy settings migration and spawn arguments
cannot add defaults. New isolated workers load these extensions, including
workers with the Subagents sandbox enabled. Clean launches, Supervisor
investigations and `inheritExtensions` skip this list. Inherited discovery can
still load the same package independently. Saved sessions keep their original
list and recheck its sources on continuation. Start a new session to use a
changed list.

Use `npm:<name>` for an installed package under `<agent-dir>/npm/node_modules`,
or the absolute path to an extension file or package. Packages must list their
entry files explicitly in `pi.extensions`. Use a file path for a single hook.
Package-relative dependencies and requirement files must stay inside their
declaring package. Missing or untrusted sources block launch. Outside the Pi
profile, temporary paths are refused. Project code requires a trusted foreground
project and is always refused for sandboxed workers.

On Linux, a group-writable file must belong to the current user and their
private primary group. Harness checks that local account records list no
other members and that the group and user have the same name. When the
account source is ambiguous, remove group write access with `chmod g-w`.
World-writable files are always refused. On Windows, use a full path on a
local drive, such as `C:\\Users\\me\\hooks\\queue.js` in JSON. Shared network
paths and junctions are unsupported. Other users may read the extension but
must not be able to modify it. Windows does not support task confinement.

Choose only code you trust. The launch host can run `pi.childRequirements`
before the worker starts. Pi runs extension hooks as trusted runtime code.
Loading a default extension does not add its tools to the sandbox policy.
Select any tools separately and keep their provider mappings in place.

### Why: a subagent that loads everything can die mid-turn reporting success

Loading every installed package means inheriting their startup side effects. A
package that replaces builtin `bash` with a `detached` + `unref()` spawn breaks
`pi -p`: on a parallel `bash` + `read` batch the in-process `read` finishes, the
unref'd `bash` doesn't hold the event loop, Node drains, and the child **exits 0
mid-turn** — no `tool_execution_end`, no `agent_end`. Historically, exit 0 was
indistinguishable from a clean finish, so all 17 observed mid-turn exits were
reported as ✓ completed. Finalization now requires terminal agent evidence and
no unmatched tool starts. Lifecycle validation classifies runs as `complete`,
`incomplete_no_terminal_event`, `incomplete_open_tools`, `failed_exit`,
`failed_model_error`, or `killed`; incoherent exit-0 streams are recorded as
failed with named lifecycle diagnostics on `subagent_result` and attention
wording on completion callbacks.

A stream whose **last** model request failed - and that no later assistant turn
superseded - is recorded as `failed_model_error`, never `complete`. Pi ends the
loop normally after a provider error, so such a child exits 0 with a terminal
event and used to look like a finished run that had simply produced very little
text. The result now reports the failure and repeats the provider error verbatim
(for example a virtual model that could not route: `Model router: no eligible
Flash model is available.`). An earlier failure that auto-retry recovered does
not fail the run.

A tool allowlist alone cannot fix this. `--tools` restricts what the model may
*call*; the package already overrode builtin `bash` at startup, so the `bash` in
your allowlist **is** the broken one. Measured with the default 6 tools:

| runtime | tool starts / ends | terminal event |
|---|---|---|
| all extensions loaded | 2 / 1 | none — exits 0 mid-turn |
| `--no-extensions -e <web-tools>` | 3 / 3 | `agent_settled`, `web_fetch` OK |

A package *denylist* isn't expressible either: pi has only `-e <path>` (add one)
and `--no-extensions` (all off) — there is no "load all except X" flag. Naming
what you want is the only mechanism that excludes anything, and it excludes
future offenders too, with no name to keep updated.

### Known incompatibility: `pi-patty-bg-tasks`

**`pi-patty-bg-tasks` (tested at 1.1.6) is incompatible with subagents and must
not be loaded into a child.** It is the package that produced the failure above:
it replaces builtin `bash` and spawns `detached` + `proc.unref()`
(`src/spawn.ts`), which in print mode drains the event loop mid-turn. Bisected
against all 18 installed packages — alone it reproduces; every other package
alone is fine.

The default configuration already excludes it, structurally, because it backs no
requested tool. You only re-expose it by setting `inheritExtensions: true`, or by
mapping a tool to it in `toolExtensions`. Don't.

A proper fix belongs upstream — preserve builtin `bash` semantics when overriding
it, keep foreground subprocesses referenced until the tool promise settles, and
put genuinely detached work behind a separate background-task tool.

## Status & cost tracking

Driven by the child's `--mode json` usage events:

- **Live widget** above the editor while any subagent runs — a spinner per run
  with elapsed time, the current tool, and running token/cost spend, ticking once
  a second. It clears itself when the last run finishes. (TUI/RPC only; silent in
  `-p`/print mode.)
- **On demand** — `subagent_list`, `subagent_output`, and `subagent_result` are
  bounded current-session pages (see `docs/issue-312-output.md`). They omit
  ordered tool-name sequences and default token/cost lines. Pass
  `include: ["cost"]` to `subagent_output` or `subagent_result` for one spend
  line (`spend: 1.2k tok (↑400 ↓800) · $0.0034`) and `include: ["tools"]` for
  one tool-call line (`tools: 7 calls · distinct: bash, read, edit`). The human
  toast may still include elapsed + spend; the model-facing callback does not.
- **Folded result display.** In interactive TUI sessions, `subagent_result`
  renders a compact preview by default so long child answers do not flood the
  transcript. Clicking the tool row, or using the row expand action, shows the
  full bounded result. This is a display concern only: the tool still returns
  the complete bounded `content` payload to the model.

Spend is summed from each finalized assistant turn's `usage` (so multi-turn
tool-using runs total correctly), and cost comes straight from the model's
reported per-request cost.

## Subagent navigator (TUI)

In an interactive TUI session, a **subagent navigator** lets you inspect and
organize runs without asking the model to call a tool. The running-subagents
widget can be focused from an empty input line for quick actions; detail output
opens in the overlay. Print/RPC modes do not install the navigator; tool access
is unchanged in every mode.

### Open

- With the editor **empty** and at least one non-dismissed current-parent run
  still running, press `←` to focus the main-window subagent list above the
  input line.
- If the editor contains text, `←` keeps normal cursor-left behavior.
- The work list shows a navigation hint while running work is visible. The
  subagent navigator does not write to the status bar.
- While the main-window list is focused, the title hint changes to
  `Enter to view · x to stop`; the selected row is marked with `›`. Press
  `↓` from the bottom row to return to the input line.
- The Subagents lane pins a `main` row above child runs. It shows the
  foreground model, effort, active tool, context tokens, elapsed time, and
  delegation mode. Enter opens its detail sheet. `m` cycles the session mode.
  `ctrl+s` saves that mode as the config default. `x` still stops
  a child run; it never stops main.
- `↑` moves to the previous row when multiple running rows are shown. `↓`
  moves toward the input line, returning to normal input from the bottom row.
- `Enter` opens the selected run's live detail view. `x` stops the selected
  running run using shared `subagent_stop` semantics and dismisses it from the
  navigator.

### Detail view

- Detail uses the same command-sheet treatment, with section rules for the
  inspector groups and command bars at the top and bottom of the view.
- Tool-call log rows wrap within the detail width instead of truncating. Source
  row boundaries and indentation are retained, with long paths and JSON values
  preferring delimiter breaks before a hard wrap. Header and metadata geometry
  is unchanged.
- Shows status (colorized), model/effort, elapsed, tools, spend, and parsed
  output, plus sectioned health: process identity/liveness, activity,
  compaction, active tool, model call/error, last log write, thresholds, and
  callback notification timestamps. Compaction, active tool, and model state
  are separate sections. The view refreshes about once per second while open.
- The transcript shows up to the latest 25 rows by default; `l` switches
  between 25 and 10 rows. The row count is a cap, not a guarantee: the metadata
  lines (provider, id, model, elapsed, tools, spend, pid, pgid) always stay
  visible, and on a short terminal the transcript shows only as many of its
  newest rows as fit below them. `subagent_result` and `subagent_output` page
  sizes are unaffected.
- Detail opened from the main-window list closes back to the main page; the
  main-window selection remains on the viewed run when it is still visible.
- `x` arms Stop for a running run, or Dismiss for a terminal run.
- `esc` closes the detail view and returns to the main page.

### Two-press `x` stop/dismiss

- First `x` on the selected (list) or viewed (detail) run arms the action for three
  seconds and shows a hint in the navigator: `x again to stop <name>` while running, or
  `x again to dismiss <name>` when terminal.
- Second `x` within the window, on the **same** run, acts:
  - **Running** — stop the process group (shared `subagent_stop` semantics),
    mark killed, then dismiss from the navigator.
  - **Terminal** — dismiss only; terminal status is not rewritten.
- Changing selection, leaving the view, closing the overlay, arming timeout,
  reload, and session teardown all disarm close and clear the confirm hint.

### Dismissal is navigator-only

Dismissed runs leave the navigator list. Logs, prompt, session
data, metadata, and id-based tool access stay intact. `subagent_list`,
`subagent_output`, `subagent_result`, and `subagent_stop` still resolve dismissed
run ids. Dismissal survives `/reload` as dismissed in the navigator.

### Reload and teardown

`/reload` and session restart reinstall the empty-editor wrapper without stacking
duplicate handlers and clear any leftover overlay timers or close-confirm
state. Session shutdown disposes open navigator timers.

## Design notes

- Temporary run evidence lives outside any repo under `$TMPDIR/pi-better-subagents/`
  (`runs/<id>/` holds `output.log`, `prompt.md`, and `meta.json`). Native child
  sessions and compact completed-attempt recipes persist under the Pi agent
  directory in `subagents/sessions` and `subagents/attempts`. Event-log cleanup
  does not remove the saved conversation or recipe. Existing legacy recipes keep
  their original session paths.
- The child runs `--mode json`; `subagent_result` / `subagent_output` **parse**
  the event stream and return just the bounded final answer (no tool-name history).
  Non-JSON banner/warning lines fail to parse and are dropped, so the result is
  clean. The prompt is passed as a **positional argument**, never `@file` — some
  models refuse an @-attached file as untrusted content.
- The child gets **only** the explicit prompt — no silent parent-context bleed.
- `--approve` is **off by default** (headless runs can't prompt for trust).


## Parent-process scoping

The live widget, concurrency cap, and supervision ticker track this Pi process's runs. `subagent_list` searches the current folder and its descendants across foreground sessions; `all:true` searches globally. Rows show the attempt id and the native `session_id`, so a listed conversation can be continued explicitly. Results are newest first, with 10 rows / 1 KiB by default. Use `limit` (max 100), `max_bytes` (max 4 KiB), and `status` filters as needed. Cursors are bound to the local folder or global scope and cannot be replayed from a different folder. Id-based `subagent_result` and `subagent_output` keep their current-session scope; use `all:true` to read another session's run evidence. Unknown ownership remains an explicit gap for those evidence tools. Saved conversation discovery and continuation do not require the original foreground session to exist.

## Abandoned launch records

A launch creates and claims its run directory, writes `prompt.md`, and prepares
the sandbox `control/` dir before the child starts and `meta.json` is committed. When that
preparation fails — or Pi dies inside that window — only those artifacts remain:
no metadata (nothing was committed) and no `output.log` (the log is created at
spawn and removed when the spawn itself fails). A launch failure now removes
them, so this state cannot be created anew.

A directory in that state that is left by an older version or a crashed process
is an **abandoned launch record**, not a run. It has no owner, status, log or
result, and can never gain any, so `subagent_list` reports it separately as not
run evidence and does not count it:

```text
1 abandoned launch record(s), not run evidence and not counted: the launch
stopped before any child started (prompt written, no metadata, no log): sa_…
Cleanup reclaims them after 1 hour; remove one now with subagent_stop <id>.
```

Every launch's hygiene pass (`runDailyCleanupOnce`, alongside the daily and size
sweeps) reclaims abandoned launch records older than one hour, or immediately
with `subagent_stop <id>`. Only the attempt's own run directory, its per-run
session directory, and a clone workspace it owned are removed.

Cleanup never deletes a live attempt. A launch claims its run directory
(`.launch-attempt.json`: pid + process start identity) before it prepares
anything, and removes the claim when `meta.json` becomes the record. A record
whose claim is owned by a live process is not debris at any age, and the purge
re-classifies under the same per-run metadata lock a launch publishes under, so a
launch that commits metadata while a purge waits is preserved. In that case
`subagent_stop` reports `Preserved …` and removes nothing:

```text
Preserved sa_…: a concurrent launch published this run (running), so nothing
was removed. Call subagent_stop again to stop the run.
```

A directory that has a log is deliberately **not** treated as debris either: a
child may have started and its output is real evidence, so it stays an explicit
unreadable-record gap until normal retention reclaims it.

## Supervision health (`orphaned` / `lost`)

While a current-parent run is `running` or `orphaned`, a periodic health tick
reconciles process-group evidence only (see `docs/adr/0002-process-group-only-subagent-health.md`):

- **`orphaned`** — direct supervision of the child is broken, but related
  process-group work may still be alive. Non-terminal and non-final; operationally
  unhealthy immediately. The coordinator (when `callback:true`) gets one durable
  ATTENTION follow-up naming `subagent_result` / `subagent_output` / `subagent_stop`
  so it can inspect artifacts and decide whether to wait, stop, or retry. Human
  `ui.notify` still fires when `callback:false`.
- **`lost`** — no related process remains and no coherent terminal completion was
  observed. Terminal with unknown outcome (not the same as `failed`). Same one-shot
  ATTENTION follow-up + diagnostic `subagent_result` path with best-available
  artifacts.

Orphaned/lost callbacks use the same non-interrupting
`{ deliverAs: "followUp", triggerTurn: true }` mechanics, but bypass the ordinary
completion accumulation window and retain distinct ATTENTION wording. Per-status
markers on `meta.json` (`orphanedCallbackSentAt` / `lostCallbackSentAt`) are written
only after a successful handoff and dedupe across reloads and repeated health ticks.
Persisted unmarked orphaned/lost states are recovered on the health ticker after
`/reload` even when process evidence does not produce a fresh transition.

Ordinary completion batching does not depend on Pi's `followUpMode`: events
stay in the harness until availability rather than becoming separate queued
follow-ups during the foreground run. Urgent health/failure alerts retain their
existing immediate follow-up behavior. This extension does not change Pi core
or Pi's default follow-up mode.

### Surfacing health (tools + passive widget)

Multi-dimensional observations (`stale`, long tool, compacting / long compaction,
model error/retry, plus process `orphaned` / `lost`) are computed from durable
status + child-event evidence and surfaced on existing paths without a parallel
health model:

- **`subagent_list`** — durable `orphaned` / `lost` status brackets; degraded
  compact facts only when actionable. Healthy/quiet rows stay on the compact format.
- **`subagent_output` / `subagent_result`** — `[health: …]` diagnostics for
  orphaned, lost, and degraded running runs; #65 orphaned/lost result bodies kept.
- **Passive live widget** — healthy/quiet unchanged; degraded (and orphaned) may
  show a short suffix. Still `setWidget` only — never focusable.
- **Navigator** — lifecycle status and operational health facts remain visible;
  child tool/model incident summaries and history are omitted from rows and detail
  chrome. Tool labels show just their name (for example, `bash`). The original
  transcript, including error results, and transcript-read diagnostics remain available.
- **`callback:false`** suppresses coordinator follow-up only; human `ui.notify` and
  TUI/passive visibility remain.

## Install

Linux sandboxing requires the system `bubblewrap` package. Install it before
launching sandboxed children:

```bash
# Debian/Ubuntu
sudo apt-get install bubblewrap
# Fedora/RHEL
sudo dnf install bubblewrap
# Arch Linux
sudo pacman -S bubblewrap
```

When `bwrap` is absent, explicit sandbox requests and enabled human profiles
fail with an installation hint. Unconfined launches need no backend. Once
`bwrap` is selected, a launch failure fails closed rather than retrying the child
without confinement.

Symlink the project into pi's auto-discovered extensions dir:

```bash
ln -sfn "$PWD" ~/.pi/agent/extensions/pi-better-subagents
```

Then `/reload` (or restart pi). It appears as `pi-better-subagents`.

> Do **not** add it to `settings.json`'s `extensions` array — a live pi session
> rewrites that file on its own saves and drops hand-added entries. Auto-discovery
> via the symlink is stable. Quick throwaway test without installing:
> `pi -e ./index.ts`.

## Tests

Unit tests (`node --test tests/*.test.mjs`) cover the pure logic — widget
rendering, completion delivery, and extension resolution.

Real integration smoke tests live in [`tests/`](tests/) — a subagent using
`web_fetch`, one driving `gh`, env inheritance through the sandbox, and headless
isolation surviving a parallel `bash` + `read` batch. See
[`tests/README.md`](tests/README.md).

## Roadmap

Tracked in [issues](https://github.com/1aboveio/pi-better-subagents/issues).
Near-term:

- Guarantee subagent autonomy — verify/deny any child→parent supervision
  back-channel so a child can never block on the parent ([#1](https://github.com/1aboveio/pi-better-subagents/issues/1)).
- Make `callback:true` a lightweight trigger instead of embedding the full result
  twice ([#2](https://github.com/1aboveio/pi-better-subagents/issues/2)) — **done**.
- Named agent-definition files (per-agent system prompt + tool allowlist) and
  chain/parallel orchestration.
# Historical Waits

`/subagents history` lists retained waits from other sessions in this workspace.
Each entry identifies its originating session and offers inspection or explicit
cancellation. Inspection does not adopt the assignment, acknowledge its evidence,
or start a continuation. Cancellation confirms the durable result; it does not
claim that an uncertain writer has stopped. Failures leave the wait available
for inspection and retry.

`/subagents history dismiss` durably dismisses the current historical-attention
notice without changing any wait or evidence. A changed wait generation, phase,
publication or attention reason can produce a new notice. Ordinary task navigation
remains scoped to the active session.

