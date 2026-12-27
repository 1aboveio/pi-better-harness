# pi-better-background-tasks

`pi-better-background-tasks` is a Pi extension for durable background shell tasks, watchers, logs, and status inspection.

For the decisions governing execution, progress, waits, and notifications, see the [Background task policy (ADR 0028)](https://github.com/1aboveio/pi-better-harness/blob/main/docs/adr/0028-background-task-policy.md).

## Quick Answer

Use `pi-better-background-tasks` when a command should keep running while the foreground Pi session stays free. It is best for dev servers, long scripts, queue watchers, deploy checks, log tails, and other command-driven work.

## Execution Modes

In the bundled Harness, open `/harness-settings` and choose **Runtime → Background Tasks override**. Standalone installs use `piBetterHarness.backgroundTasks.executionMode` in the Pi agent's `settings.json`. **Inherit** uses `piBetterHarness.runtime.executionMode`, which defaults to **Auto**. Explicit component overrides, including **Auto**, take precedence.

- **Managed** supervises work through Pi Better Server. It supports recovery across foreground restarts, durable waits, `watch_delivery`, and assignment continuation.
- **Direct** runs ordinary spawns, batches, and watches asynchronously in the live foreground. Keep Pi open for callbacks and inspect the terminal status or log. Reload, session replacement, and graceful quit attempt to clean up owned work and release foreground evidence. Unverified cleanup is reported with its available evidence path. A forced exit can lose evidence or leave work running.
- **Auto** prefers Managed at process startup. Local tasks can use Direct after a classified infrastructure failure and successful shared-state and Direct launch checks. A policy refusal, cancellation, an uncertain receipt, or partial admission rules out fallback. Start a new Pi process to apply mode changes. Use the original task ID for inspection or cancellation. The receipt identifies the backend, owner and capabilities.

Sandbox permissions apply in both backends. A structured SSH task can keep its own remote tmux session. The SSH option `remote.session=direct` selects a weaker-stop remote adapter independently of the Background Tasks execution mode.

## Runtime Status

Run `pi-background-runtime-status` to inspect the manifest-pinned local server and
print its canonical agent root, build, Node version, instance and capabilities as JSON.
This command does not create a hosted Pi session or require Harness.
The package pins its `pi-better-server` dependency and verifies the shared runtime archive against its own manifest.
Add `--start` to explicitly start it. A cold start installs a verified private Node 24 and locked server dependencies.
Local runtime downloads use your [npm mirror settings](https://github.com/1aboveio/pi-better-harness/tree/main/packages/pi-better-server#npm-mirrors), including registry credentials scoped to HTTPS paths, custom CAs and proxies. Use environment, user or global settings. The installer ignores project `.npmrc` files. Node downloads are separate.
Set `PI_OFFLINE=1` to require the cached runtime without downloads.
`PI_CODING_AGENT_DIR` selects the agent root; `PI_SERVER_DIR` selects the initial
transport directory. Later calls for the same canonical root reuse the registered
transport, including calls from Subagents or another package installation.
An incompatible or unhealthy live owner is an error, not a reason to replace it.
The API is `runtime-client/src/runtime/client.mjs`, exporting `ensureRuntime`.

## Screenshots

<p><img src="https://raw.githubusercontent.com/1aboveio/pi-better-harness/main/docs/images/package-gallery/pi-better-background-tasks.png" alt="pi-better-background-tasks rendered in Pi" width="49%" /><img src="https://raw.githubusercontent.com/1aboveio/pi-better-harness/main/docs/images/package-gallery/overview/pi-better-background-tasks.png" alt="pi-better-background-tasks package overview" width="49%" /></p>

## Core Features

- Start long-running commands without blocking the current turn.
- Watch commands until success, failure, or timeout.
- Recover Managed task metadata and logs across reloads.
- Retain completed Managed task artifacts for seven days, then remove them during rate-limited maintenance.
- Show active work in Pi's background-work navigator.
- Report quiet work and suspected stalls separately from task lifecycle.
- Confine local task writes to the project directory when `pi-better-sandbox` is enabled.

## Write Sandbox

When [`pi-better-sandbox`](https://github.com/1aboveio/pi-better-harness/tree/main/packages/pi-better-sandbox#readme)
is installed, local tasks follow the independent **Background tasks** column in
`/harness-settings sandbox`. Its Sandbox switch starts Off for fresh settings. When enabled,
commands run under macOS Seatbelt or Linux Bubblewrap with that column's project,
outside-project, credential-file, command and network permissions. Protected
paths remain denied. Run applications is the master execution switch. With it
On and Shell scripts Off, direct launches using `shell:false` and `argv` are
allowed; shell commands and explicit shell-interpreter launches, including
aliases, are refused. Applications may still invoke scripts or shells internally.

Command time limit caps each actual process or watch check, not the whole watch
duration. A smaller requested timeout wins; omitting or increasing it cannot
bypass the policy cap. Cleanup covers ordinary process-group descendants, not
deliberately daemonized processes. Shell scripts defaults On and the limit defaults
to No limit, including for legacy settings.

The policy is captured once at launch. Later settings changes affect only new
tasks. An existing process, including a watcher resumed in a later Pi session,
keeps its launch policy. `/harness-settings sandbox on|off` and `/harness-settings sandbox default on|off` now
change Main only; use the Background tasks column to change new task launches.
Older settings migrate by copying Main's values into Background tasks once.

If the Background policy is `unavailable` or `failed`, launch is refused rather
than retried unconfined. Turning its Sandbox switch Off deliberately permits
unconfined local launches.

With Background tasks' Outside project = Write, the task can write across home
and temp but can remove files outside the project only in temp, hidden home
directories, and worktree folders (see
[pi-better-sandbox](https://github.com/1aboveio/pi-better-harness/tree/main/packages/pi-better-sandbox#readme)).
On macOS, Outside project = Write or Write & delete starts an APFS local snapshot
(`tmutil localsnapshot`) as a recovery aid. A failed snapshot is noted in the log
and never blocks execution.

Structured SSH cannot apply local file and credential permissions remotely, so
an enabled permission-aware Background profile refuses those launches. When
unconfined, SSH retains its documented remote behavior; local policy never
establishes remote confinement. Without the sandbox extension, local tasks
retain their historical unconfined behavior.

Pi's own process, provider transport, `pi.exec` calls, and unrelated runtime
extensions remain outside the task boundary. Installing the harness does not
activate Main or Background confinement by default.

## Remote SSH

### Managed SSH connections

With `pi-better-ssh` installed, each managed SSH connection has one Background Tasks row. It shows the requested target and connection status. The hostname and account appear after you confirm them for a diagnostic. Use a target alias with `ProxyJump` for an authorized bastion route. Shared menus are unsupported.

When Pi is idle, press **Left** in an empty editor and select the SSH row. Press **Enter** to view the same terminal live in read-only mode. Press **Esc** to return to Pi without disconnecting. Press **x** twice on the row to disconnect. If SSH exits, the row changes to **closed** automatically. Login and terminal output stay in the local terminal.


### Run work over an existing login

Pass the ID from `ssh_session open` to `bg_task_spawn` in the same Pi session and workspace. This also works after signing in with a password or MFA. Leave out `remote.workdir` to start in the fresh SSH channel's default directory. The interactive terminal's `cd` and exported variables do not carry over.

```json
{"ssh":{"session_id":"<connection-id>"},"command":"./build.sh","remote":{"workdir":"/srv/app"}}
```

The task ID confirms admission. Check status for remote startup. Each job runs once in its own remote tmux session (tmux 3.2 or later). Log reads use the remote `base64` utility to preserve UTF-8 characters across chunks. You can run `remote_bash` on the same connection while it runs. For a repeatable check, `bg_task_watch` uses a short channel per check and needs no remote tmux.

```json
{"ssh":{"session_id":"<connection-id>"},"command":"test -f ready","success_when":{"type":"exit_code","equals":0}}
```

Use `session_id` alone inside `ssh`. The active profile is ignored. These jobs require both Main and Background tasks confinement to be off. Submit session-based batches separately from local and host-based work. `remote.session=direct` is unavailable for session-based jobs.

If the connection closes or Pi reloads, the remote job can continue. Pi pauses observation and retains the local log. Open a new connection to the same target in the original Pi session and workspace, then call `bg_task` with the original task ID and the new connection ID.

```json
{"action":"rebind","id":"<task-id>","ssh":{"session_id":"<new-connection-id>"}}
```

Pi checks the hostname and account and verifies the original job before resuming from the saved log offset. It never repeats a launch or replays missed watch checks. A stop or deadline while offline cannot guarantee termination. Pi checks for a recorded exit before stopping a verified live job. Stopping a watch only ends its checks.

### Host-based remote commands and watches

For short synchronous remote commands that should return output in the current
turn, install `pi-better-ssh` and use `remote_bash`. Use background tasks for
long-running or durable remote jobs and asynchronous health watches.

Prefer structured `ssh` fields over hand-written `ssh` command lines. A remote
spawn uses a durable tmux session by default, while a remote watch opens one
direct SSH poll per interval and does not require tmux. The package keeps the
same local metadata, logs, terminal statuses, callbacks, and `/reload` recovery
for both.

```json
{
  "name": "remote build",
  "command": "npm run build",
  "ssh": { "host": "build.example", "user": "deploy" },
  "remote": { "workdir": "/srv/app" },
  "timeout_seconds": 1800
}
```

Tmux-backed spawn can install tmux non-interactively when the remote host allows
it and fails closed with copy-pasteable setup guidance when it cannot. Set
`remote.session=direct` only as an explicit escape hatch for short jobs: stop or
timeout can terminate the local SSH client but the remote process may still be
running. See the detailed usage notes for bootstrap policy, watch conditions,
timeouts, and v1 non-goals.

## Reloads and session switches

Host-based SSH and legacy tasks belong to the Pi session that started them. After `/reload`,
that session resumes polling watches and collecting remote tmux output. The
runtime checks delivery receipts and recovers pending callbacks. For supervised
local tasks (`bgs_`), see [Observed operations and waits](#observed-operations-and-waits).

After `/new`, `/resume`, fork, or switching to another session, the previous
session's tasks keep running but are paused from Pi's side: watches do not poll,
remote tmux output is not collected, and `timeout_seconds` deadlines are not
enforced until that session is active again. An overdue deadline is enforced as
soon as the session resumes, so a timeout can land late but is never skipped.
While the same Pi process stays open, a local process that exits in the meantime
is recorded as finished, and its callback is delivered when its session resumes.
If you quit Pi first, nothing records that exit: when the session is resumed in a
new Pi process, a task whose process is gone is marked lost.

## Progress And Suspected Stalls

Supervised local tasks (`bgs_`) can notify their owning session while a wait
is pending. The alert includes available output and the state of the other wait
dependencies. The wait delivers its completion once all dependencies finish.
The server recovers a pending alert on the owning branch after a reconnect and
checks the runner for fresh progress before delivery. [Background task policy](../../docs/adr/0028-background-task-policy.md)

A task can remain `running` without recent progress evidence. Compact status and
navigator use the same observation. Supervised processes record the time of new output, including bytes beyond the
log retention limit. SSH and legacy processes use recorded progress and the log's
modification time. A watch advances only when a poll observes a changed
outcome: running a poll, appending its result to the watch log, or polling on
schedule is activity, not progress. Before any progress, the task's launch time
anchors the silence duration. This does not measure CPU activity, network waits,
or useful application work.

At 60 seconds without observed progress, work is `quiet`. At 5 minutes, it has a
`suspected stall`. Both thresholds are inclusive. Set `PI_BETTER_STALL_QUIET_MS`
and `PI_BETTER_STALL_MS` to positive millisecond durations to override them.
Compact status shows the last observed time, silence duration, and a warning:
silence alone does not prove the task is hung. Terminal tasks are not reported as
suspected stalls. New process output or a changed watch outcome refreshes the
observation, so a watch that keeps reporting the same thing becomes quiet and
then a suspected stall while it keeps polling on schedule.

A watch's outcome is compared by content, not by when it ran. JSON stdout is
compared with sorted keys and without insignificant whitespace, terminal control
sequences and carriage-return redraws are ignored, and the poll's start time, end
time, duration, and check count are never compared. Exit status, signal, error,
stdout, and stderr content are compared. A watch whose output carries its own
changing timestamps or elapsed durations will therefore read as progress: project
the fields that matter into stdout JSON (for example with `jq`) instead of
printing a whole status page. The comparison is stored with the task, so it
survives `/reload` and session resume; a watch restored from an older record
adopts a comparison without resetting its silence, so reloads cannot hide a
stationary watch.

A status cursor changes when the observation crosses either threshold, even if
metadata and log bytes have not changed. Within the same observation state,
unchanged status still shows the current silence duration. A suspected stall
records an observation, not a process failure. After the existing 60-second
attention grace, callback-enabled tasks wake the parent once per silent spell.
New progress closes the observation and a later spell can notify again. Quiet
work does not alert, `callback:false` suppresses notification, and no silence
threshold stops a task or changes its lifecycle. For supervised tasks the server
schedules the next silence threshold, including during an in-flight watch poll.
A supervised watch launched by an older runner lacks the progress checkpoint
needed to classify silence. Its next launch uses the new runner. Reload restores
monitoring and persisted delivery receipts. Log-retention writes
are excluded from task progress.

## Launch Policy And Diagnostics

`/harness-settings sandbox` has an independent **Background tasks** column. New tasks capture
that column at launch; subsequent changes do not alter an existing process or
its future watch polls. Older saved settings copy Main into Background tasks
once so the migration preserves behavior. Older sandbox publishers without the
Background field retain their Main-policy behavior. A restrictive application
policy rejects an incompatible older background consumer instead of silently
dropping the restriction.

Launch and status show `confined`, `unconfined`, or `unknown`, plus the backend
when known and the policy source. `verbose:true` includes the persisted policy
summary. Restored tasks without recorded launch evidence report `unknown`;
missing profile files or current process-tool denials are not confinement proof.
Remote execution also reports unknown remote confinement.

Use `bg_task_status` with `diagnostics:true` (or either wrapper's `status`
action) for a bounded, current process snapshot. An enabled Background tasks
profile must permit **Process access: Read**. A disabled profile's retained
setting does not deny access. The adapter is unavailable under Main confinement.
The result checks the recorded PID and start identity, then reports process
state, accumulated CPU time, and available wait evidence. It never reads command
arguments or environment values and never probes a remote host or descendants.
A snapshot cannot establish useful work or a hang. Watch poll PIDs are not
retained, so their activity evidence is explicitly unavailable.

The process-activity adapter is unavailable under Main confinement; it never
retries `ps` unconfined. Unsupported systems, absent launch identities, reused
PIDs, and blocked diagnostics each receive a separate explanation. Diagnostics
permissions do not change or describe the task's launch-time confinement.

## Watch conditions

JSON conditions require a root-prefixed path, such as `$.status` or
`$.terminalFailure`; bare keys such as `status` are rejected before the command
starts. For a command that emits `{"status":"FAILURE","terminalFailure":true}`,
use:

```json
{
  "success_when": { "type": "json_path_equals", "path": "$.status", "value": "SUCCESS" },
  "failure_when": { "type": "json_path_equals", "path": "$.terminalFailure", "value": true }
}
```

Persisted watchers with unsupported paths fail explicitly on their next poll.
Missing JSON fields or invalid JSON output remain retryable; task status shows
the condition evaluation error until a subsequent poll recovers. Keep a finite
timeout to bound watches whose output never becomes evaluable.

### Writing a watch check

A check that swallows its own errors reports "still pending" forever. Keep
failures visible:

- Do not end the check with `exit 0` or `|| true`. A check that exits non-zero
  is recorded as a failure and escalates to the parent session.
- Map an unknown or unparseable state to failure (a non-zero exit), not to
  pending.
- Prefer structured output parsed with `jq -e` over hand-written format
  strings. `jq -e` exits non-zero when the field is missing, so a broken query
  shows up at once.

For example, a Cloud Run job execution:

```sh
status=$(gcloud run jobs executions describe "$EXECUTION" --region="$REGION" --format=json \
  | jq -er '.status.conditions[] | select(.type == "Completed") | .status') || exit 2
case "$status" in
  True) echo TERMINAL_SUCCESS ;;
  False) echo TERMINAL_FAILURE ;;
  Unknown) echo STILL_RUNNING ;;
  *) echo "unexpected Completed status: $status" >&2; exit 2 ;;
esac
```

with `success_when: {type: "stdout_contains", value: "TERMINAL_SUCCESS"}` and
`failure_when: {type: "stdout_contains", value: "TERMINAL_FAILURE"}`.

`bg_task_watch` (and `bg_task` with `action: "watch"`) waits up to 15 seconds
for the first check and puts its exit code, the newest few lines of stderr and
of stdout in the tool result, so a broken check is visible at launch. When the
result is short on room, stdout is cut first. If the first check is still
running after 15 seconds, or you press Esc during the wait, the result says so
at once and the watch continues.

A running watch also guards against a blind check. When 3 checks in a row exit
0, write to stderr, and match neither `success_when` nor `failure_when`, the
watch records one incident that needs action, with the latest stderr line, and
wakes the parent session once. The watch keeps running. A later check with
empty stderr recovers the incident whatever its exit code (a non-zero or
failed check is then recorded as its own incident), and so does a check that
matches a condition. A non-zero check that writes stderr restarts the count but
leaves the incident open. A clean pending check (exit 0, no stderr) never
counts.

Some tools write to stderr on success (`gcloud … list` prints "Listed 0
items.", and kubectl and npm print warnings), which can raise a false alarm.
If the stderr is expected, redirect it (`2>/dev/null`) or set
`blind_checks: 0`. Set `blind_checks` to another number to change the count.

## Batches

`bg_task_spawn_batch` starts 1 to 100 independent background tasks at once and
returns immediately with a `batchId`, one task id per launched job, and any job
that was refused. Every job is an ordinary background task with its own process,
log, and metadata; the batch only groups them.

```json
{
  "batchName": "local builds",
  "shared": { "cwd": "/repo", "env": { "CI": "1" } },
  "jobs": [
    { "name": "api", "command": "npm run build" },
    { "name": "web", "command": "npm run build:web" }
  ]
}
```

- `jobs` is required. `shared` applies launch options to every job and cannot
  carry `name`, `command`, `argv`, `batchId`, or `batchName`: those belong to a
  single job, and the launcher refuses a batch that puts one in `shared`.
- A job's own value wins over `shared`. An explicit `false`, `0`, or `null`
  overrides the shared value instead of inheriting it.
- The whole batch is preflighted before anything starts. One invalid job refuses
  the batch, so a partial launch never happens.
- Each launched task records `batchId` and `batchName` in its metadata, so a
  reloaded task still says which batch it came from.
- The result lists `launched` and `failed` with 1-based job positions, so a
  refused entry points at the job in the request. Stopping one task does not
  stop the others.
- Do not wait or poll for the batch. Inspect, log, or stop each task by its id,
  or watch one with `bg_task_watch`.

## Install

```sh
pi install npm:pi-better-background-tasks
```

Try it for one run:

```sh
pi -e npm:pi-better-background-tasks
```

## Observed operations and waits

Supervised local tasks use `bgs_` identifiers and a detached runner. The runner
keeps observing after the worker or Pi process exits. Status and logs recover
from durable evidence; an ambiguous launch becomes `lost` and is not relaunched.
SSH tasks and older `bg_` identifiers use the existing runtime.

The canonical local server owns result supervision for newly admitted local
tasks. Closing every frontend leaves the independent runner running. The server
imports matching terminal evidence, advances already-authorized waits, and keeps
notifications for their recorded recipients. Hosted sessions use the same root
supervisor rather than starting another discovery loop. A live or unverified
legacy owner blocks handoff; missing permission authority or execution evidence
is reported without starting a replacement command. This transfer does not
authorize a continuation, consume evidence, or start a parent model turn.

Stop and timeout evidence can contain `groupCleanup=unproven` when the command's
leader exits before cleanup can be verified. Descendants may remain running;
inspect that evidence before interpreting the result.

Call `wait_for_operations` with `task_ids` and an optional `continuation_note` to
register an all-settled wait. The parent remains responsive. A wait completion notification means
every dependency is terminal, including failed, cancelled, timed-out or lost
operations; it does not mean the command succeeded.

Read each operation's status or log, interpret its terminal revision, then call
`acknowledge_operation_result` with the wait identity, exact revisions, disposition
and interpretation note. The acknowledgement releases the wait's evidence pins.
Reading evidence or receiving a callback alone does not consume the wait.
`bg_task_wait_list` shows owned generations. `bg_task_wait_cancel` cancels a wait;
use `bg_task_stop` separately when the command itself should stop.

`watch_delivery` registers the installed stateful Mergify delivery watcher and its
wait. The watcher observes delivery; the model interprets its result. The tool
does not enqueue or merge a pull request.

With Subagents loaded, workers can use the guarded operation bridge and park
while waiting. Parking requires Pi SDK 1.0.0 or later. The worker saves its wait
result, exits cleanly and releases its capacity slot. The same conversation can
resume after settlement when its original parent session and branch are active
and current capacity, Goal, workflow and permission gates allow it. Restarting Pi
does not start an unattended model. Uncertain recovery stays held with a reason.

## Failure observations

Task lifecycle and failure evidence are reported separately. A watch can remain
`running` while a poll or condition evaluator has failed. Status, list, log, and
navigator views show unresolved observations before ordinary progress. A success
match cannot finish a watch while evaluation of its failure condition is broken;
a definite failure match still terminates it.

Observations live in `failures.jsonl` beside task metadata. Recovery requires a
successful evaluation of the same operation. Repeated failures are grouped, and
an explicitly configured nonzero success exit is treated as expected. Verbose
status includes observation details and the journal path. Corrupt or unreadable
evidence is reported as **observation incomplete**.

Pass `operation_id` and `expected_exit_codes` on `bg_task_spawn`, `bg_task_watch`,
or `bg_task` to declare intent before launch; a malformed declaration starts
nothing. An exit code in `expected_exit_codes` (distinct integers 1-255, such as
`[1]` for a no-match probe; a `0` is ignored) is recorded as an **Expected failure** that needs no
action; signals and timeouts never are. When a task with an `operation_id`
succeeds, earlier failed tasks with the same `operation_id`, kind, cwd, SSH
target, and owner (the same session id, or for sessionless tasks the same Pi
process) recover, so a retry with a changed command or timeout
closes the original incident. Observation gaps are never recovered this way, and
no command text is compared.

Task failures are labeled **Action required**; the shared labels also include
**Expected failure** and **Observation incomplete**. Unresolved running failures
become eligible for attention after 60 seconds; observation gaps are eligible
immediately. Each notification lists only the incidents it is delivering;
earlier ones are counted, not repeated. Terminal failures use the normal
completion notification. A delivery receipt is stored only after handoff;
notification delivery does not clear the failure. `callback:false` stays quiet
while all inspection surfaces retain the evidence. Journals follow the task's
existing retention and explicit-clear behavior.

Status, log, and list count and list only failures that need action (**Action
required** and **Observation incomplete**). Expected and closed failures are one
history count line with no incident cursor; pass `history: true` to
`bg_task_status` (or `action:status`) to page them. Incident rows are compact
(120-byte excerpt, evidence such as `output.log#poll=3`); the raw log keeps the
full evidence path.

## Chained commands and the step gate

A shell command that chains steps with `;` or newlines reports only its last
command's exit status. `ctest; write-summary` therefore reads as success when
`ctest` fails and the summary exits 0. That is ordinary shell behavior, and it
stays the default.

Pass `require_successful_steps: true` on `bg_task_spawn` (or `bg_task` with
`action:spawn`) to opt into a step gate:

```json
{ "command": "ctest --output-on-failure\nnpm run report", "require_successful_steps": true }
```

The gate is a bash `errexit` contract, not shell parsing: the command runs under
`set -e`, so its first unhandled failing step ends the task with that step's
exit code and the remaining steps do not run. That covers the same list, shell
functions and subshells, and it is why a summary command
after a failed `ctest` can no longer turn the task green. A failure the command
handles itself (`|| true`, `if`/`while`/`until` conditions, `!`, `&&`/`||`
lists) is not a gate failure, and neither is a failing process substitution
whose status bash discards. Status reports the real process exit with
`(step gate)` plus the failing step:

```text
exit=8 (step gate)
step gate: ctest --output-on-failure exited 8; the shell stopped at that step
```

A command that switches errexit off (`set +e`) keeps a different own exit; when
that exit is 0 the gate still fails the task with the failing step's code and
the status says so (`the shell's own exit was 0`).

The gate is refused (and the task is not started) with `shell:false`, whose
argv already reports the real exit code, and with structured `ssh`, whose
command runs under remote semantics the local gate cannot observe. It applies
to spawns, not to watch checks: a check is one polled command whose own exit
code is the outcome. Limits inherited from bash's own errexit rules: assignment
builtins such as `local` and `export` mask a command substitution's status.
Bash also clears errexit inside command substitutions by default, so
`x=$(false; echo summary)` can still succeed. A command that disables errexit
and clears the ERR trap can bypass the gate, and
`exec` replaces the shell before the gate can decide.

## When To Use

Use this package for shell commands that need logs, status, cancellation, or completion notifications across a Pi turn.

Do not use it for short commands where the foreground session should wait for the result directly; use `remote_bash` from `pi-better-ssh` instead.

## Compatibility

| Requirement | Support |
|-------------|---------|
| Pi | Required |
| Install method | `pi install npm:pi-better-background-tasks` |
| Managed background task execution | macOS and Linux on x64 or arm64. Windows x64 support starts with Background Tasks 0.21.16 for tasks that can run without kernel sandboxing. [Windows Server 2022 acceptance (#917)](https://github.com/1aboveio/pi-better-harness/issues/917) |
| Pi host and development runtime | Node.js 22.19.0 or newer, matching Pi |

## Update Or Remove

```sh
pi update npm:pi-better-background-tasks
pi remove npm:pi-better-background-tasks
```

## More Detail

- Repository: https://github.com/1aboveio/pi-better-harness
- Detailed notes: https://github.com/1aboveio/pi-better-harness/blob/main/packages/pi-better-background-tasks/docs/usage.md
- License: MITNC-1.0. See `LICENSE` in the npm package.
