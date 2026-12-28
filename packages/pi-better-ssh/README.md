# pi-better-ssh

`pi-better-ssh` opens managed interactive SSH connections and runs short synchronous remote commands. Pi's built-in `bash` stays local.

![Pi Better SSH package preview](https://raw.githubusercontent.com/1aboveio/pi-better-harness/main/docs/images/package-gallery/pi-better-ssh.png)

## Install

```sh
pi install npm:pi-better-ssh
```

For one session without changing Pi settings:

```sh
pi -e npm:pi-better-ssh
```

## Sandboxed Subagents

Select `ssh_profile`, `remote_bash` or `ssh_mux` in the subagent role, defaults
or spawn request. For example, use `tools: "read,bash,ssh_profile,remote_bash"`.
The worker can load the active user-installed SSH provider or an explicit
`toolExtensions` mapping. In `/harness-settings sandbox`, enable Subagents Network access for
these operations. A clean worker uses only builtins. The parent's active SSH profile is not inherited; provide a host
or select a profile in the child.

These are **trusted**, not guarded, tools: they run outside local task file,
credential-file, and command restrictions. Remote effects are not confined by
the local sandbox. Enabling them is an explicit grant of trust, not a restricted
SSH execution adapter. Main sandbox admission is unchanged.

## Choose The Right Tool

Prefer an existing managed session for the requested target. Otherwise choose the mode based on the work you expect to do.

- For a single check or independent checks across hosts, call `remote_bash` with `host` or an active profile. In a local Pi terminal, Pi handles password and MFA prompts automatically.
- **Managed mode** fits troubleshooting, deployment and repeated verification on one host, even with key-based login. Use it for interactive authentication or when asked to keep a connection open. Call `ssh_session` with `open`, then pass the returned `session_id` to `remote_bash` across turns. Keep the session open while the work continues.

If the user only asks to connect, stop after login. Each `remote_bash` call starts a fresh shell. Pass `workdir` and `env` explicitly when needed.

Use `remote_bash` when the foreground turn should wait for a short remote command's output and exit code. Use `bg_task_spawn` and the `bg_task_*` lifecycle tools with structured `ssh` for long-running or durable remote jobs; those jobs use remote tmux for lifecycle control.

| Tool | Purpose |
| --- | --- |
| `ssh_session` | Open a persistent SSH terminal and run approved identity and root filesystem checks. |
| `ssh_menu_session` | Select a host through a bastion menu in tmux and run identity and disk checks on the selected host. |
| `/ssh-login [--window] HOST_ALIAS` | Start a local interactive SSH login. Use `--window` inside tmux to open a separate window. |
| `remote_bash` | Run a short Bash command on a managed session or an SSH target and wait for its result. |
| `ssh_profile` | List SSH aliases or manage the active session's host, workdir, and environment defaults. |
| `ssh_mux` | Inspect or stop reusable ControlMaster connections. |

## Keep An SSH Connection Open

Use a local Pi terminal on macOS or Linux with OpenSSH, tmux 3.2 or later, and at least 40 columns. Install `pi-better-background-tasks` for Work Navigator. Managed commands and diagnostics require a POSIX-compatible login shell, `hostname` and `id` on the target. Commands also require Bash and disk checks require `df`.

1. Request a connection with `ssh airflow-prod` or `ssh 到 airflow-prod 并保持连接`. Pi starts the connection in the background. OpenSSH reads the route, including any configured `ProxyJump`, from your SSH config.
2. Pi stays on screen when your SSH key works without input. If OpenSSH asks you to verify a host key, enter a passphrase, password or MFA code, or touch a security key, Pi opens the private tmux terminal. Pi returns automatically when the authenticated OpenSSH master is ready. If needed after login, press **F12** (**Fn-F12** on some Macs) or **Ctrl+B**, release both keys, then press **D**. Connecting runs no remote diagnostics.
3. Once Pi is idle, press **Left** in an empty editor, select the SSH row and press **Enter**. The live terminal opens read-only. Keystrokes never reach the remote shell in this view. Press **Esc** to return to Pi and keep the connection open. Press **x** twice on the navigator row to disconnect.

Pi allows 30 seconds for login, including silent SSH key authentication. When OpenSSH prompts you to type a password, passphrase, verification code or host key confirmation, Pi pauses the login timer. After you answer, Pi allows another 30 seconds for login. A security key notice alone does not pause the timer. The login timeout ends once you connect. OpenSSH and the server can still enforce their own limits.

If a `ProxyCommand` reads directly from the terminal, Pi can detect the read but cannot tell when you finish typing. In that case the timer can stay paused until login completes or you cancel.

If login opened the private terminal for a password, passphrase, MFA or another prompt, the agent keeps the connection open across tasks until you ask to disconnect. This also applies to interactive logins started by `remote_bash` and to `ssh_menu_session` bastion logins. When you explicitly request a disconnect, the agent passes `user_requested: true` to `ssh_session` with `disconnect` or to `ssh_menu_session` with `close`.

The agent can close a silent login it opened for a task once all related work finishes, including background jobs, watches and verification. If you only asked to connect, requested that the connection stay open or already had it open, the agent leaves it open until you ask to disconnect.

**Session lifetime.** Each `ssh_session` and `ssh_menu_session` login has a 24-hour limit from the moment its local tmux server starts. The limit includes time spent signing in and also applies to managed logins opened by `remote_bash`. Commands, background work and terminal views do not reset the timer. An independent local process closes the login and its private tmux server when Pi dies or the limit expires, even if Pi is unresponsive. Direct SSH multiplexing and `/ssh-login` use their own lifetimes.

The `disconnect` action keeps the login open while a background job or watch uses it, even between checks. The 24-hour limit still applies. You can also disconnect manually in Work Navigator. A running remote tmux job continues, but Pi needs a new login to resume monitoring it.

When a managed connection closes, Pi first asks its private OpenSSH master to exit. If that request fails or takes longer than one second, the independent guard sends `SIGKILL` only if the PID, process start time, user, SSH executable, target and private control socket still match the login. If the guard cannot establish ownership, it skips the signal. Closing the private terminal alone may then leave a detached master running.

For interactive input, explicitly request the `terminal` action with the session ID and confirm. Return with **F12** or **Ctrl+B**, then **D**.

Pi asks before each explicit `identity` or `disk` diagnostic. The first diagnostic also asks you to confirm the reported hostname and login account, even if `remote_bash` already recorded them. Declining leaves the connection open. Diagnostics use a separate channel on the same connection, so their output appears in Pi. The disk check verifies the recorded host and account before running `df -Pk /`.

For example, open the target alias configured below with `ssh_session`:

```json
{"action":"open","host":"airflow-prod"}
```

Repeating `open` in the same Pi session and workspace returns the existing connection ID for the same target and SSH settings. It keeps one active row in Work Navigator and preserves the original expiry time. After the connection closes, `open` starts a new login.

For a separate login, use `{"action":"open","host":"airflow-prod","new_connection":true}`. If several connections match, use the desired `session_id` for commands. Pi will not choose between them.

Pass the returned ID to `remote_bash` in the same Pi session and workspace.

```json
{"session_id":"<ID from ssh_session open>","command":"pwd","workdir":"/opt/app","timeout":30}
```

`remote_bash` runs without a Pi confirmation dialog. If the session has no recorded identity yet, it automatically records the hostname and login account from the authenticated connection. It checks both before every command, including the first. Each command runs in a fresh Bash shell. Set `workdir` and `env` explicitly when needed. The interactive terminal's shell state and the active SSH profile do not carry over. Omit `host`, `user`, `port`, `identity_file`, `jump` and `options`.

A missing or closed ID never starts another login. SSH status 255 can mean a lost connection, even when the program itself returned 255. Pi treats this outcome as unknown, closes the connection and does not retry. Check the remote state before repeating a command.

Shared menus are unsupported. Use the target alias because a menu can silently replace the selected shell. Pi never injects keystrokes or reads login screens.

Managed SSH follows the Main sandbox admission rules for SSH. With Main confinement enabled, Pi blocks login, reattachment, diagnostics and commands on managed connections. Login stays private. Quitting, reloading Pi, replacing the Pi session, or exiting SSH closes the managed connection.

## Use the login for background work

With `pi-better-background-tasks`, pass `{"ssh":{"session_id":"<connection-id>"},"command":"pwd"}` to `bg_task_spawn`. The remote job runs in its own tmux session. `bg_task_watch` uses the same selector for short checks. Both start in a fresh channel's default directory unless you supply `remote.workdir`. Leave out all other SSH connection fields.

Closing the login leaves a started job on the remote host. To resume observation after a disconnect or Pi reload, open the same target and [rebind the original task](../pi-better-background-tasks/README.md#run-work-over-an-existing-login) using the new connection ID.

## Test SSH login cleanup

Run `npm run test:ssh-master` from the repository root after `npm ci`. Use a regular macOS or Linux account with OpenSSH (`ssh`, `ssh-keygen` and `/usr/sbin/sshd`), tmux, `ps` and `lsof`. The suite starts its own SSH server on `127.0.0.1` with temporary keys. It needs no remote account, secrets or `PI_LIVE_SSH_HOST`.

The tests verify graceful shutdown on a responsive master, then suspend a detached master to check cleanup on owner death and an accelerated deadline. They check the original TCP connection, master process, control socket and private tmux session before fixture cleanup. A changed process start time or a replacement control socket must leave the original connection intact.

For pull requests that change SSH, its shared test fixtures or CI inputs, the required `ci` check includes this suite on Ubuntu and macOS. Missing tools fail the check. You can also run the CI workflow manually.

## SSH Hosts

Prefer a literal `Host` alias in `~/.ssh/config`; OpenSSH applies its configured hostname, user, port, key, jump host, and other policy. Wildcard entries are honored by OpenSSH but are not listed by `ssh_profile`.

```sshconfig
Host airflow-prod
  HostName airflow.internal.example
  User deploy
  IdentityFile ~/.ssh/airflow_ed25519
  ProxyJump bastion.example
```

Tool calls can use the alias (`airflow-prod`) or an explicit `user@host` target. Structured `user`, `port`, `identity_file`, `jump`, and `options` fields override connection details without constructing a shell command.

## Run A Command

`remote_bash` requires `command`. Choose a managed `session_id`, an explicit `host`, or a host from your active profile. `workdir` and `env` apply on the remote host; `timeout` is an optional positive number of seconds.

On macOS and Linux in a local Pi terminal, a host or profile first reuses a matching managed connection in this workspace and Pi session. The target, user, port, identity file and jump host must match. If several connections match, supply a `session_id` to choose one.

Otherwise Pi tries a direct connection. Key login stays silent. If OpenSSH requests input through `SSH_ASKPASS`, Pi stops the command-free login and starts a new managed login in private local tmux. Enter your password or MFA code there. When authentication succeeds, Pi returns to your editor, runs the command once and reports the session ID. Detaching before authentication cancels the command. Pi never retries a submitted command based on its output or exit code.

Keep using the same host or profile to retain profile defaults. An explicit `session_id` ignores those defaults and never falls back to another connection. Windows, non-interactive callers and calls with custom SSH `options` use non-interactive direct SSH for host requests. For custom routing with interactive login, use a trusted SSH config alias. For a proxy that reads `/dev/tty` directly, start with `ssh_session open`.

```json
{
  "command": "airflow dags list",
  "host": "airflow-prod",
  "workdir": "/opt/airflow",
  "env": { "AIRFLOW_HOME": "/opt/airflow" },
  "timeout": 30
}
```

A remote non-zero exit is a normal tool result with output and `exitCode`, so agents can inspect command failures. Output follows Pi bash limits: the last 2,000 lines or 50KB, whichever is reached first. Complete truncated output is retained in a local temporary file.

## Session Profile

A profile sets defaults for later `remote_bash` calls. `use` accepts a configured Host alias or `user@host`, plus optional remote `workdir` and `env`. The active profile is stored in the Pi session and survives `/reload`; it is not a separate host inventory.

```json
{ "action": "list" }
```

```json
{
  "action": "use",
  "host": "airflow-prod",
  "workdir": "/opt/airflow",
  "env": { "AIRFLOW_HOME": "/opt/airflow" }
}
```

Call `ssh_profile` with `status` to inspect the active profile or `clear` to remove it. An explicit `host`, `workdir`, or environment entry on `remote_bash` takes precedence over the corresponding profile default.

## ControlMaster

On Windows, commands use independent SSH connections because native Windows OpenSSH does not support working ControlMaster sockets. Mux options from callers and SSH config are overridden. `ssh_mux status` reports mux down with an explanation, and `stop` has no master to stop. Linux and macOS retain connection reuse.

For direct connections, `remote_bash` checks for a reusable ControlMaster and opens one when needed. It places the ControlPath under `ssh-control` in the Pi agent directory (usually `~/.pi/agent`). If the full socket path would exceed 100 bytes, it uses the per-user directory `/tmp/pi-ssh-<uid>`. The socket directory uses mode `0700`, and the socket key includes the connection identity and Pi session. A stale socket is removed and reopened once. Repeated commands for the same target and session reuse the master.

Use `ssh_mux` with `status` or `stop` and either a target, the active profile, or `all:true` for masters observed in the current Pi process and session:

```json
{ "action": "status", "host": "airflow-prod" }
```

```json
{ "action": "stop", "all": true }
```

Stopping a mux does not stop remote tmux jobs. A `remote_bash` timeout terminates only that slave SSH process; a healthy reusable master remains available.

## Safety Defaults

- SSH is launched as argv with `shell:false`; connection fields are never interpolated into a local shell command.
- Direct command execution enforces `BatchMode=yes`, a bounded connect timeout and no TTY. Only the initial command-free login can trigger the private terminal.
- Caller `options` cannot disable required SSH or mux safety settings.
- Remote workdir and environment values are shell-quoted by the shared SSH core before `bash -c` runs.
- Identity file paths may appear in status details, but key material is never read or displayed.
- Pi's built-in `bash` stays local.
