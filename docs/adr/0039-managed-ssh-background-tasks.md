# Let Background Tasks use a managed SSH connection

**Status** Accepted. This extends [ADR 0001](0001-pi-better-ssh-sync-remote-bash.md), [ADR 0002](0002-ssh-core-shared-package.md) and [ADR 0028](0028-background-task-policy.md).

An operator can sign in once with a password or MFA and run `remote_bash` on that connection. With host-based SSH, Background Tasks requires `ssh.host` and opens a separate non-interactive connection. That second login may fail even while the first connection works. Increasing the synchronous command timeout still occupies the foreground and provides no durable task record.

## Decision

Allow the owner of a live `ssh_session` connection to select it explicitly for a background job or watch. SSH owns authentication and the local login terminal. Background Tasks owns the task ID, remote execution, observation, deadlines, logs, stop requests and callbacks. Closing the local terminal must leave a started remote job independent of Pi.

After `ssh_session open`, pass its returned ID to `bg_task_spawn`. Omit `remote.workdir` to use the initial directory of each new SSH channel. An explicit directory applies to that job or check only.

```json
{"ssh":{"session_id":"<connection-id>"},"command":"npm run build","remote":{"workdir":"/srv/app"},"timeout_seconds":1800}
```

Use `bg_task_watch` for a separate, repeatable check of an external condition:

```json
{"ssh":{"session_id":"<connection-id>"},"command":"test -f /srv/app/ready","interval_seconds":30,"success_when":{"type":"exit_code","equals":0}}
```

| Operation | Behavior |
| --- | --- |
| `remote_bash` | Keep the existing synchronous API and fresh shell per call. |
| `bg_task_spawn` | Return a task ID upon admission. Start the command once in its own remote tmux session. Reuse existing tmux setup policy and fail visibly if setup fails. Reject `remote.session=direct` for this new connection mode. |
| `bg_task_watch` | Start the first check immediately and wait up to 15 seconds for its result. If it is still running, return the task ID with a pending first check. Use a short channel per interval. A watch requires no remote tmux. Cancelling it stops its checks only. |
| Status, log and stop | Address the original task ID. Local evidence remains readable offline. Stop targets only that task's verified remote tmux session. |

Accept either the existing host form or `ssh: { session_id }`. Reject empty IDs and any connection override alongside an ID, including `host`, `user`, `port`, `identity_file`, `jump` and `options`. Ignore the active profile. Apply the same validation to `bg_task` actions and batch entries before launching any work. Submit session-based batches separately from local or host-based jobs. An unsupported runtime must reject the request explicitly. Existing host-based jobs retain their behavior.

## Connection and task ownership

The integration uses the existing [remote task adapter](../../packages/pi-better-background-tasks/src/remote-task-preset.ts). `pi-better-ssh` exposes an in-process operation for opening a short channel on an owned connection. The adapter uses it for setup, start, log and exit reads, stop, and watch checks. Keep shared protocol helpers in `ssh-core`. Do not add a daemon, send keystrokes to the login shell or submit a long `remote_bash` call.

Resolve the connection in the originating Pi session and workspace. Check the current connection, target and applicable Main and Background permissions at admission and before each remote operation, including recovery and stop. Preserve [SSH admission rules](0017-background-adapter-admission.md). A missing provider, stale ID or denied operation must never trigger a fresh login or a fallback to another host. Persist task ownership and target evidence only. Keep live connection handles, control paths and authentication material out of task records.

Keep terminal handoffs exclusive. Share the initial host and account check across concurrent requests on one connection. Bound concurrent channels per connection and release each as soon as its operation ends. A running build or watch interval holds no channel or foreground interaction lock. A foreground command can run while the build continues.

## Disconnect and recovery

Before submitting a job, record its original owner, target, task ID and unique remote execution identity. Use that identity to associate the remote tmux session, log and exit record with this launch. Retain the last imported log offset and the original deadline. A task ID acknowledges admission only. Report remote start separately.

| Event | Required outcome |
| --- | --- |
| Connection lost during start | Mark the start outcome unknown. Reconcile the original remote execution on recovery. Never replay the command, even if the start acknowledgement was lost. |
| Pi quits, reloads or loses SSH | Release local resources. A started remote tmux job can continue. Pause observation, show the last observation time and request reconnection. Never infer success, failure or cancellation from a transport error. |
| Owner reconnects | After a new `ssh_session open`, use the `bg_task` action `rebind` with `id` and `ssh.session_id`. Verify owner, workspace, original target, hostname and effective account. For jobs, verify the remote execution identity before reading or stopping anything. Refuse mismatches. An alias alone is insufficient. |
| Recovery succeeds | Resume log reads at the saved offset. Import any recorded exit before acting on a pending stop. Resume a watch at its next due check without replaying missed intervals. Fence stale replies from the old connection and deliver each terminal revision once. |
| Stop or deadline while offline | Record the stop request or elapsed deadline separately from confirmed termination. Show that the remote job may still run. On rebind, reconcile first, then stop a verified live job if required. An expired watch performs no further checks. |

If the original execution cannot be verified, retain the evidence and report the unresolved outcome. Never kill a same-named replacement. A disconnect is distinct from a task stop. A deadline enforced by Pi cannot guarantee remote termination while Pi is offline. Pi provides no unattended reauthentication or offline monitoring.

## Acceptance

- Complete one interactive login, start a build, run a short foreground command and observe a watch without another login. Check the remote log, exit code, callback and independent stop behavior.
- Exercise rejected mixed parameters, another Pi session or workspace, a closed connection, changed permissions and a changed target. Verify no fallback connection or unintended command starts.
- Drop the connection before the start acknowledgement and after job completion. Rebind in the original session. Verify one execution, no duplicate log bytes or terminal delivery, and no false cancellation. Cover a stop racing start and an offline deadline.
- Quit Pi during a build. Verify the private local tmux closes, the remote job continues, and a new authorized connection can recover its result. Repeat with a watch and verify no polling while disconnected.
- Under [ADR 0032](0032-runtime-performance-design.md), increase unrelated Pi sessions from 1 to 16. For one due task, compare channel opens, log reads and owner notifications. Counts must stay constant. Idle sessions must add no timers or scans for that task.