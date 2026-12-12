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

Use `remote_bash` when the foreground turn should wait for a short remote command's output and exit code. Use `bg_task_spawn` and the `bg_task_*` lifecycle tools with structured `ssh` for long-running or durable remote jobs; those jobs use remote tmux for lifecycle control.

| Tool | Purpose |
| --- | --- |
| `ssh_session` | Open a persistent SSH terminal and run approved identity and root filesystem checks. |
| `remote_bash` | Run one short remote bash command and wait for its result. |
| `ssh_profile` | List SSH aliases or manage the active session's host, workdir, and environment defaults. |
| `ssh_mux` | Inspect or stop reusable ControlMaster connections. |

## Keep An SSH Connection Open

Use a local Pi terminal on macOS or Linux with OpenSSH, tmux 3.2 or later, and at least 40 columns. The selected host needs a POSIX-compatible shell and `hostname`, `id`, and `df`. The flow uses ordinary SSH terminal input and output, including on menu bastions that strip terminal title sequences or ignore window resizes. Install `pi-better-background-tasks` to manage the connection from the navigator, or use the `terminal` and `disconnect` actions of `ssh_session`.

1. For an ordinary key-authenticated host, ask Pi to open a managed connection to `ops@build.example`. For an authorized OpenSSH jump route, specify the target as `host` and the jump alias as `jump_host`. Use `bastion` only for an interactive menu. The two options are mutually exclusive. If the target alias already specifies `ProxyJump`, use just `host`.
2. Approve the connection. Complete any password or MFA prompts in the SSH terminal. For a menu bastion, select the target and account. From the shell, press **F12**, or **Fn-F12** on Macs that require it. The fallback is **Ctrl+B**, release both keys, then press **D**. The green footer stays visible through remote redraws. SSH stays connected.
3. **Direct SSH:** Approve the identity check and confirm the hostname and SSH login account. Ask Pi for `identity` or `disk` with the connection ID. Each approved read runs on the same SSH connection in a separate command channel under the SSH login account. The disk command checks that account and hostname before running `df -Pk /`.
4. **Menu bastion (terminal only):** Verify the selected host and account yourself in the private terminal and confirm on return. The connection status refers to the bastion. Pi does not verify the inner shell or authorize commands based on your confirmation. Both `identity` and `disk` return an unsupported error without sending input or returning stored results.
5. In Background Tasks, select the connection and press **o** to reopen the same terminal. When returning from a bastion, confirm you are still at the original shell. Press **x** twice to disconnect.

The selected shell can exit silently while the bastion still accepts input. Pi never types into the shared terminal or captures its output. For automatic execution after approval, use an SSH alias that connects to the target itself, including `ProxyJump` where supported. If a direct read loses its command channel, Pi reports an unknown outcome and closes the connection without retrying.

For example, when your administrator permits remote commands through a jump host, configure its user and port in your SSH config. Open the target through that alias with `ssh_session`:

```json
{"action":"open","host":"ops@build.example","jump_host":"gateway.example"}
```

OpenSSH uses `-J gateway.example` for the initial connection. Verify the target host key and complete authentication in the private terminal. After handoff and target confirmation, approve `identity` and `disk` separately using only the session ID. Each command runs in a new channel on the existing target connection. Pi does not reuse an interactive menu login, send commands to its prompt, or fall back to another route if the jump fails.

Managed SSH follows the Main sandbox admission rules for SSH. With Main confinement enabled, Pi refuses to open, reattach to, or run a diagnostic on a managed terminal. Login stays private. Quitting, reloading Pi, replacing the Pi session, or exiting SSH closes the managed connection.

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

`remote_bash` requires `command`. It requires `host` unless an active profile supplies one. `workdir` and `env` apply on the remote host; `timeout` is an optional positive number of seconds.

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

`remote_bash` checks for a reusable ControlMaster and opens one when needed. It places the ControlPath under `ssh-control` in the Pi agent directory (usually `~/.pi/agent`). If the full socket path would exceed 100 bytes, it uses the per-user directory `/tmp/pi-ssh-<uid>`. The socket directory uses mode `0700`, and the socket key includes the connection identity and Pi session. A stale socket is removed and reopened once. Repeated commands for the same target and session reuse the master.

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
- `BatchMode=yes`, a bounded connect timeout, and no TTY are always enforced, so password prompts fail fast.
- Caller `options` cannot disable required SSH or mux safety settings.
- Remote workdir and environment values are shell-quoted by the shared SSH core before `bash -c` runs.
- Identity file paths may appear in status details, but key material is never read or displayed.
- This package provides no interactive shell, PTY attach, remote IDE mode, or local `bash` override.
