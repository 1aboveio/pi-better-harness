# pi-better-background-tasks

Background commands and watches for [Pi](https://pi.dev). The extension lets an
agent start long-running commands or command-based watchers without blocking the
foreground turn. The Managed runtime keeps task evidence across reloads. The
Direct runtime keeps task evidence in its live foreground session.

The core is deliberately domain-neutral. GitHub, Cloud Build, Vercel, and
similar integrations should be thin presets on top of the generic watcher,
not special cases in the runtime.

## Tools

| Tool | Purpose |
| ---- | ------- |
| `bg_task_spawn` | Start a long-running process and return immediately. |
| `bg_task_watch` | Poll a command until success/failure/timeout. |
| `bg_task_list` | List tasks, newest first (1 KiB / 10 rows by default). Params: `status`, `limit` (max 100), `cursor` (a returned `nextCursor` pages on; a `statusCursor` asks for changes only), `max_bytes` (max 4 KiB), `all` (every session). |
| `bg_task_status` | Inspect one task (1 KiB compact summary). Params: `id`, `cursor` (a `statusCursor`; an `incidentCursor` to page incidents; a raw log `nextCursor` continues the raw log page; a verbose `nextCursor` continues verbose metadata), `max_bytes` (max 2 KiB; verbose up to 64 KiB), `verbose` (metadata JSON, environment omitted, paged when large), `all` (foreign session). |
| `bg_task_log` | Read a bounded, terminal-aware tail (10 rows / 1 KiB). Params: `id`, `lines` (`0` = raw pages), `raw`, `cursor` (a raw `nextCursor`), `max_bytes` (log max 4 KiB; raw 16 KiB default, 64 KiB max), `all`. |
| `bg_task_stop` | Cancel a watcher or terminate a process task owned by the current session. Params: `id`, `all` (stop another session's task, or one whose ownership cannot be verified). |
| `bg_task` | Action-based wrapper for `spawn`, `watch`, `list`, `status`, `log`, `stop`, `clear`. |
| `bg_status` | Small action wrapper for `list`, `status`, `log`, `stop`, `clear`. |

Output-control parameters are spelled the same across background tasks and
subagents: `max_bytes` and `lines`. The older spellings `maxBytes` and
`tail_lines` are deprecated aliases; both work, and the canonical name wins when
both are given.

`clear` dismisses terminal tasks so they no longer count as foreground
attention. It keeps metadata and logs on disk for explicit inspection. Without
`id` it dismisses every terminal task the current session owns (optionally
filtered by `status`) and never crosses sessions, even with `all:true`. With
`id` it dismisses that one terminal task.

### Session ownership for reads and mutations

Reads (`list`, `status`, `log`) and mutations (`stop`, `clear`) share one
ownership rule:

| Task | Read | Stop / clear by id | Bulk clear |
| ---- | ---- | ------------------ | ---------- |
| Owned by the current session | shown | allowed | dismissed |
| Owned by another session | ownership gap; `all:true` reads it | refused; `all:true` allows it | left alone |
| Ownership unavailable (legacy task with no recorded origin, a sessionless task from another Pi process, or the current session identity cannot be read) | ownership gap; `all:true` reads it | refused; `all:true` allows it | left alone (see below) |

Bulk clear only looks at tasks indexed under the caller's own cwd and session,
so it never touches another session's tasks. What it reports about skipped
tasks depends on the caller:

- **With a session id**, legacy no-origin tasks are outside that index. They
  are neither dismissed nor counted. `bg_task_list` still counts them as hidden.
- **Without a session id**, same-cwd sessionless and legacy tasks that this Pi
  process did not launch are skipped, and the reply counts them
  (`N terminal tasks with unverifiable ownership were not dismissed`).
- **When the session identity cannot be read**, nothing is dismissed and the
  reply says so, without a count.

In every case, clear one such task with `id` and `all:true`.

A refusal names the task and says it was not stopped or dismissed; it never
reveals the task's evidence.

**Sessionless ownership does not survive a Pi restart.** When Pi reports no
session id, a task counts as yours only if this Pi process launched it (same
cwd, no session id, same process id). After Pi restarts, your earlier
sessionless tasks become an ownership gap: `list` hides and counts them,
`status`/`log` report a gap, and `stop`/`clear` refuse them. Pass `all:true` to
read, stop, or clear one of them by id. Tasks launched with a session id do not
have this gap.

## Remote SSH

Choose the remote execution path by lifecycle:

- For short synchronous remote commands that should return output and an exit code in the current turn, install `pi-better-ssh` with `pi install npm:pi-better-ssh` and use `remote_bash`.
- For long-running or durable remote jobs, use `bg_task_spawn` (or `bg_task` with `action:spawn`) with structured `ssh`; tmux remains authoritative for remote lifecycle and stop.
- For asynchronous readiness or health checks, use `bg_task_watch` with structured `ssh`; each interval is a direct one-shot poll.

For background remote work, pass structured `ssh` fields and put the command to
execute on the host in `command`. Do not wrap it in a hand-written outer `ssh`
command. The preset constructs a local `shell:false` argv with non-interactive
defaults: `BatchMode=yes`, a 10 second connect timeout, and no TTY on control and
poll paths.

Supported connection fields are:

- `host` (required)
- `user`
- `port`
- `identity_file`
- `jump` (passed with `-J`)
- `options` (additional SSH `-o` key/value pairs)

Required safety options cannot be disabled through `options`. Password and
keyboard-interactive authentication therefore fail fast instead of waiting for
a prompt.

### Spawn + SSH

Spawn defaults to a durable remote tmux session. The session name is derived
from the background task id, remote output is copied into the normal local task
log, and stop kills that tmux session before recording `cancelled`. Persisted
host, session name, mode, log offset, command, and conditions let supervision
resume after `/reload` or a session restart without creating a second tmux
session.

```json
{
  "name": "remote deploy",
  "command": "./scripts/deploy.sh production",
  "timeout_seconds": 1800,
  "ssh": {
    "host": "deploy.example",
    "user": "release",
    "port": 2222,
    "identity_file": "/home/me/.ssh/release",
    "jump": "bastion.example",
    "options": { "ServerAliveInterval": "15" }
  },
  "remote": {
    "session": "tmux",
    "workdir": "/srv/app",
    "install_tmux": true
  }
}
```

A tmux-backed spawn probes `command -v tmux` and `tmux -V` first. If tmux is
missing and installation is enabled, the preset detects `apt-get`, `dnf`,
`yum`, `apk`, `pacman`, `zypper`, or `brew`. Root installs directly, brew uses
its normal unprivileged command, and other supported managers use `sudo -n`
only when passwordless sudo is available. Every successful package install is
disclosed in logs and status.

If installation is disabled, no supported manager exists, passwordless sudo is
unavailable, installation fails, or tmux cannot be verified, the task produces
a needs-user result with the exact one-host install and verify commands. Spawn
fails closed; it never silently falls back to direct mode. Bootstrap itself is
time-bounded so a package mirror cannot hold supervision indefinitely.

Spawn has no default `timeout_seconds`. When a deadline is supplied, a running
tmux session is killed and the task becomes `timed_out` with the host and
session in its result text.

### Watch + SSH

Watch + SSH always uses direct, one-shot SSH polls. Each interval opens one SSH
connection, runs the remote `command`, records stdout, stderr, exit status, and
evaluates the existing `success_when` and optional `failure_when` conditions.
Watch never probes, installs, or starts tmux, even if tmux fields are supplied.
A resumed watch reconstructs the same SSH target and keeps its persisted
conditions.

```json
{
  "name": "wait for remote health",
  "command": "curl -fsS http://127.0.0.1:8080/health",
  "interval_seconds": 15,
  "ssh": { "host": "app.example", "user": "deploy" },
  "remote": { "session": "direct" },
  "success_when": { "type": "stdout_contains", "value": "ok" },
  "failure_when": { "type": "stderr_contains", "value": "fatal" }
}
```

Remote watches use the normal 900 second default timeout. Set
`timeout_seconds: 0` to disable it explicitly. A deadline, including the
default, produces `timed_out` with the SSH target in the result text.

### Direct Spawn Escape Hatch

Set `remote.session=direct` on spawn to skip tmux and all installation work.
This is an explicit escape hatch for a detached command where durable remote
lifecycle control is not required. For ordinary short synchronous work, prefer
`remote_bash`. Direct mode has weak stop semantics: stop or timeout terminates
the local SSH client, but the remote process may still be running. Status and
launch text call out this risk and never claim a remote kill.

### ControlMaster Independence And Non-Goals

`pi-better-ssh` owns ControlMaster setup for synchronous `remote_bash` calls.
Background-task bootstrap, start, timeout, and stop do not require a mux. A
future control/poll optimization may reuse an already-running master only as a
best-effort fast path: a missing, stale, or failed mux must fall back to normal
one-shot SSH, and tmux remains authoritative for durable job stop.

This package does not provide interactive password authentication, interactive
remote shells, PTY or tmux attach UX, `screen` / `systemd-run` / `nohup`
fallback ladders, guaranteed remote kill in direct mode, a remote IDE mode, or
a first-class Windows OpenSSH matrix.

## Completion callbacks

Callbacks are terminal-only by default. Ordinary callback-enabled terminal
transitions accumulate while the foreground agent is busy, then produce one
compact follow-up after a 100 ms idle window, shared with
subagent completions loaded in the same Pi host. Every row includes source, id,
label, terminal status, and its durable status/result tool. `callback:false`
never enters the batch and sends no model follow-up.

Cancelled tasks never produce a callback: stopping a task is an explicit action
by the agent or user, so a completion wakeup would be noise. The cancellation is
recorded as a durable callback suppression, so a cancelled task is also silent
across a session restart. `timed_out`, `failed`, and `succeeded` transitions
still fire callbacks.

Set `PI_BETTER_CALLBACK_BATCH_MS` to `0` through `5000` milliseconds to tune the
accumulation window; invalid values use 100 ms. A single event flushes when that
bounded window expires while Pi is idle. During a foreground run, ordinary
completions stay in the harness queue without sending Pi follow-ups. After
`agent_settled`, pending completions share one bounded aggregate and one model
run. A handoff guard prevents additional sends while Pi defers that run during
settlement. Availability is rechecked on a lightweight timer while events are
pending, so manual compaction does not strand them. New completions and overflow
wait for the next available boundary while
that run is active. Failed sends leave all affected events unmarked and
retryable; ownership is rechecked at flush so another cwd/session is suppressed.

In `/harness-settings`, set **Completion delivery** to **During run** to
opt into ordinary completion delivery during foreground work. Changes autosave
to the current session branch and apply immediately; **Ctrl+S** saves the
choice as the user default for future sessions, including standalone callback
packages. **When idle** is the default. The former
`PI_BETTER_CALLBACK_WHILE_BUSY` environment variable is no longer supported.
Completions spanning multiple
accumulation windows during one tool call stay queued until the final active
tool ends, then share one compact `steer` notification with subagent completions.
Both extensions track parallel and nested tools together. Busy delivery uses
`{ deliverAs: "steer", triggerTurn: true }`, which steers the existing busy run;
while busy with no active tool, the normal accumulation window applies.
Manual compaction and branch summarization hold callbacks until an agent run
starts or Pi becomes idle; they are not busy steering opportunities. Idle
delivery remains `{ deliverAs: "followUp", triggerTurn: true }`. Byte bounds, queued
overflow, dedupe, delivery receipts, retries, ownership checks, and
`callback:false` apply in both modes. A completion handed off by steer is not
sent again at idle. Urgent failure alerts retain their existing behavior.

Each row's `status` is the lifecycle status, plus an attention count when
incidents are pending (for example `failed; 2 incidents need attention`); the
incident text is on its own rows with exact counts. A status longer than 160
bytes keeps whole `; `-separated notes and says how many were left out.

Callbacks point to `bg_task_status` first. The aggregate never contains result
objects or raw logs and is bounded to 2 KiB UTF-8 (urgent callbacks included).
Omitted completion rows stay queued and unreceipted. Omitted incidents are
counted; pass the returned `incidentCursor` value as the `cursor` parameter of
`bg_task_status` to page them. The default
status response is a compact 1 KiB model-facing summary; use `verbose:true` only
when full metadata is required (environment values stay omitted). `bg_task_log`
defaults to a 10-line terminal-aware tail under 1 KiB. `lines: 0` pages
retained raw bytes (16 KiB default, 64 KiB hard cap) from the oldest retained
offset. Capture and retention loss are disclosed; this is not a full-history
archive. `bg_task_list` pages every task newest first with a `nextCursor`;
status and list responses also carry a `statusCursor` that returns a small
no-change response until lifecycle, log, or failure facts change. See
`docs/issue-312-output.md`.

Ordinary batching does not depend on Pi's `followUpMode`: the extension holds
events until availability rather than preloading follow-ups while Pi is busy.
Urgent failure alerts retain their existing immediate follow-up behavior.
This extension does not change Pi core or Pi's default follow-up mode.

## Write Sandbox

`pi-better-sandbox` publishes the effective foreground write policy on
`pi.events`. This package subscribes to it and, when the policy is `enabled`,
wraps each **local** spawn and watch launch in the platform's write sandbox
(macOS Seatbelt or Linux Bubblewrap) around the exact executable and arguments
the unconfined launch would have run. Streaming, timeouts, cancellation,
process-group termination, log capture, callbacks, and environment handling are
unchanged, because only the command vector differs.

Three properties follow:

- **Captured at launch.** The wrapper is resolved once and stored with the task,
  so an already-running task keeps its launch policy when the foreground policy
  changes. A watcher resumed in a later Pi session re-runs the wrapper it started
  with, reading the profile stored in its own task directory.
- **Opt-in, then fail closed.** The default `inactive` state and an explicit
  `disabled` state launch without a sandbox. Once enabled, an `unavailable` or
  `failed` foreground state refuses the launch and says why; the local command
  is never retried unconfined.
- **Local only.** Structured remote SSH spawn and watch never consult the
  foreground policy, and their tmux lifecycle, stop semantics, and remote
  metadata are untouched.

`bg_task_status` with `verbose: true` shows a `launchArgv` field when a task launched under
a sandbox. `command` and `argv` stay the operator's own request, so status,
navigator, and goal surfaces read the same as before.

## Log Retention

Background processes retain at most 4 MiB of raw output by default. When output
crosses that budget, the task keeps its newest raw bytes in the same log inode
and records the discarded-byte count in task status and detail metadata. This
preserves detached-process output while preventing progress-heavy commands from
growing a log without bound during supervision.

Set `max_log_bytes` on `bg_task_spawn` or `bg_task_watch` to use a different
budget, with a minimum of 64 KiB. The detail page shows up to the latest 25
terminal display rows initially; `l` switches between 25 and 10 rows. The row
count is a cap, not a guarantee: the task's metadata lines always stay visible,
and on a short terminal the log shows only as many of its newest rows as fit
below them. This is the navigator view only; `bg_task_log` keeps its own 10-row
default. Carriage-return
progress redraws such as `rsync --progress` are collapsed to their latest
visible state, leaving subsequent error lines readable.

Command watchers default to a 15 minute timeout when `timeout_seconds` is
omitted. All tasks have a 24-hour limit measured from creation. Pass `timeout_seconds: 0`
to use that maximum. Shorter task and command timeouts still apply.

`bg_task_watch` and `bg_task` `action: "watch"` wait up to 15 seconds for the
first check and return its exit code with the newest stderr and stdout lines
(stdout is cut first), or say at once that the check is still running when the
wait ends, Esc is pressed, or the session shuts down. A watch whose checks exit
0 and write stderr without matching either condition `blind_checks` times in a
row (default 3, `0` turns it off) records one incident that needs action with
the latest stderr line and how to silence expected stderr (`2>/dev/null` or
`blind_checks: 0`), and wakes the parent once. The watch keeps running. The
incident recovers on a check with empty stderr, whatever its exit code, or on a
matched condition; a non-zero check with stderr leaves it open. Do not end
a check with `exit 0` or `|| true`, and map an unknown state to a non-zero
exit; see "Writing a watch check" in the README.

## Declared intent: retries and expected exits

`bg_task_spawn`, `bg_task_watch`, and `bg_task` accept two optional fields,
validated before launch (a malformed value starts nothing):

- `operation_id`: a stable name (letters, digits, `. _ : / -`, up to 64
  characters) for one logical operation. When a later task with the same
  `operation_id`, kind, cwd, SSH target, and owner (the same session id, or for
  sessionless tasks the same Pi process) succeeds, the unresolved
  failures of earlier tasks that failed before it started are recovered. Use it
  when a retry changes the command, scope, or timeout.
- `expected_exit_codes`: distinct non-zero exit codes (1-255) that are
  intentional (a `0` is ignored, since exit 0 is already success), such as `[1]` for a `grep`/`rg` no-match or `git diff
  --exit-code` probe. A matching process exit or watch poll is recorded as an
  expected failure, not one needing action. The task's status still reports the
  exit; signals and timeouts are never expected.

```json
{ "command": "npm test -- src/scoped.test.ts", "operation_id": "unit-tests", "timeout_seconds": 600 }
```

## Chained commands and the step gate

Ordinary shell semantics report the exit status of the last command in a chain,
so `ctest; write-summary` passes when the summary exits 0 even though `ctest`
failed. `bg_task_spawn` and `bg_task` accept `require_successful_steps: true` to
opt into a step gate for a shell command:

- the command runs under bash errexit (`set -e`), so its first unhandled failing
  step ends the task with that step's exit code; later steps do not run. The
  rule applies in the same list, inside shell functions and subshells;
- a failure the command handles itself (`|| true`, `if`/`while`/`until`
  conditions, `!`, `&&`/`||` lists) is not a gate failure, and neither is a
  process substitution whose status bash discards;
- status reports the real process exit with `(step gate)` and the failing step
  (`the shell stopped at that step`, or the shell's own exit when the command
  disabled errexit). Metadata keeps the failing step (bounded) and the command
  the operator actually wrote, never the wrapper.

`require_successful_steps` is refused, before any task state exists, for
`shell:false` (argv already reports the real exit code), for structured `ssh`
(remote semantics are not observable locally), and for watch checks (a check is
one polled command whose own exit code is the outcome). Limits inherited from
bash's own errexit rules: assignment builtins such as `local` and `export` mask
a command substitution's status. Bash also clears errexit inside command
substitutions by default, so `x=$(false; echo summary)` can still succeed.
Disabling errexit and clearing the ERR trap bypasses the gate, and `exec`
replaces the shell before the gate decides.
`expected_exit_codes` applies to the reported exit.

## Observable Progress

Running tasks are classified as `healthy`, `quiet`, or `stalled` from observable
progress. A process advances when its output log advances; a watcher advances
when its poll command returns. The navigator shows quiet or stalled tasks, and
stalled tasks are marked unhealthy in goal activity. This is advisory only: it
does not stop or fail a process.

The shared defaults are quiet after 60 seconds and stalled after 5 minutes.
Override either threshold in milliseconds for all installed harness extensions:

```sh
PI_BETTER_STALL_QUIET_MS=120000
PI_BETTER_STALL_MS=600000
```

## Navigator redraw behavior

The background-work navigator reuses an unchanged durable projection instead of
re-reading the operation database for every host redraw. The query is scoped to
the active parent session and workspace before rows are decoded, so historical
operations from other sessions or branches are not materialized. A local
launch, terminal outcome, dismissal or stop invalidates the projection
immediately. Another Pi process is observed by the existing 250 ms reconcile
pass, which invalidates the projection when it discovers a new task or terminal
revision for the active parent session. Changes owned by another session or
workspace do not evict the active projection or request a repaint. A
five-second fallback refresh covers a missed notification; it is not a render
cadence. Compact tool headers are reused until their arguments, partial/final
result, expansion, width or theme changes.

## Examples

```json
{
  "name": "dev server",
  "command": "npm run dev",
  "cwd": "/path/to/app"
}
```

```json
{
  "name": "wait for success",
  "command": "node ./scripts/check-status.js --json",
  "interval_seconds": 15,
  "timeout_seconds": 600,
  "success_when": { "type": "json_path_equals", "path": "$.status", "value": "done" },
  "failure_when": { "type": "json_path_equals", "path": "$.status", "value": "failed" }
}
```

Commands run through `/bin/bash -lc` by default so shell-mode watchers behave
consistently across sessions. Set `PI_BETTER_BACKGROUND_TASKS_SHELL` to override
that shell, or pass `argv` and `shell:false` to avoid shell parsing.

On Windows the default shell resolves at spawn time, in this order: the
`PI_BETTER_BACKGROUND_TASKS_SHELL` override, then Git for Windows
(`C:\Program Files\Git\bin\bash.exe` and common alternates), then a
`bash.exe` on `PATH` outside `System32` and `WindowsApps` (WSL launchers are
excluded so commands stay on Windows). If none is found the task fails with a
logged spawn error instead of crashing the host. The override must be a bash
that accepts `-lc` and resolves MSYS-style `/c/...` paths (Git for Windows);
other shells, or Cygwin bash, fail tasks at spawn or redirect time.
`shell:false` argv tasks run through a bash trampoline that appends output to
the task log and passes argv verbatim; MSYS2 path conversion is forced off for
the exec'd target, including when the parent inherited a narrower exclusion.
Stop and timeout terminate the whole task tree on Windows via `taskkill /T /F`.
If `taskkill` is unavailable or denied while the process is still alive, the
task remains running with the failure recorded instead of reporting a false
cancellation or timeout.
## Background execution modes

Set `piBetterHarness.backgroundTasks.executionMode` in your Pi agent `settings.json` to `managed`, `direct`, `auto`, or `inherit`. `inherit` uses `piBetterHarness.runtime.executionMode`, with Auto as the default. A mode change affects new launches. Use the task ID from the receipt to inspect or stop work through its original backend.

Direct runs `bg_task_spawn`, `bg_task_spawn_batch`, `bg_task_watch` and the task inspection tools in the current Pi session. Keep that session open, leave `callback` enabled, and inspect `bg_task_status` and `bg_task_log` after the completion message. Direct can show elapsed silence and other basic stall observations. Direct status, logs and listing cover the owning live foreground. Each other Direct foreground has its own tasks.

Reload, a session switch and graceful quit stop Direct supervision and attempt bounded cleanup. Available evidence is retained when cleanup cannot be verified. Pi does not recover Direct IDs after the owning foreground closes. A forced exit can lose evidence, and processes that leave their POSIX process group or remote SSH clients can outlive Pi. The remote tmux adapter supplies its own session and remote stop. The SSH `remote.session` setting is separate from Background execution mode.

Managed supports durable waits, worker continuation and `watch_delivery`. Auto shares one Managed attempt at Pi process startup and can select Direct after a classified startup failure. Start a new Pi process to apply mode changes. The launch receipt shows the chosen backend and any fallback reason. If submission is uncertain or a batch was partly admitted, inspect the original IDs and job outcomes before further action.
