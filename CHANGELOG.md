# Changelog

All notable changes to this project are documented in this file. The format is based on
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

- In Goal, set `PI_BETTER_GOAL_MAX_AUTOMATIC_CONTINUATIONS` to allow longer runs without raising the no-progress retry limit. Thanks to [@mousse121](https://github.com/mousse121) for proposing this improvement and sharing real-world usage data in [#1422](https://github.com/1aboveio/pi-better-harness/issues/1422).
- On macOS and Linux, closing the terminal while Pi prepares the background Server no longer leaves a private runtime copy of more than 100 MB or a build lock that blocks later installs.

## [pi-better-harness@0.87.3] - 2027-01-02

- Session recap suggestions appear in the empty editor again. In fullscreen mode, click **[ Send ]** beside the suggestion, or press Tab to edit it before pressing Enter (#1449).
- Review hints wait until you finish selecting text so that copying a suggestion keeps the original text.
- Saving the Subagents runtime mode no longer imports default extensions from legacy settings (#1442).
- Dynamic workflows keep their prompt prefix stable as work progresses. One-shot workflows still require a new request before another workflow can start (#1457).
- The npm README and Pi package page now show a looping walkthrough of a PR review, a failing test and two reviewers working in parallel. Open the [interactive demo](https://1aboveio.github.io/pi-better-harness/demo/) to try each scenario (#1463).

## [pi-better-harness@0.87.2] - 2027-01-01

- Fix a loop that could freeze Pi and exhaust memory when resuming a session or checking several background tasks at once (#1412, #1423). This release includes Server 0.23.1, Background Tasks 0.28.2 and Subagents 0.52.1.
- A delayed Escape in a remote session can no longer cancel a newer run or clear its queued messages (#1431).
- Thanks to @fashionapex ([#1419](https://github.com/1aboveio/pi-better-harness/pull/1419)) for tracing the resume crash and proposing that callbacks use the published policy directly, and @nussdk ([#1421](https://github.com/1aboveio/pi-better-harness/pull/1421)) for identifying the concurrent broadcast loop and contributing the shared-listener approach and 15-request regression test.

## [pi-better-server@0.23.1] - 2027-01-01

- The bundled Background and Subagent clients now check pending grants against each published sandbox policy without requesting another broadcast (#1423).
- Remote cancellation targets the run visible when you pressed Escape. A late request leaves a newer run and its queue intact (#1431).
- Thanks to @fashionapex ([#1419](https://github.com/1aboveio/pi-better-harness/pull/1419)) for tracing the resume crash and proposing direct use of the published policy, and @nussdk ([#1421](https://github.com/1aboveio/pi-better-harness/pull/1421)) for the shared-listener approach and 15-request regression test.

## [pi-better-background-tasks@0.28.2] - 2027-01-01

- Fix runaway sandbox policy broadcasts during session recovery and concurrent task requests. Pending grants still respond to policy changes, and completed or timed-out requests stop listening (#1412, #1423).
- Thanks to @fashionapex ([#1419](https://github.com/1aboveio/pi-better-harness/pull/1419)) for tracing the resume crash and proposing direct use of the published policy, and @nussdk ([#1421](https://github.com/1aboveio/pi-better-harness/pull/1421)) for the shared-listener approach and 15-request regression test.

## [pi-better-subagents@0.52.1] - 2027-01-01

- Pending launches now share one sandbox policy listener per event bus. Each launch stops watching when it settles, including after cancellation, timeout or disconnect (#1423).
- Thanks to @fashionapex ([#1419](https://github.com/1aboveio/pi-better-harness/pull/1419)) for tracing the resume crash and proposing direct use of the published policy, and @nussdk ([#1421](https://github.com/1aboveio/pi-better-harness/pull/1421)) for the shared-listener approach and 15-request regression test.

## [pi-better-harness@0.87.1] - 2027-01-01

- In fullscreen mode, select or copy a Session recap suggestion below the editor. Click **[ Send ]** to send it once while keeping your draft. Repeated clicks leave the next suggestion unsent.
- In either mode, press Tab in an empty editor to edit a visible suggestion before sending it. Optional suggestion review waits until the preview is visible.

## [pi-better-harness@0.87.0] - 2026-12-28

- Start, pause or resume work from the Goal bar. Choose Ask me or Autopilot for each Goal. Approvals stay with you in either mode.
- In `/harness-settings`, choose separate models for answering routine questions and reviewing suggested follow-ups. Suggestion review is off by default.
- Update Server to 0.23.0, Subagents to 0.52.0, Background Tasks to 0.28.1, Goal to 0.22.0 and SSH to 0.9.0.

## [pi-better-server@0.23.0] - 2026-12-28

- In a source checkout, the next runtime sync can recover interrupted updates to the runtime clients and Server archive.

## [pi-better-subagents@0.52.0] - 2026-12-28

- Use the new UX Designer role to design or independently review user flows. Configure User Proxy and Suggestion Reviewer separately in Agent Catalog. Both roles are reserved for Autopilot.

## [pi-better-background-tasks@0.28.1] - 2026-12-28

- The Autopilot switch moves from Work Navigator's editor border to the Goal bar. Tool display controls stay on the border.

## [pi-better-goal@0.22.0] - 2026-12-28

- Confirm before replacing an unfinished Goal and switching its workflow and Todo.
- When review findings block all remaining work, Goal pauses and shows the blocker. Use `/goal resume` to return to the same workflow and address the findings.

## [pi-better-ssh@0.9.0] - 2026-12-28

- Reuse interactive SSH logins across tasks. The 30-second login timer pauses while OpenSSH waits for you to answer a prompt.
- Repeating `ssh_session open` with the same target and settings reuses the connection in the current session and workspace. Set `new_connection: true` for a separate login.
- When a login exits immediately, Pi reports the disconnect without waiting for the login timer to expire.
- Managed logins close when Pi exits or after 24 hours, including time spent signing in. Cleanup checks that a stalled OpenSSH master belongs to the login before forcing it to exit.

## [pi-better-harness@0.86.0] - 2026-12-27

- Live Agent Supervisor is now off by default, even if you previously enabled it. To use saved scenarios again, start Pi, the Web Console and any Managed server with `PI_BETTER_HARNESS_ENABLE_SUPERVISOR=1`. Offline replay remains available.
- Turn on Autopilot from the Pi editor border or `/harness-settings` to delegate routine questions. It starts off and leaves approvals to you. The question row shows what Autopilot chose and why.
- Wait for Pi to save background completions before acknowledging them. On macOS and Linux, `remote_bash` can open a private terminal for interactive SSH login.
- Update Server to 0.22.0, Background Tasks to 0.28.0, Subagents to 0.51.0, SSH to 0.8.0, Goal to 0.21.1 and Sandbox to 0.17.2.

## [pi-better-server@0.22.0] - 2026-12-27

- Require `PI_BETTER_HARNESS_ENABLE_SUPERVISOR=1` for live Agent Supervisor in Managed and Embedded hosts. Ordinary background task supervision continues without it.
- Honor scoped npm credentials, corporate certificate authorities and proxies during local runtime installation.

## [pi-better-background-tasks@0.28.0] - 2026-12-27

- Confirm completion callbacks after Pi saves them on the owning branch. Keep ordinary callbacks active when live Supervisor and CI consultation are off. Use Server 0.22.0.

## [pi-better-subagents@0.51.0] - 2026-12-27

- Configure the User Proxy role in Agent Catalog for Autopilot. Navigator reflects the current session's Autopilot setting. Use Server 0.22.0.

## [pi-better-ssh@0.8.0] - 2026-12-27

- On macOS and Linux, `remote_bash` reuses a matching managed session or opens private local tmux for password and MFA prompts. The remote command runs once after login.

## [pi-better-goal@0.21.1] - 2026-12-27

- Show the current Autopilot setting when Goal hosts the shared Harness menu.

## [pi-better-sandbox@0.17.2] - 2026-12-27

- Show the current Autopilot setting when Sandbox hosts the shared Harness menu.

## [pi-better-ui@0.2.0] - 2026-12-26

- Use `/ui-gen` or `/skill:ui-gen` in place of `/skill:gen-ui`. Add `ui_capabilities` to explicit tool allowlists for capability browsing.
- Search advertised MCP tools by topic without querying business records. If a catalog is empty, unavailable or denies access, the view explains what happened and still shows the service's tools.
- Hide columns and details with no displayable values. A dash marks individual missing cells. Source values such as zero and false remain visible.

## [pi-better-harness@0.85.5] - 2026-12-26

- Idle Pi windows do less work while background tasks run. Supervisor shares its settings checks across sessions and refreshes only the recipients that need an update.
- Session recap shows the suggested follow-up again when you clear a draft.
- Update Server to 0.21.1, Background Tasks to 0.27.6, Subagents to 0.50.1 and Sandbox to 0.17.1.

## [pi-better-server@0.21.1] - 2026-12-26

- Keep idle Embedded windows from repeating the active window's task scans and process checks. At the 24-hour limit, a damaged record or failed update no longer blocks expiry of other tasks.
- Keep live Linux background runners attached across clock adjustments and honor the configured npm mirror during local runtime installation.

## [pi-better-background-tasks@0.27.6] - 2026-12-26

- Reduce repeated file updates for running tasks and avoid scanning unrelated recent SSH tasks. Retry failed completion deliveries independently.
- Keep a running Linux task from being reported as lost after a clock adjustment. Use Server 0.21.1.

## [pi-better-subagents@0.50.1] - 2026-12-26

- Combine repeated health notifications and stop polling idle recipients. Resume delivery when a pending recipient becomes eligible again. Use Server 0.21.1.

## [pi-better-sandbox@0.17.1] - 2026-12-26

- Avoid rereading and locking the diagnostics journal for unrelated successful operations when the journal has not changed.

## [pi-better-ui@0.1.1] - 2026-12-25

- Publish `pi-better-ui` through GitHub Actions so npm can show which commit produced the package. The `/skill:gen-ui` behavior is unchanged.

## [pi-better-ui@0.1.0] - 2026-12-25

- Use `/skill:gen-ui` in Pi to browse and compare an authorized MCP result. Search, inspect details and select a row and fields for the next question without reading the source again.

## [pi-better-harness@0.85.4] - 2026-12-25

- Load the light and dark README logos from jsDelivr so a GitHub image server error no longer pushes the title onto a second line on pi.dev.

## [pi-better-harness@0.85.3] - 2026-12-25

- Restore unfinished Todo steps at the next prompt after compaction. Progress updates keep dependency IDs and avoid repeating an unchanged Goal. Workflow-owned plans keep their own reminders.

## [pi-better-harness@0.85.2] - 2026-12-25

- Keep the README logo beside the title and show all eight feature icons at their original size on pi.dev. Each icon links to its feature guide. Demo previews and the package video now load from jsDelivr.

## [pi-better-harness@0.85.1] - 2026-12-25

- Managed SSH logins now time out after 30 seconds unless SSH is waiting for you to enter a password, verification code or other input. Established connections stay open.

## [pi-better-ssh@0.7.2] - 2026-12-25

- `ssh_session open` times out after 30 seconds during silent login. OpenSSH input prompts pause the timer. Answering or ending a prompt starts a fresh 30 seconds. A security key notice keeps the original deadline.

## [pi-better-harness@0.85.0] - 2026-12-24

- Work Navigator shows each worker's model and reasoning effort once. Tool names and token usage update as workers run in Embedded, Direct and Managed modes.
- When Session recap is enabled, press Tab to accept a suggested follow-up in the empty editor. You can edit it before sending or type your own message to dismiss it.
- Workers launched by role or name now select from the same available models shown in the foreground session.

## [pi-better-server@0.21.0] - 2026-12-24

- Support foreground model resolution for role and named agent launches in Managed and Embedded hosts.

## [pi-better-subagents@0.50.0] - 2026-12-24

- Resolve role and named agent models against the foreground session's available models. Restore live tool and usage updates for local workers in Work Navigator. Use Server 0.21.0.

## [pi-better-background-tasks@0.27.5] - 2026-12-24

- Show a worker's model once in the shared Work Navigator while token usage is unavailable. Use Server 0.21.0.

## [pi-better-harness@0.84.0] - 2026-12-22

- Goals now wait when there is no actionable next step. A verified human handoff pauses the workflow, and duplicate results no longer restart it. Use `/goal resume` to recheck work or continue a standalone Goal.

## [pi-better-goal@0.21.0] - 2026-12-22

- Require a fresh cause for each automatic turn and cap automatic sends even when tool output changes. Standalone Goals can record a concrete next action or pause for human input. A scheduler deadline now triggers a recheck.

## [pi-better-server@0.20.4] - 2026-12-22

- Keep the launch context and terminal identity of callback-disabled work so the owning Goal can recognize its result once.

## [pi-better-subagents@0.49.4] - 2026-12-22

- Identify completed work for the owning Goal and leave callback delivery to the existing notification path. Use Server 0.20.4.

## [pi-better-background-tasks@0.27.4] - 2026-12-22

- Link callback-disabled terminal results to the Goal active at launch. A disappearing task alone cannot start another turn. Use Server 0.20.4.

## [pi-better-harness@0.83.3] - 2026-12-21

- Starting Pi uses less CPU in Embedded mode. Background Tasks subscriptions no longer read or watch unrelated Subagent history.

## [pi-better-server@0.20.3] - 2026-12-21

- Skip Subagent directory watches, history scans and log parsing in the shared Embedded reader dedicated to Background Tasks.

## [pi-better-subagents@0.49.3] - 2026-12-21

- Use Server 0.20.3 to avoid duplicate reads of Subagent history when Pi starts.

## [pi-better-background-tasks@0.27.3] - 2026-12-21

- Use Server 0.20.3 to limit shared Embedded subscriptions to Background Tasks data.

## [pi-better-harness@0.83.2] - 2026-12-21

- Reopening Pi can reuse completed task summaries. A single task update no longer triggers extra history scans across open sessions.

## [pi-better-server@0.20.2] - 2026-12-21

- Share verified summaries of completed logs between Embedded readers, including tasks that finish after their last log write. Wait only for pending file watches and keep periodic history repair separate from individual file changes.

## [pi-better-subagents@0.49.2] - 2026-12-21

- Use Server 0.20.2 to reduce repeated log parsing and history scans in Embedded sessions.

## [pi-better-background-tasks@0.27.2] - 2026-12-21

- Use Server 0.20.2 for the shared Embedded runtime.

## [pi-better-harness@0.83.1] - 2026-12-21

- Quitting or reloading Pi avoids scanning unrelated subagent history. Background notification recovery skips unclaimed callbacks.
- Work Navigator refreshes stop prompts when the selected task changes.

## [pi-better-server@0.20.1] - 2026-12-21

- Look up outstanding notification claims by recipient before checking whether a previous writer has exited. Keep the index current across upgrades.
- Protect the shared observation lease during handoff between Embedded hosts.

## [pi-better-subagents@0.49.1] - 2026-12-21

- Check active children of the exiting Pi process without rebuilding the full registry. Pin Server 0.20.1.

## [pi-better-background-tasks@0.27.1] - 2026-12-21

- Avoid scanning fresh completions when recovering notifications after a writer exits. Pin Server 0.20.1.

## [pi-better-harness@0.83.0] - 2026-12-21

- Compatible Embedded windows can switch to a verified build after a Pi package update. Runtime Doctor reports which build each window serves and whether a switch was deferred.
- Work Navigator refreshes the affected view when a task changes and releases observers when the view is hidden. In Ghostty, leaving a control restores the default mouse pointer.

## [pi-better-goal@0.20.2] - 2026-12-21

- Restore the default mouse pointer in Ghostty after leaving a Work Navigator control.

## [pi-better-server@0.20.0] - 2026-12-21

- Compatible Embedded hosts share a renewable SQLite lease to check Background Tasks and Subagents. A host that loses its lease can no longer publish stale results.
- Preserve task ownership and completion identity across updates and recovery. Defer exclusive scheduling when older writers may still be active.

## [pi-better-subagents@0.49.0] - 2026-12-21

- Share writer and process checks across Embedded windows and retain the original owner's control of running Subagents. Pin Server 0.20.0.

## [pi-better-background-tasks@0.27.0] - 2026-12-21

- Share task discovery and recovery checks across Embedded windows. Limit task reads and notifications to interested sessions. Pin Server 0.20.0.

## [pi-better-harness@0.82.1] - 2026-12-20

- Reuse SSH logins across turns, background jobs and verification. The agent can disconnect a login it opened for a completed task without asking for confirmation. Jobs and watches keep the login open between checks.
- Reuse Goal and Task Context display state across redraws and read Embedded Subagent activity incrementally.

## [pi-better-ssh@0.7.1] - 2026-12-20

- Remove the confirmation prompt for `ssh_session disconnect` and protect connections that background tasks still need. You can still disconnect manually in Work Navigator.
- Clean up the private terminal when the SSH pane exits just before tmux reports that the server has stopped.

## [pi-better-server@0.19.1] - 2026-12-20

- Coordinate Embedded Subagent writer checks across foregrounds and deliver activity changes incrementally. Update the bundled background runtime to retain SSH connections across checks.

## [pi-better-subagents@0.48.1] - 2026-12-20

- Read Embedded Subagent activity and notifications incrementally and pin Server 0.19.1.

## [pi-better-background-tasks@0.26.1] - 2026-12-20

- Keep managed SSH connections in use throughout jobs and watches. If a new connection disappears during recovery, you can retry `rebind` without starting the job again. Pin Server 0.19.1.

## [pi-better-goal@0.20.1] - 2026-12-20

- Reuse unchanged Goal display state across panel redraws.

## [pi-better-harness@0.82.0] - 2026-12-20

- Managed SSH now stays in Pi when a key connects without input. The private terminal opens for authentication prompts and returns to Pi after login.
- This release changes the license for first-party code from MIT to MITNC-1.0. It excludes Anthropic and related parties as defined in Section 2. The README badge links to the terms and each package includes `LICENSE`. Earlier releases retain their original terms.

## [pi-better-ssh@0.7.0] - 2026-12-20

- Keep key-based `ssh_session open` in the background. Show the private terminal for OpenSSH prompts and gateways that read directly from the terminal.
- Change the license from MIT to MITNC-1.0. See `LICENSE` for the exclusions.

## [pi-better-server@0.19.0] - 2026-12-20

- Change the license for Server and the bundled Pi Remote plugin from MIT to MITNC-1.0. Include the terms with the plugin and the embedded packages.

## [pi-better-subagents@0.48.0] - 2026-12-20

- Change the license from MIT to MITNC-1.0 and pin Server 0.19.0.

## [pi-better-background-tasks@0.26.0] - 2026-12-20

- Change the license from MIT to MITNC-1.0 and pin Server 0.19.0.

## [pi-better-goal@0.20.0] - 2026-12-20

- Change the license from MIT to MITNC-1.0. See `LICENSE` for the exclusions.

## [pi-better-sandbox@0.17.0] - 2026-12-20

- Change the license from MIT to MITNC-1.0. See `LICENSE` for the exclusions.

## [pi-better-model-router@0.2.0] - 2026-12-20

- Change the license from MIT to MITNC-1.0 and include the full terms in the npm package.

## [pi-better-harness@0.81.4] - 2026-12-19

- When an earlier Goal has all its evidence but still has open Todo steps, repeated reports and status checks now stop after ten retries. `/goal pause` and `/goal resume` control that Goal without replacing the current Todo.

## [pi-better-goal@0.19.8] - 2026-12-19

- Keep the retry limit in effect for remaining detached Todo steps after partial progress, user input, background completion or explicit resume. A completion check during a pause or hold preserves that state until the user resumes the Goal.

## [pi-better-harness@0.81.3] - 2026-12-19

- `/goal clear` removes the cleared workflow Goal and its plan from the current view, including after a reload. The plan file and Goal history remain available.

## [pi-better-goal@0.19.7] - 2026-12-19

- Clearing a workflow Goal prevents a pending handback from restoring it and leaves newer workflow runs alone.

## [pi-better-harness@0.81.2] - 2026-12-17

- Finish a detached Goal's remaining Todo steps with `update_todo({completeDetached:{goalId,step}})` while keeping the newer task and its ledger intact.
- Resume the original workflow run after invoking the same skill again.

## [pi-better-goal@0.19.6] - 2026-12-17

- Restore the original plan on explicit Goal resume. Completing a paused Goal leaves newer workflow runs in place.

## [pi-better-server@0.18.6] - 2026-12-17

- Reuse unchanged recent terminal tasks during running-task inventory checks.

## [pi-better-background-tasks@0.25.2] - 2026-12-17

- Use Server 0.18.6 for background task observation.

## [pi-better-subagents@0.47.3] - 2026-12-17

- Share Server 0.18.6 with Background Tasks 0.25.2.

## [pi-better-harness@0.81.1] - 2026-12-17

- Keep an unfinished Goal active when a later run of the same skill finishes. Reduce repeated database reads when checking recent background tasks.

## [pi-better-goal@0.19.5] - 2026-12-17

- Verify that the active workflow run belongs to the Goal before accepting scheduler completion.

## [pi-better-server@0.18.5] - 2026-12-17

- Reuse the captured supervision directory while a task's launch identity and dependency version are unchanged.

## [pi-better-background-tasks@0.25.1] - 2026-12-17

- Use Server 0.18.5 for background task observation.

## [pi-better-subagents@0.47.2] - 2026-12-17

- Share Server 0.18.5 with Background Tasks 0.25.1.

## [pi-better-harness@0.81.0] - 2026-12-16

- Sign in once with `ssh_session open` and reuse the connection for background jobs and watches. After a disconnect, sign in again and use `bg_task` with `action: "rebind"` to resume observation without repeating the job.

## [pi-better-ssh@0.6.0] - 2026-12-16

- Let Background Tasks use short channels on the owning Pi session's existing SSH connection. Foreground commands remain available during remote builds.

## [pi-better-server@0.18.4] - 2026-12-16

- Update the shared runtime to preserve SSH task recovery information and flag incomplete watch conditions when captured output is truncated.

## [pi-better-subagents@0.47.1] - 2026-12-16

- Use the same Server 0.18.4 runtime as Background Tasks 0.25.0.

## [pi-better-background-tasks@0.25.0] - 2026-12-16

- Pass `ssh.session_id` to spawn or watch over an existing login. Omit `remote.workdir` to use the remote channel's initial directory.
- Resume a verified remote tmux job after reconnecting. Preserve log offsets and UTF-8 text across reads, and expire disconnected watches locally.

## [pi-better-harness@0.80.1] - 2026-12-16

- Managed SSH connections and commands now run without Pi confirmation dialogs. The tmux login screen shows the target and an animated `Connecting...` indicator. OpenSSH still handles host keys, passwords and MFA.

## [pi-better-ssh@0.5.2] - 2026-12-16

- `ssh_session open` starts login directly. The tmux status bar shows the target and animates while you connect. Refresh stops when you return to Pi.
- `remote_bash` on a managed session records the host and account automatically and checks both before every command without prompting. Explicit diagnostics still ask you to confirm the target on first use.

## [pi-better-harness@0.80.0] - 2026-12-16

- Open the Agents tab with `/agents` for the agent catalog or `/subagents` for delegation settings. Existing `/subagents` arguments still work.
- Task updates recover when the first subscription receipt times out on a live connection.

## [pi-better-server@0.18.3] - 2026-12-16

- Retry a timed-out initial subscription and resume receiving updates on the same socket.

## [pi-better-subagents@0.47.0] - 2026-12-16

- Open the shared Agents tab with the catalog or delegation controls selected using `/agents` or `/subagents`.
- Recover task observation after an initial subscription timeout.

## [pi-better-background-tasks@0.24.10] - 2026-12-16

- Resume background updates after a delayed initial subscription receipt.

## [pi-better-harness@0.79.2] - 2026-12-16

- The README now shows package and platform badges and loads three comparison videos only when you click their covers. The terminal demo keeps its original quality in a smaller preview.

## [pi-better-harness@0.79.1] - 2026-12-16

- SSH guidance now recommends a managed session for ongoing work on one host, even with key-based login. Quick checks can still use direct mode.

## [pi-better-ssh@0.5.1] - 2026-12-16

- Guide agents to reuse a matching session for troubleshooting, deployment and repeated verification. A successful login shows how to pass its session ID to `remote_bash`.
- When the user asks only to connect, the guidance tells the agent to stop after login.

## [pi-better-harness@0.79.0] - 2026-12-15

- Pass the ID from `ssh_session open` to `remote_bash` to run approved commands over the same authenticated connection.
- Goal checks the bound plan for changes before accepting scheduler completion and explains why a saved workflow cannot reopen.

## [pi-better-ssh@0.5.0] - 2026-12-15

- Use `remote_bash` with `session_id` for a fresh Bash shell on a managed SSH connection. Each command requires confirmation. A missing connection never triggers a new login.

## [pi-better-goal@0.19.4] - 2026-12-15

- Reject scheduler completion if the bound plan changes during the check, even within the same run.
- Show an error when a skill or its workflow binding prevents reopening a saved Goal. The saved work remains available to retry.

## [pi-better-harness@0.78.0] - 2026-12-15

- Closed SSH sessions now disappear from Work Navigator after 30 seconds. Refreshing the list does not restart the countdown.
- Work Navigator shows an eye for watches and recognized polling loops, and an infinity sign for connected SSH sessions and common dev servers. Ordinary background commands keep `>` in Tree view.
- Harness no longer binds Alt+T. Switch between Compact and Full with the Navigator controls or `/harness-settings tool-output`.

## [pi-better-server@0.18.2] - 2026-12-15

- Update the bundled Work Navigator to distinguish watches and persistent services.

## [pi-better-subagents@0.46.2] - 2026-12-15

- Distinguish watches and persistent services in the shared work list alongside agents.

## [pi-better-background-tasks@0.24.9] - 2026-12-15

- Apply the same 30-second retention to closed SSH connections and finished background tasks.
- Mark running watches, recognized polling loops and development servers in both Navigator layouts. Finished tasks keep their outcome icons.

## [pi-better-harness@0.77.0] - 2026-12-14

- Open a persistent SSH connection with a direct request such as `ssh build.example`. In Work Navigator, press Enter on the SSH row to view the live terminal read-only. Press Esc to return to Pi and keep the connection open.
- Pi now waits until you request a diagnostic to read and confirm the remote hostname and login account.

## [pi-better-ssh@0.4.0] - 2026-12-14

- Skip the connection prompt once for a recognized interactive request that names the exact target. Check local OpenSSH readiness without running a diagnostic on login.
- View the existing terminal read-only from Work Navigator. Request the `terminal` action explicitly for an interactive shell.

## [pi-better-server@0.18.1] - 2026-12-14

- Update the bundled Work Navigator to support read-only SSH views.

## [pi-better-subagents@0.46.1] - 2026-12-14

- Open the read-only SSH view from the shared work list alongside subagents.

## [pi-better-background-tasks@0.24.8] - 2026-12-14

- Show the SSH row's view and disconnect actions. Press Enter to view the session without opening a folded detail.

## [pi-better-harness@0.76.0] - 2026-12-14

- Choose **Agents → Initialize agent models** in `/harness-settings` to review replacements for missing models and save them in one step. Press F2 in the agent list to choose by tier.
- Architect, Researcher and Supervisor now use GPT-6.3 Astra at high effort. Reviewer uses it at medium effort.
- Supported terminals show a horizontal resize cursor on the workflow divider and a hand over clickable Work Navigator controls.
- The saved Goal button now reads `[Goal · Alt+G]` and highlights on hover.

## [pi-better-server@0.18.0] - 2026-12-14

- Save confirmed agent model choices together and reject stale updates across sessions. Use the revised Astra defaults in the shared runtime.

## [pi-better-subagents@0.46.0] - 2026-12-14

- Offer a one-time setup hint for unavailable role models. Preview recommended replacements or select models by tier without overwriting custom choices.
- Update Architect, Reviewer, Researcher and Supervisor to GPT-6.3 Astra. Show a hand pointer over interactive Work Navigator rows and controls.

## [pi-better-background-tasks@0.24.7] - 2026-12-14

- Show a hand pointer on clickable Work Navigator controls and use Server 0.18.0.

## [pi-better-goal@0.19.3] - 2026-12-14

- Keep model setup and shared pointer handling available when Goal loads the settings menu and navigator panels.

## [pi-better-sandbox@0.16.2] - 2026-12-14

- Include agent model initialization when Sandbox loads the shared settings menu.

## [pi-better-harness@0.75.3] - 2026-12-14

- Keep running Embedded subagents visible in Tree and Flat views. The main row continues to show the foreground model and context usage. (#1265)

## [pi-better-server@0.17.6] - 2026-12-14

- Keep the internal launch host from replacing the foreground Work Navigator provider. (#1265)

## [pi-better-subagents@0.45.6] - 2026-12-14

- Preserve the foreground worker list when the Embedded host starts. (#1265)

## [pi-better-background-tasks@0.24.6] - 2026-12-14

- Use the same Server 0.17.6 runtime as Subagents and Harness. (#1265)

## [pi-better-harness@0.75.2] - 2026-12-14

- Show active workers alongside Background Tasks, Todo and Goal in the work navigator across Embedded, Managed and Direct sessions. Goal waits while either kind of work is running.
- Keep task updates flowing after a session switch times out. Reduce delays when quitting interactive Pi on macOS.

## [pi-better-server@0.17.5] - 2026-12-14

- Send the foreground session updates when its branch gains or loses an Embedded worker. Restore the last confirmed subscription after a switch times out.
- Defer native file watcher cleanup when interactive Pi exits on macOS.

## [pi-better-subagents@0.45.5] - 2026-12-14

- Share active Embedded and Direct worker status between Goal and the work navigator. Open worker details and request a stop from the navigator.

## [pi-better-background-tasks@0.24.5] - 2026-12-14

- Recover task updates after a subscription switch times out and release interactive sessions promptly on macOS.

## [pi-better-harness@0.75.1] - 2026-12-14

- Keep Goal, Todo and the work navigator visible when an embedded subagent starts. Scrolling panels stay in the foreground conversation.
- Restore task updates and completion notifications after a read worker fails during initial subscription or a session switch.

## [pi-better-server@0.17.4] - 2026-12-14

- Retry the initial subscription with its original scope. Wait for pending session switches before restoring the accepted subscription.
- Keep embedded print sessions from taking over the foreground navigator.

## [pi-better-subagents@0.45.4] - 2026-12-14

- Keep foreground panels visible during embedded launches and restore updates for the correct session after a read worker restarts.

## [pi-better-background-tasks@0.24.4] - 2026-12-14

- Preserve the active task list and recover notifications for the selected session after a read worker restarts.

## [pi-better-goal@0.19.2] - 2026-12-14

- Keep the Goal panel attached to the foreground conversation when an embedded subagent starts.

## [pi-better-harness@0.75.0] - 2026-12-13

- Share a versioned Server build across Pi sessions. Reuse prepared releases and precompile extension entrypoints before packing. Installation checks the artifacts and can compile missing local builds. (#1257)
- Keep the original Goal's required Todo steps, acceptance criteria and ledger checks after switching tasks.
- Remove only registered components during uninstall, including Model Router from older installations.
- Include SSH 0.3.0 with interactive login and bastion menu sessions.

## [pi-better-server@0.17.3] - 2026-12-13

- Prepare the shared runtime in the background after installation. npm can finish while preparation runs.
- Keep unverified cleanup records for later recovery without blocking idle shutdown, restart or upgrade. Preserve subscriptions after a rejected switch and refuse restarts with legacy controllers attached.
- Improve macOS change detection, recover missing socket directories and support tar in nonstandard locations.

## [pi-better-subagents@0.45.3] - 2026-12-13

- Ship a precompiled extension and use Server 0.17.3 with shared runtime builds.

## [pi-better-background-tasks@0.24.3] - 2026-12-13

- Ship a precompiled extension and use Server 0.17.3 with shared runtime builds.

## [pi-better-goal@0.19.1] - 2026-12-13

- Include a precompiled Goal entrypoint for Harness startup.

## [pi-better-sandbox@0.16.1] - 2026-12-13

- Include a precompiled Sandbox entrypoint for Harness startup.

## [pi-better-ssh@0.3.0] - 2026-12-13

- Add `/ssh-login` and `ssh_menu_session` for interactive access and bastion diagnostics. Keep existing `ssh_session` support and ship a precompiled entrypoint.

## [pi-better-harness@0.74.2] - 2026-12-13

### Fixed

- Installing or updating Harness no longer waits for Server to download Node or activate a daemon. A runtime download timeout can no longer roll back the npm install.

## [pi-better-server@0.17.2] - 2026-12-13

- Remove the npm postinstall hook. Managed startup can prepare the runtime on demand. Use `pi-better-server-install` to prepare or activate it explicitly.

## [pi-better-subagents@0.45.2] - 2026-12-13

- Pin Server 0.17.2 to defer runtime setup until needed.

## [pi-better-background-tasks@0.24.2] - 2026-12-13

- Pin Server 0.17.2 to defer runtime setup until needed.

## [pi-better-harness@0.74.1] - 2026-12-13

### Fixed

- Send `compaction_trigger` directly on OpenAI Responses routes for manual and automatic compaction. Gateways that accept the trigger receive the conversation once. Codex keeps its dedicated endpoint first. (#1248)
- Update Server, Subagents and Background Tasks together so transcript replacements refresh only the affected run's detail subscribers when the task list is unchanged.

## [pi-better-server@0.17.1] - 2026-12-13

- Route transcript-only updates by run ID and avoid sweeping the scope cache on each subscription lookup.

## [pi-better-subagents@0.45.1] - 2026-12-13

- Pin Server 0.17.1 for scoped transcript updates.

## [pi-better-background-tasks@0.24.1] - 2026-12-13

- Pin Server 0.17.1 to share the runtime with Subagents 0.45.1.

## [pi-better-harness@0.74.0] - 2026-12-13

### Added

- Join the [Agentier Discord community](https://agentier.app/community) for Pi Better Harness support, feature discussions, and workflow examples. (#1186)
- Explore instruction experiments and discovered cases in the Experiments Console.
- Manage persistent SSH sessions from Background Tasks. (#1239)

### Changed

- Require Pi 1.0.0 or newer and Node.js 22.19 or newer. Upgrade Pi before installing this Harness version or its standalone extensions.
- Agents Settings acceptance now uses the configured Harness CLI for the keyboard reset journey, unless an Agents-specific CLI is set.
- Restore fullscreen tool-name animation on Pi hosts that cache child rows. The selected tool must be visible for the animation to run.
- Pin Harness to Goal 0.19.0 so npm replaces the older bundled Goal when updating an existing installation.
- Install the exact Background Tasks and Subagents versions as npm dependencies of Harness. Harness still loads both extensions by default and keeps running sessions on their original runtime generation across updates.

### Known limitations

- On macOS, subscribers can take more than one second to discover a newly created run directory or show an edit to an already-completed run. With 4,416 archived runs and ten subscribers, two of five edits took 1.77 s and 2.50 s to appear.

## [pi-better-server@0.17.0] - 2026-12-13

- Support scoped Supervisor investigations, recorded findings, and approved steering delivery.
- Improve Pi 1.0 session activation and extension registration.
- Known limitation on macOS: newly created run directories and edits to already-completed runs can take more than one second to appear in subscriptions.

## [pi-better-subagents@0.45.0] - 2026-12-13

- Support scoped Supervisor investigations and follow-ups, including recorded findings and approved advice.
- Use the shared Embedded runtime for installed Windows Harness Auto mode.

## [pi-better-background-tasks@0.24.0] - 2026-12-13

- Manage persistent SSH sessions from Background Tasks. (#1239)
- Protect retained task history during cleanup and use the shared Embedded runtime for installed Windows Harness Auto mode.

## [pi-better-sandbox@0.16.0] - 2026-12-13

- Require Pi 1.0.0 or newer and Node.js 22.19 or newer.
- Fix permissions row selection with Pi system themes.

## [pi-better-goal@0.19.0] - 2026-12-13

- Version the standalone Goal payload so upgrades replace the older copy bundled with Harness.
- Require Pi 1.0.0 or newer and Node.js 22.19 or newer.

## [pi-better-ssh@0.2.0] - 2026-12-13

- Manage persistent SSH sessions through Background Tasks, with support for OpenSSH target aliases and jump aliases. (#1239)
- Require Pi 1.0.0 or newer and Node.js 22.19 or newer.

## [pi-better-harness@0.73.1] - 2026-12-10

- Bundle the smaller Background Tasks package.

## [pi-better-background-tasks@0.23.5] - 2026-12-10

- Reduce npm download size while preserving existing module paths and TypeScript declarations.

## [pi-better-harness@0.73.0] - 2026-12-08

- Restart the local Harness server from the `/harness-server` menu or with `/harness-server restart`. Attached native sessions reconnect when the replacement is ready.

## [pi-better-server@0.16.0] - 2026-12-08

- Support graceful local server restart. Native clients retry announced replacements beyond 30 seconds and verify the new server instance before restoring the session.

## [pi-better-subagents@0.44.4] - 2026-12-08

- Use Server 0.16.0 for managed sessions.

## [pi-better-background-tasks@0.23.4] - 2026-12-08

- Use Server 0.16.0 for managed tasks.

## [pi-better-harness@0.72.0] - 2026-12-08

### Added

- Enable Supervisor for selected running Pi sessions from the Web Console. Removing a session stops new diagnoses and invalidates undelivered stall advice. (#1131)
- Preserve the files used by a running Pi session when the installed Harness package is upgraded or rolled back. (#1128)

## [pi-better-server@0.15.0] - 2026-12-08

### Added

- Apply Supervisor session selection to diagnostics, on-demand reviews, and steering delivery. (#1131)
- Keep existing runtime generations available while sessions and workers still use them. (#1128)

## [pi-better-background-tasks@0.23.3] - 2026-12-08

- Respect Supervisor session selection for CI observation recovery and use Server 0.15.0. (#1131)

## [pi-better-subagents@0.44.3] - 2026-12-08

- Use Server 0.15.0 so managed clients share the runtime that applies Supervisor session selection. (#1131)
- Keep workers on the package generation inherited from their parent session during upgrades and rollback. (#1128)

## [pi-better-harness@0.71.2] - 2026-12-07

- Update the managed Server and bundled task extensions to support stable Node 22.19+ in the Node 22 line and stable Node 24 or newer. (#1103)

## [pi-better-server@0.14.2] - 2026-12-07

- Select a compatible managed Node version instead of requiring a fixed patch release. Verify official distributions, reuse verified archives and keep SQLite queries compatible with Node 22. (#1103)

## [pi-better-subagents@0.44.2] - 2026-12-07

- Launch managed workers on supported Node 22 versions and use the updated Server for offline reconnect and recovery. (#1103)

## [pi-better-background-tasks@0.23.2] - 2026-12-07

- Use the shared Server 0.14.2 runtime so Background Tasks and Subagents reconnect to the same verified Node build. (#1103)

## [pi-better-harness@0.71.1] - 2026-12-07

- Reduce the pause after pressing Enter on the first prompt and when opening Agents settings by avoiding subagent registry scans. (#1099)

## [pi-better-server@0.14.1] - 2026-12-07

- Use the active child index during shutdown and reuse the parent index when rebuilding it. (#1099)

## [pi-better-subagents@0.44.1] - 2026-12-07

- Read live occupancy only when needed for capacity checks. Prompt preparation and the Agents settings page now read configuration directly. (#1099)

## [pi-better-background-tasks@0.23.1] - 2026-12-07

- Pin the shared server to 0.14.1 so Background Tasks and Subagents use the same runtime.

## [pi-better-harness@0.71.0] - 2026-12-07

- Replace the local managed server during npm upgrades and reconnect compatible foreground Pi clients on their next tool call. Independent background commands continue. Clients already running older extension code need one restart. (#1096)
- Export Runtime Doctor reports and inspect Supervisor decisions, reminders and PR progress in Harness Web. (#1090, #1091, #1095)

## [pi-better-server@0.14.0] - 2026-12-07

- Replace the verified local daemon without waiting for hosted turns. Persist ownership transfers so clients can reconnect after one or more upgrades. (#1096)

## [pi-better-subagents@0.44.0] - 2026-12-07

- Reconnect catalog, observation and launch clients after verified managed server replacements. (#1096)

## [pi-better-background-tasks@0.23.0] - 2026-12-07

- Reconnect to the verified replacement server for task observations and new commands. (#1096)

## [pi-better-goal@0.18.11] - 2026-12-07

- Update shared commands and settings for the Web Supervisor and Runtime Doctor. (#1091, #1095)

## [pi-better-sandbox@0.15.9] - 2026-12-07

- Update shared commands and settings for the Web Supervisor and Runtime Doctor. (#1091, #1095)

## [pi-better-harness@0.70.0] - 2026-12-07

### Added

- Read conversations and change appearance in Harness Web. (#1089)
- Manage Supervisor settings and review recorded stall events in the Web Console. (#1087, #1088)

### Fixed

- Allow managed server upgrades to proceed when a completed assignment retains a published worker claim, including after the worker consumed its wait. (#1092)

## [pi-better-server@0.13.0] - 2026-12-07

- Record Supervisor stall events for review in the Web Console. (#1088)
- Preserve terminal worker claims across upgrades while handing off running background tasks. (#1092)

## [pi-better-subagents@0.43.2] - 2026-12-07

- Pin the managed server with Supervisor event support and the terminal-claim upgrade fix. (#1088, #1092)

## [pi-better-background-tasks@0.22.2] - 2026-12-07

- Pin the managed server that can take over a running task when another assignment has finished with a retained worker claim. (#1092)

## [pi-better-goal@0.18.10] - 2026-12-07

- Sync the shared assignment reader with the managed server's terminal-claim handling. (#1092)

## [pi-better-sandbox@0.15.8] - 2026-12-07

- Sync the settings page with the move of Supervisor settings to the Web Console. (#1087)

## [pi-better-harness@0.69.1] - 2026-12-06

### Changed

- Harness now chooses each task component's runtime mode once per Pi process. Restart Pi after changing modes.

### Fixed

- Clearing a Background callback leaves unrelated history pages idle. Opening a project through a symlink now shows failure changes only for tasks visible in that history.
- An active Goal resumes its pending continuation when the host becomes available again.

## [pi-better-server@0.12.1] - 2026-12-06

### Fixed

- Keep Background callback updates scoped to their parent. Count legacy and durable history revisions according to the workspace used by the query.
- Bound refresh work during Managed launches and report where a snapshot request reached its deadline.

## [pi-better-subagents@0.43.1] - 2026-12-06

### Changed

- Use the runtime mode selected at startup for Subagent launches and the updated Server for Managed work.

## [pi-better-background-tasks@0.22.1] - 2026-12-06

### Changed

- Background Tasks use the runtime mode selected at startup and the updated Server for Managed task history.

## [pi-better-goal@0.18.9] - 2026-12-06

### Fixed

- Retain a pending Goal continuation while background activity is unverified or the host is busy. Deliver it once when the owning session becomes eligible, subject to its deadline.

## [pi-better-harness@0.69.0] - 2026-12-06

### Added

- Run `pi-better-doctor` or `/harness-doctor` to inspect runtime archives, cache selection, launcher availability, and effective execution modes. The default report is read-only and redacts account details. Use `--probe` to opt into bounded launch checks.
- Set a default runtime mode for the Harness and override it separately for Subagents and Background Tasks. Existing work stays with the backend that started it.
- Choose Compact or Full tool output in the Navigator. Supervisor can review merge-queue workflows when their observed state diverges from delivery rules.

### Changed

- Background Tasks can run directly under the foreground Pi session. Auto mode can switch to Direct when Managed confirms that it did not admit the work.
- The Server package stores one compressed runtime source shared across supported platforms. Subagents and Background Tasks verify the assembled archive before starting it.
- On native Windows, required sandbox confinement refuses the operation before starting it. The updated diagnostics explain why and show the setting for explicitly unconfined work.

### Fixed

- On Windows, refuse direct launches of command scripts whose required wrapper is unavailable.

## [pi-better-server@0.12.0] - 2026-12-06

### Added

- Runtime Doctor reports archive, cache, launcher, and execution mode diagnostics for the installed runtime.

### Changed

- Ship one compressed source archive plus a build header for each supported platform. Task clients verify the same assembled archive and can still read the previous layout.
- Let verified Background Task runners survive a Server upgrade and reconnect to their recorded owner.

## [pi-better-subagents@0.43.0] - 2026-12-06

### Changed

- Subagents inherit the Harness runtime mode unless a component override or launch request selects another mode. Auto can fall back to Direct when the Managed runtime rejects a Windows cache before admitting the launch.
- Verify the runtime assembled from the pinned Server package. The Navigator shows the provider's current row and supports the Compact and Full tool styles.

## [pi-better-background-tasks@0.22.0] - 2026-12-06

### Added

- Run background tasks in Direct mode under the foreground Pi session. Auto selects Direct after confirmed Managed non-admission when the launch policy allows it. Existing tasks stay with their recorded backend after settings change.

### Changed

- Verify the runtime assembled from the pinned Server package and reconnect to verified task runners after a Server upgrade.

## [pi-better-sandbox@0.15.7] - 2026-12-06

### Fixed

- Keep Unix runtime read exceptions out of the Windows file policy and clarify the diagnostics when native Windows confinement is unavailable.

## [pi-better-goal@0.18.8] - 2026-12-06

### Changed

- Update standalone Goal to use the shared Harness settings and runtime mode controls.

## [pi-better-harness@0.68.4] - 2026-12-06

### Changed

- Install the smaller shared Server package with Subagents and Background Tasks.

## [pi-better-server@0.11.13] - 2026-12-06

### Changed

- Share compressed runtime source across all five supported platforms, reducing the npm download by about 71%.

## [pi-better-subagents@0.42.1] - 2026-12-06

### Changed

- Use the smaller pinned Server package and verify the runtime archive for the current platform.

## [pi-better-background-tasks@0.21.22] - 2026-12-06

### Changed

- Use the smaller pinned Server package and verify the runtime archive for the current platform.

## [pi-better-harness@0.68.3] - 2026-12-05

### Changed

- The Todo, Subagents and Background Tasks comparisons now use 1080p animated WebP previews from the original 60 fps recordings. Each preview links to its MP4, with a text playback link available while the image loads.

## [pi-better-harness@0.68.2] - 2026-12-05

### Changed

- The package README opens with a looping 1080p terminal demo encoded at 60 fps. Click it for the original 120 fps recording. The README ends with the MIT license.

## [pi-better-harness@0.68.1] - 2026-12-05

### Changed

- Open the terminal demo from the top of the package README. Platform badges sit below the recording, followed by installation instructions and three feature demos.
- Compare eight Harness features in an illustrated reference with links to each feature's behavior and configuration.

## [pi-better-harness@0.68.0] - 2026-12-04

### Changed

- Choose managed, direct or automatic execution for Subagents. The bundled runtime includes the Windows cache and Git Bash startup fixes.
- Model instruction templates appear in the system prompt under `model_instructions`.

## [pi-better-server@0.11.12] - 2026-12-04

### Fixed

- Select a verified Windows runtime cache and recognize Windows system paths in workers started from Git Bash.
- Keep subscriptions attached when a task transcript exceeds the detail size limit. Recheck retained workspace aliases asynchronously.

## [pi-better-subagents@0.42.0] - 2026-12-04

### Changed

- Select managed, direct or automatic execution for each launch. Fix Git Bash startup and preserve a readable task transcript when another assignment is unverified.

## [pi-better-background-tasks@0.21.21] - 2026-12-04

### Fixed

- Use the updated Windows runtime selection and scope transcript and workspace checks to active readers.

## [pi-better-goal@0.18.7] - 2026-12-04

### Changed

- Open prompt settings in the Web console from the shared Harness settings page.

## [pi-better-sandbox@0.15.6] - 2026-12-04

### Changed

- Use the shared Web prompt settings entry. The Windows tests exercise sandbox admission through registered tools.

## [pi-better-harness@0.67.3] - 2026-12-04

### Fixed

- Play the Todo demo in the Pi gallery or select any of the three animated README previews to watch its full recording.

## [pi-better-harness@0.67.2] - 2026-12-04

### Changed

- npm and pi.dev now use the GitHub homepage README with three feature recordings and the installation guide.

## [pi-better-harness@0.67.1] - 2026-12-04

### Changed

- The package README opens with a 12-second terminal demo and links to installation, the feature index and the extension comparison.

## [pi-better-harness@0.67.0] - 2026-12-04

### Changed

- Use **Prompts → Model instruction templates** in the local Web console to browse the official Codex text and enable it for matching OpenAI models. Changes apply on the next prompt.
- Open **Manage prompts** from a Web-enabled Pi session to edit Harness instructions, manage revisions and connect the session for replay. The terminal Prompt manager has been removed.

## [pi-better-harness@0.66.1] - 2026-12-04

### Changed

- Pi starts the local task server in the background. You can enter a prompt while the server starts, and the first task reuses the connection.

## [pi-better-server@0.11.11] - 2026-12-04

### Changed

- Verify and stage the pinned runtime in a worker thread when a Pi extension starts the server. Concurrent requests from Subagents and Background Tasks share the startup.

## [pi-better-subagents@0.41.13] - 2026-12-04

### Changed

- Connect to the server after Pi opens and subscribe when a fresh session needs task updates. Restored sessions resume their subscriptions in the background.
- Refresh the Navigator transcript when the conversation changes during a detail read.

## [pi-better-background-tasks@0.21.20] - 2026-12-04

### Changed

- Join a cold server startup already in progress and run runtime installation off the foreground Pi thread.

## [pi-better-harness@0.66.0] - 2026-12-04

### Changed

- Open **OpenAI Optimization** in `/harness-settings` to change two independent switches. **Responses compaction** defaults to On. **Model instruction (Beta)** defaults to Off and applies to the next prompt for a matching OpenAI model.
- Edit Subagent settings directly under **Agents**. Open **Sandbox** from its own tab. Settings stay in a fixed-height menu with grouped rows and arrow-key scrolling.
- Click the layout switch at the right edge of the Navigator to change between **Flat** and **Tree**, or press **v** while the Navigator has focus.

## [pi-better-server@0.11.10] - 2026-12-04

### Changed

- Use the grouped settings menu for the Remote extension and include the updated Subagents and Sandbox settings in the packaged runtime.

## [pi-better-subagents@0.41.12] - 2026-12-04

### Changed

- Edit delegation, concurrency, run limits, and skills directly in the **Agents** tab. Switch layouts on the Navigator itself.

## [pi-better-background-tasks@0.21.19] - 2026-12-04

### Changed

- Switch between Flat and Tree on the Navigator and browse Background settings in the shared scrolling menu.

## [pi-better-sandbox@0.15.5] - 2026-12-04

### Changed

- Open Sandbox settings from their own tab. Scroll through permissions, protected paths, and diagnostics in a fixed-height menu.

## [pi-better-goal@0.18.6] - 2026-12-04

### Changed

- Use the shared scrolling menu for Goal execution settings. The execution controls support the existing keyboard shortcuts.

## [pi-better-harness@0.65.2] - 2026-12-04

### Changed

- Interactive Pi sessions fold tool calls by default. Choose **Normal** under **Tool output** in `/harness-settings` to see full output. Harness respects saved preferences.

## [pi-better-harness@0.65.1] - 2026-12-04

### Fixed

- Preserve a successful detached assignment when Windows reports that its worker exited before the managed service receives the exit callback (#917).

## [pi-better-server@0.11.9] - 2026-12-04

### Fixed

- Let the worker's exit observer commit its assignment outcome when a health check sees the process disappear first (#1007).

## [pi-better-subagents@0.41.11] - 2026-12-04

### Fixed

- Keep the retained result of a successful assignment available after the foreground exits (#1007).

## [pi-better-background-tasks@0.21.18] - 2026-12-04

### Changed

- Use Server 0.11.9 alongside Subagents and Harness.

## [pi-better-harness@0.65.0] - 2026-12-04

### Added

- Load the official Codex instructions for a matching OpenAI model and keep the release pinned across compaction, resume, and forks (#1012).
- Browse the original template text by release and model in **Prompts → Model templates**, or inspect the last template loaded by a connected session (#1013).

## [pi-better-server@0.11.8] - 2026-12-04

### Added

- Load the installed Harness model prompt in isolated subagents started by the managed runtime (#1012).

## [pi-better-subagents@0.41.10] - 2026-12-04

### Added

- Load the Harness model prompt in new isolated workers and retain the extension list of existing continuations (#1012).

## [pi-better-background-tasks@0.21.17] - 2026-12-04

### Changed

- Use the same Server 0.11.8 runtime as Harness and Subagents.

## [pi-better-harness@0.64.0] - 2026-12-04

### Changed

- Open the tabbed settings menu with `/harness-settings` or `/better-harness-settings`. The direct `/goal` and `/subagents` commands remain available. Other extension actions are under settings.
- With Web UI enabled, open the personal agent defaults editor or prompt editor from the first row of Agents or Prompts.

## [pi-better-goal@0.18.5] - 2026-12-04

### Fixed

- Keep a Goal active when its workflow binds a different plan or run while the scheduler checks completion. Goal settings are available in the shared tabbed menu.

## [pi-better-server@0.11.7] - 2026-12-04

### Fixed

- Refresh background workspace aliases independently, report a failed resolution only to the affected scope, and restart history pagination when the physical directory changes.
- Open remote session actions from the Remote settings tab.

## [pi-better-subagents@0.41.9] - 2026-12-04

### Changed

- Group agent configuration in Harness settings, retain the direct subagents command and ship the client for Server 0.11.7.

## [pi-better-background-tasks@0.21.16] - 2026-12-04

### Changed

- Move background task actions to the tabbed settings menu and ship the client for Server 0.11.7.

## [pi-better-sandbox@0.15.4] - 2026-12-04

### Changed

- Open sandbox policies, activation and diagnostics through the Agents settings tab.

## [pi-better-harness@0.63.6] - 2026-12-03

### Fixed

- Bundle the native Windows x64 runtime and the subagent launcher fix. Workers use Pi's installed CLI and start with hidden console windows (#921, #1002).
- Include the fix for confined application launches under standalone Pi (#1003).

## [pi-better-server@0.11.6] - 2026-12-03

### Added

- Ship the native Windows x64 runtime archive and distinguish unsupported hosts from damaged installations (#921, #1008).

### Fixed

- Resolve the installed Pi CLI when launching a Windows worker and hide its bootstrap and nested CLI windows (#1002).

## [pi-better-subagents@0.41.8] - 2026-12-03

### Fixed

- Launch the installed Pi CLI through Node on Windows, including installations in paths with spaces. Use the matching Server 0.11.6 runtime (#1002).

## [pi-better-background-tasks@0.21.15] - 2026-12-03

### Changed

- Use Server 0.11.6 and its Windows x64 runtime archive (#921).

## [pi-better-sandbox@0.15.3] - 2026-12-03

### Fixed

- Run confined applications with the standalone Pi executable (#1003).

## [pi-better-harness@0.63.5] - 2026-12-03

### Fixed

- Bundle the fix for requests that Basalt and llama.cpp rejected when the background watch tools were available (#991).

## [pi-better-server@0.11.5] - 2026-12-03

### Fixed

- Accept the updated watch schemas while preserving the schema digest used by older Background Tasks clients (#991).

## [pi-better-subagents@0.41.7] - 2026-12-03

### Changed

- Use Server 0.11.5 so Subagents and Background Tasks share the same runtime.

## [pi-better-background-tasks@0.21.14] - 2026-12-03

### Fixed

- Use a grammar-compatible JSON path pattern in `bg_task_watch` and `bg_task` so grammar-constrained backends can accept requests that include these tools (#991).

## [pi-better-harness@0.63.4] - 2026-12-01

### Fixed

- Update the shared Server and task extensions to recover archived task status after temporary metadata disappears and show complete status diagnostics.

## [pi-better-server@0.11.4] - 2026-12-01

### Fixed

- Recheck a task whose temporary metadata disappears during snapshot verification. When its durable archive is available, publish the verified archived result.

## [pi-better-subagents@0.41.6] - 2026-12-01

### Fixed

- Show the full status diagnostic in task details and wrap long file paths across lines.

## [pi-better-background-tasks@0.21.13] - 2026-12-01

### Fixed

- Include the shared Navigator update and use Server 0.11.4 for task status.

## [pi-better-harness@0.63.3] - 2026-11-30

### Fixed

- Update the shared Server and task packages so a slow terminal log can finish processing and a stalled log worker can recover.

## [pi-better-server@0.11.3] - 2026-11-30

### Fixed

- Recover the terminal log worker after a timeout. A long scan that keeps making progress can finish without repeatedly restarting the task inventory.

## [pi-better-subagents@0.41.5] - 2026-11-30

### Fixed

- Keep the manager's authority to process terminal logs after a stalled worker exits. Renew the verification deadline when a scan advances.

## [pi-better-background-tasks@0.21.12] - 2026-11-30

### Fixed

- Use Server 0.11.3 for shared task status and upgrade checks.

## [pi-better-harness@0.63.2] - 2026-11-30

### Fixed

- Update the shared server, Subagents, and Background Tasks together. Extension updates can complete while a previous server upgrade waits for active work.

## [pi-better-server@0.11.2] - 2026-11-30

### Fixed

- Let npm finish when another server upgrade is waiting for active work. The latest queued local install activates after the earlier upgrade releases the daemon.

## [pi-better-subagents@0.41.4] - 2026-11-30

### Fixed

- Pin Server 0.11.2 so standalone Subagents installations use the queued local update.

## [pi-better-background-tasks@0.21.11] - 2026-11-30

### Fixed

- Pin Server 0.11.2 so standalone Background Tasks installations use the queued local update.

## [pi-better-harness@0.63.1] - 2026-11-30

### Fixed

- Install Goal 0.18.4 in both install modes. A plain Goal can inspect and finish its existing checklist while another workflow owns planning.
- Uninstall removes the components registered in the selected scope, including on older installations that predate the shared Server package.

## [pi-better-goal@0.18.4] - 2026-11-30

### Fixed

- Keep a Goal paused when its skill alias points to a different coordinator. Restoring the original binding makes it resumable.

## [pi-better-server@0.11.1] - 2026-11-30

### Fixed

- Forward the remote-session opt-in to the tmux companion on attach.
- Deliver durable background updates to sessions opened through workspace symlinks and retain access to their legacy tasks.
- Retry a transcript read when the run log changes during indexing and refresh cached transcripts after log replacement.

## [pi-better-subagents@0.41.3] - 2026-11-30

### Fixed

- Use Server 0.11.1 for live transcript reads and log replacement.

## [pi-better-background-tasks@0.21.10] - 2026-11-30

### Fixed

- Use Server 0.11.1 for background notifications in symlinked workspaces.

## [pi-better-harness@0.63.0] - 2026-11-30

### Changed

- Include the shared server in both Harness install modes. Set `PI_BETTER_SERVER_ENABLE_REMOTE=1` before starting Pi to enable `/remote`, `/detach` and `pi-remote`.

## [pi-better-server@0.11.0] - 2026-11-30

### Changed

- Ship one verified task runtime archive per supported platform for both standalone task packages. Remote session commands now require `PI_BETTER_SERVER_ENABLE_REMOTE=1`. Previously transferred local transcripts retain their ownership protection.

## [pi-better-subagents@0.41.2] - 2026-11-30

### Changed

- Load the runtime archive from the pinned shared server package and verify it against the Subagents manifest.

## [pi-better-background-tasks@0.21.9] - 2026-11-30

### Changed

- Load the runtime archive from the pinned shared server package and verify it against the Background Tasks manifest.

## [pi-better-harness@0.62.0] - 2026-11-30

### Added

- Open Sessions in the opt-in Web UI to interact with a local Pi terminal at its original size. Both the terminal and browser share the same Work Navigator, keyboard input and conversation. Closing the last console tab releases the connection.
- Browse host prompts, agents, skills, tools and MCP servers without selecting a session. Skills show their loading paths or packages, Tools groups start collapsed, and MCP servers that support OAuth can be authenticated from the console.
- Preview prompt modules as separate Markdown sections while editing.

## [pi-better-harness@0.61.4] - 2026-11-29

### Fixed

- A saved Goal shows **Resume** in the Todo panel, even without a checklist. Click it or press Alt+G to start the Goal.
- `update_todo` reports whether the Goal is saved or running. If auto-start needs completion criteria, the reply names `goal.doneWhen` and shows the manual start command.

## [pi-better-goal@0.18.3] - 2026-11-29

### Fixed

- Report the execution state to Harness when it saves a Goal, including why an automatic start was skipped and how to start manually.

## [pi-better-harness@0.61.3] - 2026-11-29

### Fixed

- Open **Skill exposure** in Subagent settings to choose all skills, no skills, or only selected skills. Choosing selected skills opens the checkbox list.

## [pi-better-subagents@0.41.1] - 2026-11-29

### Fixed

- Choose any of the three skill loading modes from the **Skill exposure** row. The choice applies to new subagents in the current session. Press Ctrl+S to save it as the default.

## [pi-better-server@0.10.2] - 2026-11-29

### Changed

- Include the three skill loading options in the managed Subagent settings page.

## [pi-better-background-tasks@0.21.8] - 2026-11-29

### Changed

- Bundle the same managed runtime as Subagents 0.41.1 and Server 0.10.2.

## [pi-better-harness@0.61.2] - 2026-11-29

### Changed

- Align the opt-in local console with its approved screen designs. The Server overview shows runtime and upgrade status alongside hosted sessions. Prompts provides a module list, a focused editor and a composed preview.

## [pi-better-server@0.10.1] - 2026-11-29

### Fixed

- Installing the Server in Pi's npm directory stages its managed runtime and requests a live upgrade. A cancelled preparation can be superseded after the installer verifies the previous owner. Background tasks can continue while an upgrade waits for idle sessions.

## [pi-better-harness@0.61.1] - 2026-11-29

### Fixed

- Reopening a completed Goal restores the workflow plan bound after its most recent handback and resume. Bundles Goal 0.18.2.

### Changed

- Carry the workflow's acceptance criteria into worker assignments.

## [pi-better-goal@0.18.2] - 2026-11-29

### Fixed

- Restore the resumed workflow run when reopening a Goal after handback.

## [pi-better-harness@0.61.0] - 2026-11-29

### Added

- Manage prompt revisions from the Pi Prompt manager. For local testing, run `PI_HARNESS_WEB_UI=1 pi-better-harness web` to inspect the daemon, view sessions and try prompt experiments in the browser. Web commands, browser actions and session sharing are disabled by default.

## [pi-better-server@0.10.0] - 2026-11-29

### Added

- Support read-only session frames and inventory queries for the local Harness console.

## [pi-better-subagents@0.41.0] - 2026-11-29

### Added

- Let the local Harness console inspect the agent catalog available to a connected session.

## [pi-better-harness@0.60.0] - 2026-11-28

### Changed

- Mark Dynamic Workflow, Harness Instructions and Supervisor Mode as beta in Harness settings. Automatic dynamic workflows now use On and Off. Existing Adaptive preferences map to On.
- Sequential dynamic workflows use the full Todo width. Branches and review loops keep their diagram and support short node labels.
- Session recaps show the summary and optional next step together in the transcript. Running background children use a single `>` in Work Navigator.
- Include the modular Harness instructions and prompt replay tools from the main branch.

## [pi-better-server@0.9.0] - 2026-11-28

### Changed

- Run managed Pi sessions with Pi 1.7.0.

## [pi-better-background-tasks@0.21.7] - 2026-11-28

### Changed

- Show running child tasks with a single `>` aligned with completed tasks.

## [pi-better-subagents@0.40.3] - 2026-11-28

### Changed

- Use a single `>` for running background children in the shared Work Navigator.

## [pi-better-harness@0.59.3] - 2026-11-28

### Fixed

- Bundled Subagents now waits up to two minutes for a managed launch receipt, so a batch that takes longer than five seconds can report which workers started.

## [pi-better-subagents@0.40.2] - 2026-11-28

### Fixed

- Keep the launch grant available while waiting up to two minutes for a batch receipt. Previously, a five-second timeout could revoke the grant between workers.

## [pi-better-background-tasks@0.21.6] - 2026-11-28

### Changed

- Update the bundled shared client with the managed subagent launch timeout. Background task reads retain their five-second timeout.

## [pi-better-server@0.8.6] - 2026-11-28

### Fixed

- Allow two minutes for a managed subagent launch receipt. Ordinary runtime requests keep their five-second timeout.

## [pi-better-harness@0.59.2] - 2026-11-28

### Fixed

- The bundled runtime recovers when a task archive changes during snapshot verification, even if the file watcher reports only the live task record.
- The subagent task view reconnects if its initial subscription times out.

## [pi-better-harness@0.59.1] - 2026-11-27

### Fixed

- Bundle the Goal workflow, interrupted subagent launch, and Windows cleanup fixes from Goal 0.18.1, Subagents 0.40.1, and Background Tasks 0.21.5.

## [pi-better-goal@0.18.1] - 2026-11-27

### Fixed

- Reopening a Goal restores the coordinator it started with, including in older sessions. Completing a Goal manually preserves any other coordinator the user has since invoked.

## [pi-better-subagents@0.40.1] - 2026-11-27

### Fixed

- If the connection drops after a batch launch is sent, the tool tells you to check `subagent_list` before retrying. A failure to remove the launch grant is reported to the caller.

## [pi-better-background-tasks@0.21.5] - 2026-11-27

### Fixed

- On Windows, keep an outstanding stop for a lost task whose process identity cannot be verified. Retry the stop when the identity can be confirmed.

## [pi-better-server@0.8.5] - 2026-11-27

### Fixed

- The managed runtime reports an unknown launch outcome if the connection drops before a subagent receipt arrives. It also picks up the Background Tasks cleanup fix for Windows.
- Snapshot retries reread the file that changed during verification, allowing the task view to recover after writes stop.

## [pi-better-harness@0.59.0] - 2026-11-27

### Changed

- Browse Harness settings by function. Switches show their current value, page links show `›`, and prompt editors show **Edit…**. Narrow terminals display values below their labels.
- Use **Supervisor mode** to turn supervision on or off. **Supervisor scenarios** lets you choose scenarios even while supervision is off.

## [pi-better-subagents@0.40.0] - 2026-11-27

### Changed

- Group delegation, run limits and alerts, skills and agents, and session defaults in Subagent settings. Returning from **Agent catalog** restores focus to its row.
- Reuse the settings snapshot while navigating and resizing the menu.

## [pi-better-background-tasks@0.21.4] - 2026-11-27

### Changed

- Bundle the managed runtime that points users to **Supervisor scenarios** when CI observation recovery is disabled.

## [pi-better-server@0.8.4] - 2026-11-27

### Changed

- Update the settings path in the CI observation recovery message and include the grouped Subagent settings in the hosted runtime.

## [pi-better-harness@0.58.0] - 2026-11-27

### Changed

- Show compact workflow stage counts such as `Implement ●2`. Pending stages show `○`, and the Todo header retains overall progress.
- Show Recap as one expandable line in the conversation transcript. Wait for the foreground and background workers to settle and for any Goal to pause or complete. Expanding the entry shows the full recap and any agreed next step.
- Let Work Navigator titles use the space left by each row’s status and elapsed time. A longer diagnostic or a narrower terminal shortens the title as needed.

## [pi-better-goal@0.18.0] - 2026-11-27

### Added

- Report verified idle transitions to observers of the current session when the Goal and its workers settle.

## [pi-better-background-tasks@0.21.3] - 2026-11-27

### Fixed

- Give background task titles the available space on each navigator row as status details change.

## [pi-better-subagents@0.39.3] - 2026-11-27

### Fixed

- Fit agent and child task titles to the space left by each row’s status while keeping elapsed times right-aligned.

## [pi-better-server@0.8.3] - 2026-11-27

### Changed

- Include the adaptive Work Navigator row layout in the hosted Background Tasks and Subagents runtimes.

## [pi-better-harness@0.57.0] - 2026-11-26

### Added

- Drag the divider between workflow tasks and the diagram, or enter `/todo split 3:2` to set their relative widths. The session branch remembers the split.

### Changed

- Workflow panels open with equal column widths. Each task fits on one row and shows its status with an icon. Narrow terminals stack the list and diagram.
- Bundle Goal 0.17.1, Background Tasks 0.21.2, and Subagents 0.39.2.

### Fixed

- Reuse session history during divider drags and skip visual Goal inspection in headless sessions. Switching branches during a drag discards the unfinished resize.

## [pi-better-goal@0.17.1] - 2026-11-26

### Fixed

- A Goal checks its unfinished Todo even when a separate coordinator starts in the same session. Completing the Goal releases only its own workflow.

## [pi-better-background-tasks@0.21.2] - 2026-11-26

### Fixed

- Recover terminal callbacks for the affected parent session. Paged recovery picks up callbacks inserted behind its cursor.
- Keep Windows process-tree cleanup pending when a host using the legacy verification format reconnects or stays connected during an upgrade.

## [pi-better-subagents@0.39.2] - 2026-11-26

### Fixed

- Recover parked waits from their live checkpoint when the metadata still describes an older generation.
- If a launch receipt times out or the caller cancels after dispatch, report the unknown outcome and direct the caller to check subagent status before retrying.

## [pi-better-server@0.8.2] - 2026-11-26

### Fixed

- Drain actionable, server-owned process cleanup before idle shutdown, including lost tasks left by an earlier server instance.
- Reuse a changed worker's task projection across parent views and refresh callbacks only for the affected session.

## [pi-better-harness@0.56.0] - 2026-11-26

### Changed

- The saved objective in Todo is now called Goal. Start it from the Todo panel and use `/goal pause` and `/goal resume` to control the current Todo.
- Harness settings has one switch for automatically starting Goals. Existing saved objectives remain available for manual start.
- Bundle Goal 0.17.0, Background Tasks 0.21.1, and Subagents 0.39.1.

## [pi-better-goal@0.17.0] - 2026-11-26

### Changed

- Start a saved Goal from Todo or resume it with `/goal resume`. An explicit start works when automatic start is off.

### Fixed

- Keep the original workflow and its completion checks when reopening a Goal. If the skill is unavailable, further edits and session reloads preserve the binding.

## [pi-better-background-tasks@0.21.1] - 2026-11-26

### Fixed

- Route assignment cleanup to the supervisor that launched the task, including when another host handles discovery.
- Keep Windows cleanup pending when process-tree exit cannot be verified.

## [pi-better-subagents@0.39.1] - 2026-11-26

### Fixed

- Reuse archived park records during startup and skip settled parks when reconciling continuations.
- Skip repeated workspace cleanup after reclamation and report the bytes actually reclaimed. (#910)

## [pi-better-server@0.8.1] - 2026-11-26

### Fixed

- Look up outstanding assignment cleanup by index and wait for in-flight stops before releasing daemon ownership.
- Ending an assignment preserves unrelated Background poll caches. Windows cleanup requires evidence of process-tree exit.
- Include the Subagents workspace cleanup and archive recovery fixes in the server runtime.

## [pi-better-harness@0.55.0] - 2026-11-25

### Added

- Enable Agent Supervisor in Harness settings to recover interrupted CI observation, diagnose stalled Outcomes and shared daemon faults, review scope, consolidate authorization requests, and follow up on recovery commitments. Each scenario is opt-in. (#896)

### Fixed

- Bound task plans and dynamic workflows now share a Todo view. At 36 terminal columns or wider, the task list appears to the left of the workflow diagram and review loops. In narrower terminals the diagram follows the list. Long provider status text stays within the compact list. (#908)

## [pi-better-server@0.8.0] - 2026-11-25

### Added

- Coordinate Supervisor recovery and shared decisions across sessions. The owning session receives the intervention and records the result. (#896)

### Changed

- Read the Background inbox once per change and notify the sessions whose visible state changed. Queue diagnostics share a sample when explicitly requested. (#907)

## [pi-better-background-tasks@0.21.0] - 2026-11-25

### Added

- When CI observation recovery is enabled, check the original GitHub run after its local watcher stops and suggest resuming observation to the owner. Bundle Server 0.8.0. (#896, #907)

## [pi-better-subagents@0.39.0] - 2026-11-25

### Added

- Add the Supervisor role to the Agent Catalog and bundle Server 0.8.0 for shared recovery and decision handling. (#896)

## [pi-better-goal@0.16.3] - 2026-11-25

### Changed

- Update the shared assignment reader with a lightweight check for pending inbox changes. (#907)

## [pi-better-harness@0.54.0] - 2026-11-25

### Added

- Run task-defined workflows and display their progress in Todo. (#904)
- Show the Rush review and fix loop alongside delivery progress. A shipped unit counts as reviewed only when its recorded review matches the delivered commit.

### Fixed

- Reject a replacement Todo when reopening an Outcome that owns a workflow plan. Keep the original plan available to its scheduler.
- Skip the instructions lock for unmarked dotfiles during sync and disable, so read-only dotfile directories can keep Harness instructions off.
- Bundle Goal 0.16.2, Background Tasks 0.20.3, and Subagents 0.38.0 with Server 0.7.3.

## [pi-better-goal@0.16.2] - 2026-11-25

### Fixed

- Restore the previous skill and bound workflow plan when reopening the same Outcome, including plain-text objectives. The scheduler still verifies completion.
- Consult task-defined workflow evidence before completing the Goal. (#904)

## [pi-better-server@0.7.3] - 2026-11-25

### Fixed

- Give a read worker one grace period per stale heartbeat after system sleep. Repeated parent stalls can no longer postpone recovery indefinitely.

## [pi-better-subagents@0.38.0] - 2026-11-25

### Added

- Return worker evidence to task-defined workflows. (#904)

### Fixed

- Bundle Server 0.7.3 for bounded read-worker recovery.

## [pi-better-background-tasks@0.20.3] - 2026-11-25

### Fixed

- Bundle Server 0.7.3 for bounded read-worker recovery.

## [pi-better-harness@0.53.0] - 2026-11-23

### Added

- Enable session recaps in Harness settings and customize the recap prompt. (#885)

### Fixed

- Expand a home-relative `PI_CODING_AGENT_DIR` when the CLI writes instructions or global settings.
- Bundle Background Tasks 0.20.2 and Subagents 0.37.2 with Server 0.7.2. Background tasks and subagents now have a 24-hour maximum lifetime.

## [pi-better-server@0.7.2] - 2026-11-23

### Fixed

- Run subagent registry cleanup on a worker thread so the runtime can answer snapshot requests during cleanup.
- Accept Background Tasks 0.20.1 clients during the upgrade. The updated timeout help retains the published tool schema fingerprint.
- On startup and during operation, fail overdue tasks, cancel expired waits, and invalidate stale resume claims. Preserve previously recorded terminal outcomes.

## [pi-better-background-tasks@0.20.2] - 2026-11-23

### Fixed

- Enforce a 24-hour maximum from task creation, including for detached processes and watches. Shorter limits still apply. A runner that starts after the deadline records a timeout before executing the command.

## [pi-better-subagents@0.37.2] - 2026-11-23

### Fixed

- Reuse the hash buffer when checkpointing a worker checkout to reduce garbage collection during registry cleanup.
- Preserve the 24-hour lifetime across automatic resumes and runtime recovery. Runs reaching this limit fail even while waiting on a tool. The default run timeout remains 60 minutes.

## [pi-better-harness@0.52.0] - 2026-11-23

### Added

- Enable optional Harness instructions in `/harness-settings` and edit the prompt while the switch is on. The switch defaults to Off. The CLI can also enable, sync, or remove the Harness block in the global `APPEND_SYSTEM.md`. Pi loads the instructions at startup and preserves them across compaction.

## [pi-better-harness@0.51.3] - 2026-11-22

### Fixed

- Preserve Subagent results when dismissal overlaps completion. Prepare isolated Git workspaces without blocking the launch host, report shared Git index restrictions, and load the installed LiteLLM provider in isolated workers. (#302, #314, #381, #591)
- Limit live Goal settlement to scheduler records and resolve SSH control socket paths before checking their length. (#547, #554)
- Load settings locks in compiled Pi and bundle Subagents 0.37.1, Background Tasks 0.20.1, Goal 0.16.1, Sandbox 0.15.2, and SSH 0.1.7. Background Tasks and Subagents carry Server 0.7.1. (#556)

## [pi-better-server@0.7.1] - 2026-11-22

### Fixed

- Publish session events after appending them to the log and recover from partial writes at the end of a log. (#543)
- Persist transcript entries buffered during a failed `/detach` as soon as the source session resumes. Quote paths in Codex return hints and include the selected remote directory in `/detach` follow-up commands. (#539, #547)
- Carry the updated Subagent launch host and resolve SSH control socket paths before checking their length. (#302, #314, #381, #547, #591)
- Load settings locks through the extension loader in compiled Pi. (#556)

## [pi-better-subagents@0.37.1] - 2026-11-22

### Fixed

- Preserve terminal metadata and callback markers when dismissing a run during finalization. (#302)
- Prepare fresh isolated Git workspaces off the launch thread and disable terminal prompts during clone preparation. Report shared Git index restrictions when launching in a linked worktree, and identify any index lock that blocks Clone recovery. (#314, #591)
- Include the installed LiteLLM provider in isolated workers configured to use its models. (#381)
- Load settings and catalog locks in compiled Pi. (#556)

## [pi-better-background-tasks@0.20.1] - 2026-11-22

### Fixed

- Resolve SSH control socket paths before checking their length. Bundle the updated Server 0.7.1 runtime. (#547)
- Load settings locks in compiled Pi. (#556)

## [pi-better-goal@0.16.1] - 2026-11-22

### Fixed

- Snapshot only scheduler records during live settlement and include snapshot preparation in the check timeout. (#554)
- Load settings locks in compiled Pi. (#556)

## [pi-better-sandbox@0.15.2] - 2026-11-22

### Fixed

- Load settings locks in compiled Pi. (#556)

## [pi-better-ssh@0.1.7] - 2026-11-22

### Fixed

- Check the absolute SSH control socket path against the length limit, including when the configured Pi agent directory is relative. (#547)

## [pi-better-harness@0.51.2] - 2026-11-22

### Changed

- Install model routing separately with `pi install npm:pi-better-model-router`. The Harness bundle and installer now ship the five core components without the router or its Ollama Cloud provider.

## [pi-better-harness@0.51.1] - 2026-11-22

### Fixed

- `update_todo` now saves the exact units and issues a user removes from a workflow Goal. The completion audit can finish once the remaining requirements are verified. (#878)

## [pi-better-harness@0.51.0] - 2026-11-22

### Changed

- Find related controls together in `/harness-settings` and `/subagents`. Subagent settings show help for the focused row, wrap long values in narrow terminals, and display the configured shortcuts for editing. (#876)
- Choose Clone or Worktree for isolated subagent work and select **No limit** for the run timeout. Both workspace modes preserve files and partial results for recovery. (#875)
- A Goal bound to an Outcome now checks its acceptance evidence and unfinished work before completing. Rush Todo stages keep their blockers until delivery evidence arrives. (#854, #873)
- Bundle Subagents 0.37.0, Background Tasks 0.20.0, Goal 0.16.0 and Sandbox 0.15.1. Background Tasks and Subagents carry the Server 0.7.0 runtime.

## [pi-better-subagents@0.37.0] - 2026-11-22

### Added

- Select Clone (default) or Worktree for isolated Git writers. Cleanup verifies that files and Git state can be recovered, and a stopped run retains its output and pending checks. Select **No limit** on the Run timeout row. (#875)
- Navigate launch settings, timing, skills and agent roles in task order. The focused row explains its effect and the footer follows configured keys. (#876)

### Fixed

- Cancel pending catalog setup when the launch is cancelled. Retry transient terminal observation reads and recover parked workers after the server restarts. (#873, #832, #839)

## [pi-better-server@0.7.0] - 2026-11-22

### Changed

- Recover isolated subagent workspaces and serve retained partial results after live rows are evicted. (#875)
- Validate the runtime socket before registering its transport and use the host-provided TypeBox module when loading the extension. (#865, #864)
- Deliver supervised background stall alerts to the waiting parent and recheck task state before delivering warnings. (#863, #869)

## [pi-better-background-tasks@0.20.0] - 2026-11-22

### Changed

- Configure when a waiting parent reviews a background task. Supervised tasks can notify their parent of stalled progress. (#863, #868)
- Keep durable waits pending when supervisor records are unreadable, deduplicate wait completions, and recheck warnings before delivery. (#867, #770, #869)
- Bundle the Server 0.7.0 runtime.

## [pi-better-goal@0.16.0] - 2026-11-22

### Changed

- Complete a bound Goal after supplying an observed result for each acceptance criterion and resolving remaining Todo or ledger work. Reopening a command-bound Goal retains its workflow binding. (#854)

## [pi-better-sandbox@0.15.1] - 2026-11-22

### Documentation

- Link directly from the installed README to the sandbox tool-loading and Background admission contracts. (#874)

## [pi-better-harness@0.50.1] - 2026-11-22

### Changed

- Clarify the labels and descriptions in `/harness-settings` so the display, tools, and project work ledger are easier to distinguish. (#868)

### Fixed

- Summarize Rush Todo stages from every issue in the saved plan, including folded rows. Show an in-progress dot alongside a blocker when other issues are still moving through that stage. (#870)

## [pi-better-harness@0.50.0] - 2026-11-20

### Changed

- Start a fresh Pi session and submit ordinary prompts while the shared runtime is offline. Opening the work navigator or using a work tool starts the connection. Resumed sessions with pending work still receive results automatically. (#858, #859, #860)
- The sandbox page shows which worker tools load and which resources they may use. Selecting a tool makes it available under the applicable resource rules. (#855)
- Bundle Subagents 0.36.0, Background Tasks 0.19.0, Goal 0.15.0, Sandbox 0.15.0 and SSH 0.1.6. Background Tasks and Subagents carry the Server 0.6.0 runtime.

## [pi-better-server@0.6.0] - 2026-11-20

### Changed

- Track changes to assignments, runner state and watched files incrementally. Restore log checkpoints after restart and share catalog parsing across authorized consumers. (#814, #816, #817, #820, #823, #826)
- Keep handshakes responsive during Subagent recovery and avoid false read-worker watchdog failures after system sleep. Negotiate Background host identity across time zones and isolate unreadable terminal records during history reads. (#852, #853, #856, #857)

## [pi-better-subagents@0.36.0] - 2026-11-20

### Changed

- Register tools at Pi startup and connect on first use. Restore pending result delivery when a session resumes. (#859, #860)
- Load selected worker tools under the sandbox resource policy, support installed worker bootstrap, and clean up assignment-owned tasks when an assignment ends. (#840, #846, #855)

## [pi-better-background-tasks@0.19.0] - 2026-11-20

### Changed

- Defer supervisor loading and work observation until needed in a new session. Restore subscriptions for sessions with pending work. (#859, #860)
- Keep history available when an old task record is unreadable and validate host identity during mixed-version upgrades on non-UTC machines. (#856, #857)

## [pi-better-sandbox@0.15.0] - 2026-11-20

### Changed

- Show tool loading separately from resource permissions in `/sandbox`. Loaded worker tools follow the active file, process and network policy without a second tool selection. (#855)
- Honor an explicit sandbox Off setting and report the effective process policy. Support process identity queries for confined macOS workers. (#835, #848)

## [pi-better-goal@0.15.0] - 2026-11-20

### Changed

- Observe scoped activity changes and deadlines. Idle Goal reads use cached observations so an ordinary prompt can complete while the shared runtime is unavailable. An explicit activity query still requests verified state. (#827, #860)

## [pi-better-ssh@0.1.6] - 2026-11-20

### Documentation

- Update standalone setup instructions for selecting SSH tools in a subagent role or spawn request and granting network access in `/sandbox`. (#855)

## [pi-better-harness@0.49.0] - 2026-11-16

### Added

- Bundle the completed unified runtime: authorized Subagent execution and continuation, server-owned Background supervision, exact-session result delivery, and safe fixed-build upgrades. (#751, #794)
- Bundle Subagents 0.35.0, Background Tasks 0.18.0, and Goal 0.14.3 with the embedded Server 0.5.0 runtime.

### Fixed

- Keep shared observations current through atomic file replacement, worker recovery, rapid task completion, and native session reloads.
- Preserve zero-I/O Navigator rendering and bounded shared reads across multiple Pi clients and large task histories.

## [pi-better-server@0.5.0] - 2026-11-16

### Added

- Own authorized Subagent launch, parked-worker continuation, Background supervision, durable result delivery, and upgrade admission in one fixed runtime per canonical Pi root. (#751, #794)
- Retain exact writer and recipient identities across crashes, parent disconnects, retries, and runtime upgrades; exit with the guardian when no authorized work or clients remain.

### Fixed

- Isolate slow reads and large failure-log folding from control and supervision work, with bounded queues, recovery, and shared coordinator connections.
- Recover indexed pending callbacks without history scans, preserve scoped runner terminals, and observe repeated atomic file and directory replacements.

## [pi-better-subagents@0.35.0] - 2026-11-16

### Added

- Delegate mechanical launch and continuation to the fixed runtime while the native session retains transcript and Navigator ownership. (#751, #794)
- Continue already-authorized work without a foreground session and deliver results only to the original session, branch, and Goal.

### Fixed

- Publish canonical outcomes after worker loss and prefer verified terminal evidence over stale result projections.
- Preserve pending observation notifications during pagination recovery, fence late responses after shutdown, and apply Navigator folding defaults when asynchronous detail arrives.

## [pi-better-background-tasks@0.18.0] - 2026-11-16

### Added

- Use one server-owned supervisor and indexed callback recovery across ordinary local clients and hosted sessions. (#751, #794)

### Fixed

- Retain rapid completions and old owed callbacks across reloads, with bounded exact-recipient recovery and durable receipts.
- Fence ownership proofs when native sessions change and preserve requester identity for explicitly authorized cross-session cancellation.

## [pi-better-goal@0.14.3] - 2026-11-16

### Fixed

- Carry shared assignment-observation and coordinator updates used by the unified runtime while preserving standalone Goal behavior. (#751, #794)

## [pi-better-harness@0.48.0] - 2026-11-16

### Added

- Bundle shared Catalog management and durable Background result supervision from the unified runtime. (#751, #789)

### Fixed

- Keep exact-ID reads responsive during large initial inventories and recover failed read workers with a bounded restart budget and a fresh observation epoch.
- Reuse unpublished parsing work after source changes, observe coordinator writes through a coherent read snapshot, and avoid scheduling another inventory solely because the current scan is slow.
- Bundle Server 0.4.0, Subagents 0.34.0, Background Tasks 0.17.0 and Goal 0.14.2.

## [pi-better-server@0.4.0] - 2026-11-16

### Added

- Manage scoped Catalog observations and mutations, launch admission, and durable Background result supervision in the unified runtime. (#751, #789)

### Fixed

- Return an explicit rebuilding result for an ID awaiting indexing without blocking the shared read queue.
- Retry a newly written ID in the client for a bounded interval, including when unrelated assignment sources are unverified, so result tools tolerate indexing races without delaying other readers.
- Restart failed read workers at most twice per minute while clients remain connected; resynchronize existing subscriptions under a fresh observation epoch and cancel pending recovery on shutdown.
- Yield inventory work by elapsed time, retain unpublished retry caches after concurrent metadata changes, and pin a read-only coordinator snapshot so unrelated writes cannot discard the initial inventory.
- Avoid periodic rescan requests while an inventory is already running.

## [pi-better-subagents@0.34.0] - 2026-11-16

### Added

- Route Catalog reads, edits and launch admission through the shared runtime, with reconnect support and launch cancellation. (#751, #789)

### Fixed

- Carry the coordinator reader's bounded read-snapshot support in standalone and bundled installations.

## [pi-better-background-tasks@0.17.0] - 2026-11-16

### Added

- Persist Background result-supervision phases and recover terminal publication through the shared runtime. (#751, #789)

### Fixed

- Carry the coordinator reader's bounded read-snapshot support in standalone and bundled installations.

## [pi-better-goal@0.14.2] - 2026-11-16

### Fixed

- Carry the shared coordinator reader's read-only snapshot support while retaining standalone Goal behavior.

## [pi-better-harness@0.47.0] - 2026-11-16

### Added

- Bundle shared runtime observations for Subagents and Background Tasks, including revisioned history reads, current-scope activity and owner-checked task cancellation. (#771, #772, #773, #774)

### Fixed

- Bundle Goal 0.14.1 so overlapping workflow admission requests share one pending scheduler check instead of launching one process per candidate. State changes invalidate admission evidence; later requests obtain a fresh check. (#785, #786)
- Include bounded Navigator refreshes and settings writes that tolerate brief contention between independent processes.
- Keep shared runtime status responsive while large history indexes rebuild, without forcing another inventory or terminating the read worker.
- Bundle Background Tasks 0.16.0, Subagents 0.33.0 and Sandbox 0.14.2.

## [pi-better-goal@0.14.1] - 2026-11-16

### Fixed

- Coalesce equivalent pending workflow admission checks within one Pi owner/session/execution scope. Release the pending check on success, failure or timeout, and reject changed run inputs or lifecycle state before execution. (#785, #786)
- Consume shared assignment observations while preserving standalone Goal behavior and tolerate brief settings-write contention.

## [pi-better-background-tasks@0.16.0] - 2026-11-16

### Added

- Read scoped activity and history through the shared runtime and deliver owner-checked task cancellation through recorded intents. Preserve local supervisor ownership for hosted sessions. (#772, #774)

### Fixed

- Bound output-tail reads and preserve shared Navigator refresh and settings-write behavior.

## [pi-better-subagents@0.33.0] - 2026-11-16

### Added

- Read current-scope activity, details and revisioned history through the shared runtime, with owner-checked task cancellation and recovery of observation clients. (#771, #772, #774)

### Fixed

- Bound archived-history refresh work and share assignment projection within Navigator refreshes.
- Preserve evidence-backed assignment reporting and retained outcome reconciliation.

## [pi-better-sandbox@0.14.2] - 2026-11-16

### Fixed

- Tolerate brief settings-write contention between independent processes while retaining lock ownership checks.

## [pi-better-server@0.3.0] - 2026-11-16

### Added

- Serve shared Subagent and Background activity, detail and revisioned history observations through bounded query workers. (#771, #772)
- Retain authorized work and clients across idle checks, exit with the guardian when unneeded, and recover from read-worker failures within bounded shutdown time. (#773)
- Process owner-checked, idempotent task-cancellation intents with crash recovery. (#774)

### Fixed

- Isolate read queries from the main server event loop and bound queued work. (#782)
- Read runtime status from the last worker observation, including its rebuilding or degraded state, without waiting for a full inventory. Idle shutdown still verifies current task obligations before stopping.

## [pi-better-harness@0.46.1] - 2026-11-15

### Fixed

- Preserve optional answer-file links and source provenance when saving workflow decisions through the Todo tool and atomic plan writer. Legacy decisions, revision checks, profiling and completion guards are unchanged. (#780)
- Keep Navigator detail paints free of provider I/O, retaining refreshed detail state between paints. (#781)

## [pi-better-harness@0.46.0] - 2026-11-15

### Added

- Offer an **Auto-start Goal** switch directly in `/harness-settings`, defaulting Off. With Outcome & Todo hooks enabled, explicitly saving an active outcome with an objective and acceptance criteria creates and binds a Goal while preserving its Todo and boundaries.

## [pi-better-goal@0.14.0] - 2026-11-15

### Added

- Add the opt-in **Auto-start Goal** preference to `/harness-settings` and `/goal settings`. Existing active, paused, or budget-limited Goals are preserved; restored outcomes and preference changes do not trigger a Goal. Automatic continuation keeps its existing settings and gates.

## [pi-better-harness@0.45.8] - 2026-11-14

### Fixed

- Bundle Subagents 0.32.7, Background Tasks 0.15.4 and Goal 0.13.3 to avoid assignment I/O during unchanged Navigator paints and repeated full-registry scans in tool queries. (#742, #743)

## [pi-better-subagents@0.32.7] - 2026-11-14

### Fixed

- Reuse assignment projections across list filtering, formatting and cursor revisions, and use the run identity index for one-off assignment reads. (#742, #743)
- Render unchanged Navigator frames from retained rows, with provider events and bounded polling keeping external state changes visible. (#742, #743)

## [pi-better-background-tasks@0.15.4] - 2026-11-14

### Fixed

- Synchronize the shared Navigator to keep provider and coordinator reads out of unchanged paints while preserving external refresh, component remount and session cleanup. (#742, #743)

## [pi-better-goal@0.13.3] - 2026-11-14

### Fixed

- Synchronize the assignment projection so one-off reads reuse the run identity index while refreshing the current conversation's state. (#742, #743)

## [pi-better-harness@0.45.7] - 2026-11-14

### Fixed

- Bundle Goal 0.13.2 and Subagents 0.32.6 to avoid repeated full run-registry scans in assignment views and save the environment timeout shown in Subagents settings. (#739, #740)

## [pi-better-subagents@0.32.6] - 2026-11-14

### Fixed

- Cache run identities for assignment views while refreshing the current conversation's state, reducing repeated metadata scans as the run registry grows. (#739)
- Save the effective environment timeout displayed in settings when saving defaults without editing the timeout. (#740)

## [pi-better-goal@0.13.2] - 2026-11-14

### Fixed

- Use the cached assignment projection in Goal activity views, avoiding a full run-registry scan on every refresh. (#739)

## [pi-better-harness@0.45.6] - 2026-11-14

### Fixed

- Bundle Subagents 0.32.5 to preserve the active session timeout after saving defaults. (#737)

## [pi-better-subagents@0.32.5] - 2026-11-14

### Fixed

- Preserve the explicit session timeout after saving defaults, including `0` to disable it, so an environment default cannot replace the active choice. The choice survives session restoration; Reset to defaults still clears it. (#737)

## [pi-better-harness@0.45.5] - 2026-11-13

### Fixed

- Bundle Subagents 0.32.4 so a worker checkpoints a settled wait before exiting. (#734)

## [pi-better-subagents@0.32.4] - 2026-11-13

### Fixed

- Checkpoint a worker wait when dependencies settle before parking; allow its parent to accept the checkpoint and finish the wait. (#734)

## [pi-better-harness@0.45.4] - 2026-11-13

### Fixed

- Bundle Background Tasks 0.15.3 and Subagents 0.32.3 to reduce idle Pi CPU use from repeated outbox polling. (#732)

## [pi-better-background-tasks@0.15.3] - 2026-11-13

### Fixed

- Poll only recipients with deliverable dependency events, avoiding repeated evidence queries and unsuccessful claims for historical pending events. (#732)

## [pi-better-subagents@0.32.3] - 2026-11-13

### Changed

- Synchronize the shared coordinator's lightweight outbox candidate query with Background Tasks. (#732)

## [pi-better-harness@0.45.3] - 2026-11-13

### Fixed

- Bundle Background Tasks 0.15.2 and Subagents 0.32.2 to avoid full terminal and archived-attempt scans during Pi startup. Subagents also releases consumed continuation writers after exit. (#729, #730)

## [pi-better-background-tasks@0.15.2] - 2026-11-13

### Fixed

- Restrict startup terminal recovery to relevant operation records instead of scanning the full terminal history. (#730)

## [pi-better-subagents@0.32.2] - 2026-11-13

### Fixed

- Restrict parked-attempt recovery and wait reconciliation to relevant park records instead of probing every archived attempt at startup. (#730)
- Release consumed continuation writers after a worker exits, preventing stale writers from holding locks or blocking later work. (#729)

## [pi-better-harness@0.45.2] - 2026-11-13

### Fixed

- Bundle Subagents 0.32.1 and Goal 0.13.1 to share assignment lineage discovery within each Navigator or Goal activity refresh, reducing repeated metadata reads and JSON parsing. (#726, #727)

## [pi-better-subagents@0.32.1] - 2026-11-13

### Fixed

- Read historical assignment metadata once per synchronous Navigator visibility, count, or row rebuild instead of once per displayed run. Each later refresh reads a new snapshot, preserving workspace, assignment, and automatic-resume boundaries. (#726, #727)

## [pi-better-goal@0.13.1] - 2026-11-13

### Fixed

- Share assignment lineage discovery while collecting subagent activity instead of rescanning the run registry for every item. Authoritative observations remain fresh, and subsequent refreshes observe metadata changes. (#726, #727)

## [pi-better-harness@0.45.1] - 2026-11-12

### Fixed

- Bundle Background Tasks 0.15.1 to stop unrelated sessions repeatedly claiming and releasing pending parent notifications, reducing shared SQLite writes and lock contention. (#722)

## [pi-better-background-tasks@0.15.1] - 2026-11-12

### Fixed

- Check the active parent session, workspace, branch, and notification channel before claiming pending deliveries. Inactive notifications stay pending until their owner returns instead of causing repeated claim/release transactions on every reconciliation pass. (#722)

## [pi-better-harness@0.45.0] - 2026-11-12

### Changed

- Bundle Subagents 0.32.0 for session-scoped historical wait warnings, original-session inspection, durable cancellation, and dismissal of unchanged notices. (#719)

## [pi-better-subagents@0.32.0] - 2026-11-12

### Added

- Add `/subagents history` to inspect waits from other sessions in the same workspace, identify their original sessions, or cancel them durably. (#719)
- Add `/subagents history dismiss` to durably dismiss unchanged historical attention notices without changing waits or their evidence. (#719)

### Fixed

- Scope held-wait warnings to their owning session and show separate historical attention notices for waits from other sessions. (#719)

## [pi-better-harness@0.44.0] - 2026-11-12

### Changed

- Bundle Subagents 0.31.0, Background Tasks 0.15.0, and Goal 0.13.0 for autonomous assignment continuation, shared progress, durable outcomes, bounded recovery, and coordinator outage reconciliation. (#707)

## [pi-better-subagents@0.31.0] - 2026-11-12

### Changed

- Continue delegated assignments independently of parent Goal pause, completion, replacement, or session inactivity while preserving captured scope, permissions, recipient, deadlines, and cancellation. (#708)
- Show one assignment progress state across result tools, lists, navigator details, and Goal activity. Waiting on dependencies no longer appears completed merely because a worker attempt exited. (#709)
- Retain durable assignment outcomes and deliver scoped evidence to the original parent once, keeping explicit follow-up assignments separate. (#710)
- Allow one automatic repair per continuing unacknowledged-exit fault and wait generation; retain a failure if the resumed worker repeats it. Dependency commands are not rerun. (#711)
- Retain coordinator outage observations and reconcile them when a compatible host returns, using current wait and cancellation evidence before resuming work. (#712)

## [pi-better-background-tasks@0.15.0] - 2026-11-12

### Changed

- Supervise assignment continuation independently of parent Goal state, expose shared read-only progress and durable outcomes, and admit bounded repair through existing ownership and launch fences. (#708, #709, #710, #711)
- Reconcile retained coordinator outage observations against current wait generations without treating outage reports as authority to resume work. (#712)

## [pi-better-goal@0.13.0] - 2026-11-12

### Changed

- Use the shared assignment progress projection for activity, including Waiting when coordinator evidence is unavailable. Parent Goal lifecycle changes no longer gate delegated assignment continuation. (#708, #709)

## [pi-better-harness@0.43.0] - 2026-11-11

### Changed

- Bundle Subagents 0.30.0 for the 60-minute default hard timeout, its session setting, and preserved timing across resumes.

## [pi-better-subagents@0.30.0] - 2026-11-11

### Added

- Add a hard timeout to `/subagents settings` with a 60-minute default. `0` disables it, and the value is saved for future sessions with **Save**. An explicit `max_minutes` on a launch still wins over the session choice.

### Changed

- Resolve the timeout from the per-run `max_minutes`, then the session choice, then `PI_SUBAGENT_MAX_MINUTES`, then `config.json`, then the 60-minute default. The session choice survives `/reload` and applies to new attempts without changing runs already in progress.
- Preserve the remaining hard timeout when an automatic continuation resumes a parked run, including an explicitly disabled ceiling, so a resume cannot reintroduce the default or extend the original limit.
- Reset clears the session timeout along with the other session overrides.

## [pi-better-harness@0.42.1] - 2026-11-10

### Changed

- Reuse a compact tool call's rendered header and final styled line across redraws until its arguments, native call renderer, partial or final result, expansion state, width, or theme changes. An explicit invalidate clears the cached row, and animated headers still render for each frame.
- Bundle Background Tasks 0.14.4 and Subagents 0.29.1.

### Fixed

- Project the root changelog into the Harness package during `prepack` and include `CHANGELOG.md` in the npm tarball, so compatible Pi hosts can show release notes in Extension Updates. Packing now fails when the manifest version has no root entry or that entry has no notes. (#691)

## [pi-better-subagents@0.29.1] - 2026-11-10

### Changed

- Update the vendored operation coordinator so `listOperations` accepts a session/workspace `ownerScope` filter, matching the shared component contract. Subagent launch, wait, and alert behavior is unchanged.

## [pi-better-background-tasks@0.14.4] - 2026-11-10

### Changed

- Cache the navigator's durable projection and derived rows while the panel is unchanged, so repeated redraws and detail views reuse one decoded result instead of re-reading the operation store. A local launch, terminal outcome, dismissal, or stop invalidates the cache immediately. Another Pi process is picked up by the existing reconcile pass when it discovers a new task or terminal revision for the active parent session. A five-second fallback covers a missed notification; it is not a render cadence. (#690)
- Filter durable projection queries by the active parent session and workspace in SQLite before decoding rows, so operations owned by other sessions, other workspaces, or workers are not materialized. Branches and goals within the same parent session remain visible. Durable change notifications are emitted only for that active parent scope, so foreign sessions, workers, and other workspaces neither evict the warmed projection nor request a navigator repaint. (#690)

### Fixed

- Treat `store-busy` from the reconciliation health write as a transient deferral and retry on the next tick, so coordinator write contention no longer surfaces as a supervision error. (#694)

## [pi-better-harness@0.42.0] - 2026-11-10

### Added

- Add an optional durable work ledger for project-scoped high-level outcomes and items. It is off by default: enable **Long-term work ledger** in `/harness-settings`. `update_todo` and `get_todo` carry optional ledger payloads and selectors for create, update, attach, detach, list, and read. Updates require the current revision and preserve completed evidence and history; overall completion is refused while high-level items remain open. Attaching stores only a session reference and does not copy the ledger, start a Goal, or authorize old work.
- Add `/ledger list`, `/ledger attach <id>`, `/ledger switch <id>`, `/ledger detach`, and `/ledger show`. A resumed session restores its reference; a clean session stays unassociated. Bounded recovery reminders are rebuilt from the durable record after compaction or resume. Turning the setting off removes ledger views, queries, mutations, and hints without deleting records.
- Bundle Subagents 0.29.0 for configurable tool-wait and no-progress observation alerts.

### Changed

- `/todo` reveals the compact Overview and returns it to automatic display instead of opening a full-screen plan. The common work-plan view (outcome, generic Todo or workflow rows, and any associated ledger summary) remains available through `get_todo` when hooks are enabled, and `/todo expand` / `/todo collapse` continue to control visible rows.

## [pi-better-subagents@0.29.0] - 2026-11-10

### Added

- Alert the parent once when a tool call stays open for the configurable tool-wait window (default 5 minutes). Parallel calls alert independently, and a durable once-per-call marker survives `/reload`. The alert reports the run, tool, duration, and current operation; it is observation only and never stops, cancels, restarts, or retries the run.
- Configure the tool-wait and no-progress times independently in `/subagents settings`, with `/subagents tool-wait <minutes>` and `/subagents stuck <minutes>`, per-spawn timing parameters, `config.json`, and `PI_SUBAGENT_*_MINUTES`. `0` disables one alert; no-progress remains 10 minutes by default and never stops the run.

### Changed

- Track every parallel open call instead of only the last one, so a bounded log read after `/reload` keeps each call's still-alive evidence. Tool waiting and no progress are reported separately; time inside a running call still does not count toward the no-progress window.

## [pi-better-server@0.2.4] - 2026-11-10

### Fixed

- Update the embedded SSH core to report multiplexing as disabled on Windows and use independent connections for supported commands. Unix-socket forwarding remains unsupported without ControlMaster; this patch does not enable Windows remote Server connections, which require that forwarding. Linux and macOS keep connection reuse.

## [pi-better-harness@0.41.3] - 2026-11-10

### Fixed

- Record the current outcome as one hidden, persisted message at agent start only when its content changed, instead of rebuilding a reminder before every model call. The model-visible prompt prefix now stays stable across turns.
- Bundle Subagents 0.28.2, Background Tasks 0.14.3, and SSH 0.1.5 for owner-scoped navigator and failure-attention lifecycles plus Windows support.

## [pi-better-subagents@0.28.2] - 2026-11-10

### Fixed

- Scope navigator provider registration and disposal to the cached extension factory that installed them, so a stale factory or a headless child cannot unregister another instance's provider or dispose the navigator it does not own.
- Accept Windows absolute paths when binding an operation's owner workspace.

## [pi-better-background-tasks@0.14.3] - 2026-11-10

### Fixed

- Give each cached factory invocation its own runtime, failure-attention timers, navigator projection, and durable host, so a reloaded, replaced, or child instance no longer shares timers or rows with another session. A suspended instance defers its failure notifications instead of rescheduling them under the shared owner.
- Defer navigator provider registration until a TUI session owns it. A refresh from a non-TUI tool context repaints the stored owner UI rather than a headless child's context.
- Accept Windows absolute and UNC workspace paths in operation owner validation, and derive portable durable temporary names.

## [pi-better-ssh@0.1.5] - 2026-11-10

### Fixed

- Use independent SSH connections on Windows, where native OpenSSH cannot provide a working ControlMaster socket. Mux options from callers and SSH config are overridden, `ssh_mux status` reports mux down with the reason, `stop` has no master to stop, and `remote_bash` reports `mux.state: "down"`. Linux and macOS keep connection reuse.
- Accept Windows absolute paths when binding an operation's owner workspace.

## [pi-better-harness@0.41.2] - 2026-11-09

### Fixed

- Bundle Goal 0.12.3 so permission failure reports no longer pause the Goal continuation loop or require repeated manual resume.

## [pi-better-goal@0.12.3] - 2026-11-09

### Fixed

- Keep permission failure reports as diagnostics without pausing Goal, suppressing continuation, or limiting resume to one turn. Agents can retry or continue other authorized work while tool and sandbox permissions remain enforced.
- Preserve ordinary no-progress protection and explicit pauses. Legacy permission-paused sessions resume normally, and retained workflows remain paused until resume.

## [pi-better-harness@0.41.1] - 2026-11-08

### Fixed

- Bundle Subagents 0.28.1 so sandboxed launches use the active Pi SDK even when PATH points to the managed Pi shell launcher.

## [pi-better-subagents@0.28.1] - 2026-11-08

### Fixed

- Start confined children with the active Pi SDK directly instead of rejecting managed Pi launchers on PATH. Explicitly supplied foreign CLI paths remain rejected.
- Omit refused implicit tools before child preflight so restrictive sandbox profiles can launch the remaining supported tools.

## [pi-better-harness@0.41.0] - 2026-11-08

### Added

- Use the linked worktree as the project context boundary. Keep global AGENTS.md rules and the worktree's own rules without inheriting the main checkout or falling back when a worktree file is absent. This filtering requires a Pi host that applies structured prompt edits; it is verified on Pi 1.5.0 and remains inert on Pi 0.82.1.
- Bundle Subagents 0.28.0 and Goal 0.12.2, including skill selection controls and verified issue-workflow completion.

### Fixed

- Bind revision-zero Rush preflight plans that carry runDir and units without runId or fleet. Read-only binding leaves the file unchanged, transitions advance its revision, and full real-path identity checks reject a different directory with the same name. The run directory cannot be changed through a transition.

## [pi-better-subagents@0.28.0] - 2026-11-08

### Added

- Bound child skill exposure with launch options, role and agent definitions, session choices, and saved subagent defaults. Omitted settings keep discovery, an empty list disables the catalog, and explicit paths load only the selected skills. Continuations retain the original choice and reject conflicting overrides; clean still controls extensions only.
- Select skills with a shared searchable checkbox picker in Subagent settings and Agents. Filtering preserves selections, unavailable saved paths remain visible, manual paths are supported, and applying zero checked explicitly selects No skill catalog. The picker uses Pi's loaded metadata and offers manual entry when the host reports none.
- Show the effective skill choice and its source consistently in settings, catalog inspection, and launch metadata. Preserve edits on cancellation and failed saves, and keep the active control visible in short terminals.
- Apply the worktree project-context boundary to standalone Subagents parents and their children on supported Pi hosts.

## [pi-better-goal@0.12.2] - 2026-11-08

### Fixed

- Refuse completion of rush-issues and resolve-issues Goals when the plan is unbound or unavailable, or the scheduler fails, times out, or returns invalid evidence. Keep the Goal active and retain workflow ownership until the scheduler explicitly reports finish. Ordinary Goals, other coordinators, and human handback behavior remain unchanged.
- Reject malformed scheduler due entries instead of dropping them, so a finish entry cannot hide unverified work. Recovery messages name the update_todo workflow binding API.

## [pi-better-harness@0.40.6] - 2026-11-07

### Added

- Guard against foreground waits with a `tool_call` check that blocks a command waiting on CI, a merge, a deploy, or a remote service, and tells the caller to spawn it as a background task instead. A foreground wait ties its result to the turn and dies with it; a background task outlives the turn. The guard reads command shape rather than duration, so a long build whose output belongs in the foreground still runs there.
- Tool call guard (On/Off) in Harness settings gates the check itself. It takes effect on the next tool call, so turning it off needs no reload, and it is On by default.

## [pi-better-harness@0.40.5] - 2026-11-07

### Fixed

- Stop the tool-row shimmer latching off. The clock cleared itself once 400 ms passed without a render, but the clock is what requests those renders, so nothing could restart it: the spinner stayed dead until an unrelated render happened to arrive. Instrumenting a real session showed this needs no particular cause — with nothing displaying the TUI at all, one frame still saw the last render 522 ms old, which is enough to trip the old check. Measured over 80 seconds and 941 frames, the animation now falls to one frame a second during such a pause and returns to 80 ms as soon as the row paints again.
- Declare the shimmer cadence through `shimmerFrameDelay`, and cover the deferred-render recovery path, which is the path production uses: all 994 renders recorded in that session arrived asynchronously rather than inside a timer frame.

## [pi-better-harness@0.40.4] - 2026-11-07

### Fixed

- Bundle Model Router 0.1.4, which declares context limits that fit inside the providers' shared window, so a long conversation routed through `router/deepseek-flash-auto` is no longer rejected for requesting more tokens than the endpoint accepts.

## [pi-better-model-router@0.1.4] - 2026-11-07

### Fixed

- Declare an input budget and output budget that add up to the providers' real window. Both candidates share one 1,048,576-token window between input and output, but Pi reads `contextWindow` as the input allowance and `maxTokens` as room beyond it, so the previous 1,000,000/384,000 pair promised 1,384,000 tokens of capacity. A 746,917-token conversation plus the advertised 384,000-token completion is 1,130,917 tokens, which the provider rejects with `maximum context length is 1048576`. The virtual model now declares `1,048,576 - 64,000` input tokens beside a 64,000-token output budget.
- The same pair keeps Pi's compaction trigger below the point where output stops fitting. The trigger is `contextWindow - reserveTokens` while output stops fitting at `contextWindow - maxTokens`, so any `maxTokens` above the reserve fires compaction too late to help. Catalog output limits are routinely far above the 16,384-token reserve Pi defaults to.

## [pi-better-harness@0.40.3] - 2026-11-06

### Fixed

- Bundle Model Router 0.1.3, which declares the virtual model's context window so Pi no longer compacts after every routing error at any context size, and which keeps a transient provider failure retryable inside a long turn.

## [pi-better-model-router@0.1.3] - 2026-11-06

### Fixed

- Declare the virtual model's 1M context window and 384k output limit. Pi reads the virtual model's limits whenever a response names no physical model, and the router's own routing error is such a response. An undeclared limit counts as zero, so Pi treated every conversation as past the compaction threshold and compacted after each routing error — in real sessions at 80k, 217k, 521k, and 599k tokens instead of the 983,616 threshold a 1M window gives.
- Keep transient provider failures retryable inside a turn. A timeout, connection failure, `429`, or overloaded endpoint now only demotes that provider behind the other candidate, and is retried when every candidate is excluded, so one network blip no longer ends a long turn with `no eligible Flash model is available`. Rejected requests, such as a `400`, a bad schema, or an invalid key, still keep their provider out and can still end the turn when no route is left.
- Cover connection-level failures in the transient classification: `Connection error.`, `terminated`, upstream HTTP failures, and aborted operations were previously indistinguishable from a rejected request.

## [pi-better-harness@0.40.2] - 2026-11-05

### Fixed

- Bundle Background Tasks 0.14.2, Subagents 0.27.2, and Goal 0.12.1, which deliver their system-prompt guidance as named sections instead of returning a whole prompt.
- Publish the execution policy as the `harness_execution_policy` section, and trim the policy and wait guidance to instructions: no rationale, no worked examples, and no defaults the tool schemas already state. Harness prompt sections fall from 7,026 to about 5,200 characters while the sleep prohibition, the tool mapping, and the launch-is-not-completion rule remain.
- Remove a stale, unvendored copy of the execution policy under `extensions/task-context/`. The generator never wrote it, so it had drifted.
- Keep the previous text append on pi versions that render no custom sections. Sections are a later pi feature, and these packages still declare support back to 0.84.4, where publishing a section delivers nothing at all. Real 0.84.4 coverage caught Goal's pause instruction disappearing entirely.

## [pi-better-background-tasks@0.14.2] - 2026-11-05

### Added

- Publish the foreground-wait guidance as a `background_tasks` system-prompt section instead of relying on an unversioned append file that no install could reproduce. The section names the shapes that produced multi-minute foreground sleeps — a sleep on its own, before another command, or inside a loop — maps each wait to `bg_task_watch`, `bg_task_spawn` plus `wait_for_operations`, or `watch_delivery`, and restores the explicit `nohup`/`&`/`disown` prohibition.

### Fixed

- Stop appending the execution policy to the prompt text. A `before_agent_start` handler that returns `systemPrompt` sets `forceSystemPrompt`, so the request carries an opaque rendered snapshot and any section published later never reaches the model. The policy is now an assignment to `harness_execution_policy`, which keeps one copy in any load order. On a host without section support the policy and the wait guidance are appended as text instead, idempotently, so an older host receives exactly what it received before.

## [pi-better-subagents@0.27.2] - 2026-11-05

### Fixed

- Publish the delegation settings and the worker handoff contract as the `subagents` and `worker_handoff` sections. Returning a whole prompt to deliver them set `forceSystemPrompt` and hid every section published after it.
- Stop claiming the settings block sits at the end of the prompt. Custom sections render in publication order, so Background Tasks follows it; the note now names its own section.
- Append the settings and the policy as text on hosts that render no custom sections, so support back to 0.84.4 is unchanged.

## [pi-better-goal@0.12.1] - 2026-11-05

### Fixed

- Publish goal and workflow guidance as the `goal` section instead of returning a whole prompt, which suppressed every other package's section. Branch conditions, ordering, and text are unchanged.
- Fail the test helper when a handler returns `systemPrompt`, so a regression that hides sections cannot pass. The helper previously rendered sections from the options object and ignored the return value.
- Append the guidance as text on hosts that render no custom sections. Goal's real 0.84.4 end-to-end session in CI caught the pause instruction vanishing when it was delivered only as a section.

## [pi-better-harness@0.40.1] - 2026-11-04

### Fixed

- Bundle Background Tasks 0.14.1 and Subagents 0.27.1, which stop probing process identity on the task panel's render path and keep the delegation policy in the system prompt instead of re-sending it on every request.

## [pi-better-background-tasks@0.14.1] - 2026-11-04

### Fixed

- Stop spawning `ps` from the task panel. `supervisor.inspect` resolved claim and command identity for every retained task on every paint, synchronously, and the navigator rebuilt the projection twice more per frame. Process start tokens are now memoized for one second (including failures), identity is skipped once a terminal or lost record already decides the task, and a new `supervisor.snapshot` serves projections with durable-record reads only. One refresh now reuses a single projection for 250ms. Measured on six terminal tasks over thirty frames: 360 `ps` spawns and 1781ms became zero spawns and 28ms.
- Signalling paths read the start token without the memo, so a recycled pid cannot inherit a remembered identity.

## [pi-better-subagents@0.27.1] - 2026-11-04

### Fixed

- Carry the delegation policy at the end of the system prompt instead of appending a settings message to every provider request. The message was request-local, so Pi never persisted it: it was written to the prompt cache once per request and never read back, and it repeated a launch instruction on every turn. The system prompt is outside the compaction window and inside the cached prefix, so the policy survives summarization and costs nothing while it is unchanged.
- Stop printing live occupancy in the pushed policy. Counters change as children come and go, which would rewrite the cached prefix; `subagent_settings` still reports them on demand. A `/subagents mode` edit now applies at the next agent start.
- Stop telling a `manual` session to "launch ready, independent, useful work within available capacity". The capacity sentence contradicted the mode line that followed it, and manual sessions fanned work out to several subagents per turn.

## [pi-better-harness@0.40.0] - 2026-11-03

### Added

- Bundle Background Tasks 0.14.0, Subagents 0.27.0, Goal 0.12.0 and Sandbox 0.14.1 for observed parent waits and worker park/resume. Workers keep ownership of assigned validation while supervised commands run and release their capacity slot while waiting.

## [pi-better-background-tasks@0.14.0] - 2026-11-03

### Added

- Supervised local operations persist execution and terminal evidence across worker exit, reload and Pi shutdown. Ambiguous execution is reported as lost and is not automatically relaunched.
- Register all-settled waits, inspect terminal revisions, acknowledge their interpretation, list wait generations and cancel observation separately from stopping the command. Delivery does not consume a wait or complete an assignment.
- Observe supported merge delivery through the installed stateful watcher with `watch_delivery`. Durable operations appear in the task list, navigator and Goal activity view.
- Apply both the captured worker authority and the current Background Tasks policy to worker commands.

## [pi-better-subagents@0.27.0] - 2026-11-03

### Added

- Guarded operation tools let workers launch validation, save a wait checkpoint, exit cleanly and resume the same native conversation once dependencies settle. The attempt can finish while its assignment remains unfinished.
- Recheck parent, branch, Goal, permissions, capacity, cancellation and writer ownership at execution release. Retain original task access across attempts, cancel published continuations by owned identity, and recover or visibly hold interrupted parks.
- Show pending park dispositions in the navigator and protect their conversation and workspace from cleanup. Parking requires Pi SDK 0.82.1 or later; explicit tool exclusions and clean loadouts remain authoritative.

## [pi-better-sandbox@0.14.1] - 2026-11-03

### Fixed

- Strip worker operation bridge credentials from task-command environments in the shared execution helper.

## [pi-better-goal@0.12.0] - 2026-11-03

### Added

- Admit automatic worker resumes only for the owning active parent, eligible branch and current Goal. Pause, permission holds, disabled automatic continuation and unavailable workflow evidence hold resumption. A synchronous admission capability invalidates an earlier grant when state changes before execution release.

## [pi-better-harness@0.39.2] - 2026-11-03

### Fixed

- Bundle Model Router 0.1.2, so a running turn moves to the cheaper provider at a price boundary instead of holding its first choice, and long sessions no longer append one router-state entry per request.

## [pi-better-model-router@0.1.2] - 2026-11-03

### Fixed

- Re-check prices during a turn instead of only at the start of a user turn. A continuation keeps its model while that model is still the cheapest and moves to the other provider when one becomes strictly cheaper at a peak-window boundary. Equal cost keeps the current provider, so a switch never pays a cold prompt cache for no gain.
- Move a retry to the other candidate after any error, and keep the failed model only after a context overflow, where Pi retries that request after compacting the conversation.
- Report router state only when the excluded-provider list changes, so a long session no longer appends one `pi.virtual-model-state` entry per request.

## [pi-better-harness@0.39.1] - 2026-11-03

### Fixed

- Bundle Subagents 0.26.2 and Model Router 0.1.1 so isolated router children load their declared dependencies, including Ollama Cloud, and check their model and tools before the first request.
- Declare host-provided `@sinclair/typebox` as a peer dependency instead of a Harness runtime dependency, avoiding a duplicate runtime copy.

## [pi-better-subagents@0.26.2] - 2026-11-03

### Fixed

- Resolve package `pi.childDependencies` and `pi.childRequirements` declarations recursively, including virtual-model provider dependencies such as Ollama Cloud. Resolve nested dependencies from the declaring package's context and report missing dependencies or cycles before launch.
- Check the selected model, configured authentication, and active tools inside the child before its first request. Refuse changed dependency declarations or configuration between resolution and launch instead of running with configuration drift. These checks do not establish live provider connectivity.

## [pi-better-model-router@0.1.1] - 2026-11-03

### Fixed

- Declare child requirements for the router's DeepSeek and Ollama Cloud candidates so isolated children load the required provider extensions and check candidate availability using the same model selection rules as routing.
- Move `@sinclair/typebox` from runtime dependencies to a host-provided peer dependency, avoiding a duplicate runtime copy in the Harness bundle.

## [pi-better-harness@0.39.0] - 2026-11-02

### Added

- Include Model Router 0.1.0 and its bundled Ollama Cloud provider in the Harness bundle and component installer. Select `router/deepseek-flash-auto` for price-based routing; the selected default model is unchanged. Older Pi hosts receive an upgrade notice and keep the other Harness extensions available.

## [pi-better-model-router@0.1.0] - 2026-11-02

### Added

- Bundle and load `pi-ollama-cloud@0.13.1` so installing the router also supplies its Ollama Cloud provider.
- Standalone `pi-better-model-router` extension with the `router/deepseek-flash-auto` virtual model, an explicit `price` policy, catalog model and price discovery, configurable peak/off-peak prices and UTC schedules, DeepSeek preference on equal prices, stable tool follow-ups, and bounded transient retry fallback. Requires Pi's native virtual-model API; tested with Pi 1.4.0. Not included in the Harness bundle.

## [pi-better-harness@0.38.1] - 2026-11-02

### Changed

- Bundle Subagents 0.26.1, which keeps delegated work alive across a reload, recovers interrupted runs, and reports exactly one completion per terminal run, and Background Tasks 0.13.1, which adds an opt-in step gate and treats only a changed watch outcome as progress. Goal 0.11.0, Sandbox 0.14.0, and SSH 0.1.4 are unchanged.

## [pi-better-subagents@0.26.1] - 2026-11-02

### Added

- Continue an attempt stopped with `subagent_stop` (status `killed`) through `subagent_spawn({ session_id, prompt })`, keeping its saved conversation, workspace, and frozen recipe while the stopped attempt's status, log, and result stay unchanged. A run that ended `failed` or `lost` is still refused. (#626)
- Start a raw page from the newest retained bytes with `tail: true` on `subagent_output` and `subagent_result` in `mode=raw`, then page toward the oldest byte; the final step hands back an append-ready cursor. (#618)

### Changed

- Keep a live subagent child running when the session reloads or quits instead of killing delegated work: shutdown records a durable interruption and warns, and the replacing session re-adopts the record, finalizing an already-finished run from the child's own log. (#625)
- Report an abandoned launch record — a run directory with a prompt but no metadata or log — separately in `subagent_list` instead of as an unknown-ownership gap, and reclaim it after one hour or immediately with `subagent_stop <id>`. (#623)

### Fixed

- Deliver exactly one completion per terminal run: `subagent_stop`, a navigator Close, the reload drain, and orphaned cleanup now record the pending completion instead of leaving the outcome to `subagent_list` polling, and duplicate ordinary callback events are deduplicated by source and id rather than by an enqueue-time status snapshot. (#624)
- Recover an interrupted run across a full Pi restart from the child's own coherent log, and keep a live foreign parent's terminal callback under its original owner instead of delivering it into the resumed conversation. (#625)
- Keep an interrupted run's owed completion for its own conversation, so an unrelated session that finishes first cannot consume it and the rightful session still receives exactly one delivery. (#625)
- Refuse continuation while a recorded child is still alive, so a stopped attempt whose stop signal has not taken effect cannot let two writers append to one saved conversation. (#626)
- Keep a running tool call from being judged stuck after `/reload`: the parent records the call it last saw open, so a bounded log read that no longer contains that call's start does not turn it into "no progress". (#620)
- Stop the supervision ticker on a torn-down instance and let a new launch clear the teardown latch, so a run launched after a session shutdown still settles the health watcher instead of leaving it armed. (#625)
- Report a miscopied cursor as `cursor-corrupt` instead of replaying page 1 as `source-replaced`, and resume only at an offset that a witness recomputed from the current source proves, so a damaged cursor cannot skip unread content or answer "end of text". (#617)
- Stop purging a live launch attempt's artifacts, and re-classify debris under the same per-run metadata lock that publishes a run, so a launch that commits its metadata while a purge waits is preserved. (#623)
- Keep a code point split across writes on a raw tail page, so tail-then-poll returns the whole character once and does not lose it at the page handoff. (#618)

## [pi-better-background-tasks@0.13.1] - 2026-11-02

### Added

- Run a shell task under an opt-in `require_successful_steps` step gate: the command runs under bash `errexit`, so its first unhandled failing step ends the task with that step's exit code, and status reports `(step gate)` with the failing command and the shell's own exit. Handled failures stay green; the gate is refused before any task state exists for `shell: false`, structured `ssh`, and watch checks, which already report their real outcome. (#619)

### Changed

- Count only a changed watch outcome as progress: running a poll, appending its result, and polling on schedule are activity, so a watch that keeps reporting the same thing becomes quiet and then a suspected stall. The outcome is compared by content with sorted JSON keys and without poll timing, and the comparison survives `/reload` and session resume. (#616)

### Fixed

- Report a miscopied log cursor as `cursor-corrupt` instead of `source-replaced` with a replayed first page, and resume only at an offset that a witness recomputed from the current source proves, so unread log content is never skipped. (#617)

## [pi-better-server@0.2.2] - 2026-11-02

### Changed

- Validate the native `/remote` bridge against the required host capabilities instead of requiring exactly Pi 1.2.0, so a client on another Pi version attaches when the native methods exist and an unsupported operation is named in the error. Automatic server setup now targets Pi SDK 1.4.0; Pi 1.2.0 clients need an explicitly configured matching server through `PI_SERVER_COMMAND`. (#636)

## [pi-better-harness@0.38.0] - 2026-11-01

### Changed

- Bundle Subagents 0.26.0 with durable saved conversations, continuation through spawn, and local/global session discovery. (#614)

## [pi-better-subagents@0.26.0] - 2026-11-01

### Changed

- Continue a saved native Pi conversation with `subagent_spawn({ session_id, prompt })`, or use `session_name` for an exact, unambiguous name in the current folder and its descendants. Batch jobs support the same per-job selectors. Each continuation gets a new attempt id while keeping its saved history, workspace, and worker configuration. (#614)
- Let another foreground session continue saved work and receive its callback, with current mandatory permissions and the single-writer lease still enforced. (#614)
- Make `subagent_list()` search the current folder and descendants across foreground sessions, show `session_id` on each row, and use `all: true` for global discovery. Duplicate names report matching session ids instead of guessing. (#614)

### Fixed

- Save new native sessions and compact attempt recipes in the Pi agent directory by default, independently of temporary event-log cleanup. Keep history through repeated sweeps, retry failed recipe publication before reclaiming the last copy, and expose storage failures through the existing incident journal. (#614)
- Refuse missing history or workspaces and prevent an older archived completion from hiding a newer failed attempt. Legacy recipes keep their original paths and require those original files to exist. (#614)

### Removed

- Remove `subagent_resume`, `subagent_release`, and the `retain_session` launch flag. Use spawn with a session selector to continue work; saved native history no longer needs an explicit retention lifecycle. (#614)

## [pi-better-harness@0.37.1] - 2026-11-01

### Fixed

- Bundle Subagents 0.25.1 so default subagents can use native Pi codemode. (#612)

## [pi-better-subagents@0.25.1] - 2026-11-01

### Fixed

- Include native codemode in the default subagent tools on Pi 0.99.1 or newer, explicitly loading it when extension discovery is disabled. Custom tool lists and exclusions still control activation; older SDKs retain their existing tools. (#612)
- Enforce sandbox permissions on nested codemode tool calls and disable direct classifier/image-model globals in confined children. (#612)

## [pi-better-harness@0.37.0] - 2026-11-01

### Changed

- Bundle Subagents 0.25.0. Background Tasks 0.13.0, Goal 0.11.0, Sandbox 0.14.0, and SSH 0.1.4 are unchanged.

## [pi-better-subagents@0.25.0] - 2026-11-01

### Added

- Continue a completed subagent in its own saved conversation with `subagent_resume`. The new attempt keeps the native session, its history, and the frozen launch recipe, and gets its own run id, log, result, timing record, and capacity slot with `resumedFrom`/`rootRunId` lineage. Single and batch launches both resume. (#610)
- Protect a completed conversation and its workspace from ordinary cleanup with `retain_session` on `subagent_spawn`, and drop that protection with `subagent_release`. Retention is optional: resume needs no flag, and release deletes nothing, leaving logs, results, and completed metadata intact. (#610)

### Changed

- Admit one writer per conversation with a cross-process lease held from admission through the child lifetime and finalization, so a duplicate request is refused and a lease left by a dead process is recovered conservatively. Retained launches and continuation need a runtime that provides `node:sqlite`; ordinary one-shot launches remain available without it. (#610)
- Re-apply current mandatory human permissions on every continuation, keep the saved recipe's tools and confinement, and refuse instead of silently changing them: a profile that would alter confinement refuses, and so does current tool or provider configuration that would replace a recorded extension implementation. A missing, ambiguous, or mismatched saved history or workspace refuses rather than starting a replacement conversation. (#610)

## [pi-better-harness@0.36.0] - 2026-10-31

### Changed

- Bundle Subagents 0.24.0, Background Tasks 0.13.0, and Goal 0.11.0. Sandbox 0.14.0 and SSH 0.1.4 are unchanged.
- Share the sticky navigator across Goal, Outcome & Todo, Subagents, and Background Tasks rows. **Sticky navigator** in `/harness-settings` defaults On and saves `piBetterHarness.navigator`; Off moves the navigator into the conversation. (#606)

## [pi-better-subagents@0.24.0] - 2026-10-31

### Added

- Use shared navigator panels, with the standalone package shipping its own copy, for the same sticky navigator setting as Goal, Outcome & Todo, and Background Tasks. (#606)
- Add native Settings, Instructions, and Files pages to `/agents`; Files shows definition and saved-config sources plus the current session edits. (#607)

### Changed

- Save model and effort with Ctrl+S to `agents/settings.json` instead of rewriting Markdown definitions, preserving prompts and other saved fields. Ctrl+S is the only save control. (#607)
- Add independent **Reset to bundled** actions: Settings restores model/effort without changing the prompt, while Instructions restores the prompt while keeping model/effort. (#607)
- Label saved values that inherit the current bundled defaults as `bundled`, so later bundle updates keep applying. (#607)
- Give the Developer role release metadata preparation while leaving delivery and publishing to the coordinator. (#607)

## [pi-better-background-tasks@0.13.0] - 2026-10-31

### Changed

- Use the shared navigator panels, with a standalone copy, so the Background Tasks row follows the shared Sticky navigator setting. (#606)

## [pi-better-goal@0.11.0] - 2026-10-31

### Changed

- Use the shared navigator panels, with a standalone copy, so Goal rows follow the shared Sticky navigator setting. (#606)

## [pi-better-harness@0.35.3] - 2026-10-31

### Fixed

- Bundle Subagents 0.23.3 so a role that resolves an `ollama-cloud` model starts in its isolated child with the provider's auth extension loaded.

## [pi-better-subagents@0.23.3] - 2026-10-31

### Fixed

- Load the built-in `pi-ollama-cloud` provider extension for `ollama-cloud` models in isolated children, so a role that resolves that provider starts with its model auth instead of failing as an unknown model. A `providerExtensions` entry still replaces the built-in entry per provider, and an empty list opts out. (#604)

## [pi-better-harness@0.35.2] - 2026-10-30

### Fixed

- Keep Harness packages off Pi's bottom status row while preserving the native footer, widgets, and permission controls.
- Bundle Subagents 0.23.2, Background Tasks 0.12.2, Goal 0.10.4, and SSH 0.1.4.

## [pi-better-subagents@0.23.2] - 2026-10-30

### Fixed

- Remove navigator status-row writes and show close confirmation inside the navigator, including immediate redraws when confirmation starts or expires.
- Restrict the agent model picker to session-scoped models when available. Preserve saved out-of-scope defaults without offering them as picker choices; keep the unscoped fallback for older hosts.

## [pi-better-background-tasks@0.12.2] - 2026-10-30

### Fixed

- Remove shared navigator status-row writes while preserving two-press stop and dismiss actions with confirmation inside the navigator.

## [pi-better-goal@0.10.4] - 2026-10-30

### Fixed

- Stop writing Goal holds, pause guidance, progress warnings, and background completion notices to Pi's bottom status row. Preserve widgets, commands, permission holds, and pause/resume rules.

## [pi-better-ssh@0.1.4] - 2026-10-30

### Fixed

- Remove the active SSH profile's footer chip while retaining profile inspection, remote execution, and mux management.

## [pi-better-server@0.2.1] - 2026-10-30

### Fixed

- Remove remote connection, upgrade, and disconnect status-row writes. Suppress forwarded status text in the native client while preserving wire events, notifications, widgets, and dialogs.

## [pi-better-harness@0.35.1] - 2026-10-30

### Fixed

- Bundle Subagents 0.23.1 so trusted packages that also register `apply_patch` no longer prevent sandboxed workers from starting. Keep all other component versions unchanged. (#590)

## [pi-better-subagents@0.23.1] - 2026-10-30

### Fixed

- Retain harness ownership of guarded tools when a trusted extension registers the same name at startup or later. Preserve trusted package tools and sandbox source/schema verification without admitting the package's unguarded `apply_patch`. (#590)

### Tests

- Validate linked-worktree Git operations under Outside project = Write and Write & delete with real kernel confinement. Permission defaults are unchanged; Write still denies the metadata rename/removal that Git needs outside the project root. (#591)

## [pi-better-harness@0.35.0] - 2026-10-30

### Added

- Ship a `pi-agent-catalog` executable that runs the shared worker catalog planning from the bundled Subagents package, so Pi and Codex plan agents from one catalog.

### Changed

- Bundle Subagents 0.23.0 with shared worker catalog planning and the Developer role's failure reporting. Keep all other component versions unchanged.

## [pi-better-subagents@0.23.0] - 2026-10-30

### Added

- Export the worker catalog, catalog store, catalog resolver, and model resolution modules, and ship a `pi-agent-catalog` executable shared with the Harness bundle.

### Changed

- Require the Developer role to report a failed check's failing step, error, and evidence location, keep the first failure separate from cleanup errors, and keep long output in files instead of reporting an exit code alone.

## [pi-better-harness@0.34.2] - 2026-10-29

### Changed

- Bundle Subagents 0.22.2 and Background Tasks 0.12.1 with clickable detail-view return controls and hover highlights. Keep all other component versions unchanged.

## [pi-better-subagents@0.22.2] - 2026-10-29

### Added

- Highlight clickable work rows and the detail header's return control on mouse hover without changing keyboard selection.
- Return to the main editor by clicking the detail header's main control or pressing Esc or Left, without stopping the run. Keep work rows clickable inside the detail overlay.

### Fixed

- Keep CI and pull-request monitoring with the coordinator instead of delegated implementation workers.

## [pi-better-background-tasks@0.12.1] - 2026-10-29

### Added

- Highlight clickable work rows and the detail header's return control on mouse hover, and support clicking work rows inside the detail overlay.
- Return from task details to the main editor by clicking the main control or pressing Esc or Left, without stopping the task.

## [pi-better-harness@0.34.1] - 2026-10-29

### Changed

- Reduce the gap between Todo item numbers and text while preserving alignment for multi-digit numbers and workflow issue IDs.
- Bundle Goal 0.10.3 and Subagents 0.22.1 with tighter Goal spacing and clearer agent details. Keep all other component versions unchanged.

## [pi-better-goal@0.10.3] - 2026-10-29

### Fixed

- Remove the standalone Goal clock's trailing blank row so the next widget's leading row provides one separator instead of two.

## [pi-better-subagents@0.22.1] - 2026-10-29

### Changed

- Organize agent catalog details into a spaced overview and aligned setting, value, and origin columns. Stack the overview in narrow terminals and distinguish labels from values with the active theme.
- Show the resolved instruction prompt inline while retaining its full-screen reader.

### Fixed

- Keep Model and Effort visible and selectable when agent details scroll in short terminals. Preserve session edits, explicit saving, and complete wrapped IDs and paths.
- Stop the shared supervision watcher when the last active subagent exits or stops. Leave completion retries to the callback batcher and retain supervision for pending lost-run alerts.

## [pi-better-harness@0.34.0] - 2026-10-29

### Added

- Separate Outcome & Todo display and hooks controls. Display saved state by default, while leaving task-memory hooks Off until explicitly enabled. Preserve saved hook choices and unrelated settings.

### Changed

- Show the accepted outcome as a single muted subtitle beneath Todo. Combine a matching Goal's status and active-time clock with the Todo header, retain click expansion, and keep full outcome details in `/todo`.
- Bundle Goal 0.10.2, Subagents 0.22.0, and Background Tasks 0.12.0 with shared clock ownership and clickable work details.

## [pi-better-goal@0.10.2] - 2026-10-29

### Fixed

- Hand clock display to a matching Harness Todo header without changing Goal's stored trigger, continuation, pauses, or completion. Keep standalone display when the header is hidden, unrelated, or too narrow, and keep the shared clock ticking.

## [pi-better-subagents@0.22.0] - 2026-10-29

### Added

- Open a work row's existing navigator details with a plain left click. Preserve keyboard navigation and editor input, and ignore headers, modified clicks, and stale or missing rows.

## [pi-better-background-tasks@0.12.0] - 2026-10-29

### Added

- Open a background-task row's existing navigator details with a plain left click, using the same guarded mouse navigation as Subagents.

## [pi-better-harness@0.33.1] - 2026-10-29

### Changed

- Bundle Subagents 0.21.1 with the updated Researcher model, six-slot concurrency default, and an Agents shortcut in the Subagents settings menu. Keep all other component versions unchanged.

## [pi-better-subagents@0.21.1] - 2026-10-29

### Added

- Open the Agents catalog directly from the `/subagents` settings menu, closing the settings pane before opening the catalog.

### Changed

- Default the bundled Researcher role to `openai/gpt-6.1-terra` with medium reasoning effort.
- Raise the shipped concurrency cap and its fallback from four to six. Preserve saved defaults and session overrides.

## [pi-better-harness@0.33.0] - 2026-10-29

### Added

- Bundle Sandbox 0.14.0, Subagents 0.21.0, and Background Tasks 0.11.0 with independent application, shell, and command time-limit controls.
- Show direct application commands in the compact transcript.

## [pi-better-sandbox@0.14.0] - 2026-10-29

### Added

- Split command permissions into Run applications and Shell scripts in `/sandbox`, with a separate Command time limit for Main, Subagents, and Background tasks.
- Add guarded direct application execution without shell parsing. Enforce command time limits even when the agent omits a timeout or requests more time.
- Refuse incompatible subagent consumers when a launch requires the new execution restrictions.

### Changed

- Preserve shell access and unlimited command time for existing profiles. Keep all fresh sandbox switches Off, session persistence, and Ctrl+S defaults.

## [pi-better-subagents@0.21.0] - 2026-10-29

### Added

- Give application-only confined subagents the guarded `run_application` tool instead of `bash`, while preserving read-only tool selections and exclusions.
- Snapshot shell permissions and command time limits at launch and enforce them inside the task executor.

## [pi-better-background-tasks@0.11.0] - 2026-10-29

### Added

- Honor Background tasks shell permissions for direct argv launches and refuse shell commands when Shell scripts is Off.
- Apply immutable command time limits to each spawned command and watch check, including after reload, without limiting the watch's overall lifetime.

## [pi-better-harness@0.32.1] - 2026-10-27

### Changed

- Bundle Subagents 0.20.1 with fullscreen agent views, an Effort list column, and settings editable directly from agent details. Keep all other component versions unchanged.

## [pi-better-subagents@0.20.1] - 2026-10-27

### Changed

- Fill the terminal with the agents list, details, settings, and prompt views, adapting visible rows when the terminal resizes.
- Show resolved effort beside the model in the agents list, falling back to the configured effort when resolution is unavailable.
- Edit Model and Effort directly from agent details without pressing `e`. Preserve session-only changes, explicit Ctrl+S saving, inheritance, and prompt inspection.

## [pi-better-harness@0.32.0] - 2026-10-25

### Changed

- Bundle Sandbox 0.13.0, Subagents 0.20.0, and Background Tasks 0.10.0. Keep Goal 0.10.1, Plan 0.9.1, and SSH 0.1.3 unchanged.
- Fresh Main, Subagents, and Background tasks sandbox switches all start Off. Preserve saved choices and explicit opt-in.

## [pi-better-sandbox@0.13.0] - 2026-10-25

### Added

- Add an independent Background tasks column to `/sandbox`, with separate session settings and saved defaults. Migrate older settings by copying Main's values once. (#572)
- Admit verified first-party background tools through a versioned source-and-schema check, so Background permissions control local launches independently of Main's commands switch.

### Changed

- Default all fresh sandbox switches to Off without changing existing saved profiles.
- Explain Background process diagnostics separately from Main and Subagents `process_list` permissions.

## [pi-better-subagents@0.20.0] - 2026-10-25

### Changed

- Default standalone subagent launches to unconfined when no human profile or explicit `sandbox:true` selects confinement. Preserve enabled human profiles and reject attempts to bypass them with `sandbox:false`.
- Report the current human sandbox profile in catalog inspection, including session changes, without claiming confinement has been applied before launch.

## [pi-better-background-tasks@0.10.0] - 2026-10-25

### Added

- Persist launch-time sandbox provenance and report confined, unconfined, or unknown separately from current diagnostic permissions. Existing tasks keep their launch policy after settings changes and reload. (#572)
- Add explicit, permission-gated process diagnostics to status tools. Check recorded process identity before exposing available state, CPU time, and wait evidence; report unsupported or restricted evidence without an unconfined fallback.
- Show quiet work and suspected stalls consistently in status, navigator, and callbacks, with the last observed progress and silence duration. Silence alone never proves a hang or changes task lifecycle.

### Fixed

- Recover suspected-stall observations on new progress or termination, notify once per silent spell, and exclude log-retention writes from progress.
- Keep verbose metadata pagination stable when live process samples change, and retain first-check output-omission notices within the launch budget.

## [pi-better-server@0.2.0] - 2026-10-25

### Added

- Connect `/remote` to the daemon on this machine with `/remote connect localhost`, skipping SSH.
- Name each connection stage and show how long that stage and the whole attempt have taken.

### Changed

- The session browser uses the available terminal height instead of stopping at 10 rows.

### Fixed

- Show Connected once SSH succeeds, and label later server, tunnel, and daemon stages as remote progress.

## [pi-better-server@0.1.3] - 2026-10-23

### Fixed

- Reuse authenticated managed Node runtimes and verified source archives on reconnect, avoiding repeated downloads and uploads while retaining runtime integrity checks.
- Keep the live navigator and status footer visible on the remote home screen in regular and fullscreen modes without showing local conversation history or widgets.
- Keep concurrent activation callers waiting while the coordinator verifies and retires an abandoned staged build, instead of reporting a premature conflict.

## [pi-better-server@0.1.2] - 2026-10-23

### Fixed

- Retire stale staged activation reservations after verified daemon exit, preserving compatibility checks and session state so a newer build can start.
- Expose the managed runtime's bundled Node and npm to package-sync installers when the remote shell does not include them in `PATH`.

## [pi-better-server@0.1.1] - 2026-10-22

### Fixed

- Check and synchronize approved host-level extensions immediately after remote connection, before opening the session browser.
- Show the remote browser on a clean native screen, restoring the local view and history after cancellation or failure.
- Deduplicate and summarize unsupported local-resource warnings, and keep update guidance visible inside the browser.
- Defer unsupported legacy or busy-daemon extension updates without closing sessions or blocking the browser.

## [pi-better-harness@0.31.1] - 2026-10-18

### Changed

- Bundle Goal 0.10.1. Keep all other component versions unchanged.

## [pi-better-goal@0.10.1] - 2026-10-18

### Fixed

- Allow completion and handback after a fresh live scheduler sync confirms the workflow has settled, using read-only copies without changing the bound run files. (#553, #552)

## [pi-better-harness@0.31.0] - 2026-10-18

### Changed

- Bundle Goal 0.10.0. Keep Sandbox 0.12.1, SSH 0.1.3, Background Tasks 0.9.1, Subagents 0.19.1, and Plan 0.9.1.

## [pi-better-goal@0.10.0] - 2026-10-18

### Added

- Goal: scheduler-backed workflow gates. `update_goal` complete and `release_workflow` consult the bound resolve-issues scheduler and refuse while the run has work it can do itself (failing open with a warning when the scheduler cannot run); invoking `/skill:rush-issues` or `/skill:resolve-issues` with no active goal binds one; a scheduler `wait` schedules the next continuation at its stated time without counting as no progress.

## [pi-better-harness@0.30.1] - 2026-10-17

### Changed

- Remove the routine minimal tool-output footer badge while preserving tool-output settings and rendering.
- Bundle Sandbox 0.12.1, SSH 0.1.3, Background Tasks 0.9.1, Subagents 0.19.1, and Goal 0.9.1. Keep Plan at 0.9.1.

## [pi-better-sandbox@0.12.1] - 2026-10-17

### Changed

- Remove the routine sandbox availability footer badge while retaining sandbox enforcement and actionable warnings.

## [pi-better-ssh@0.1.3] - 2026-10-17

### Fixed

- Update the vendored shared SSH runtime with Unix-socket forwarding over multiplexed connections and compatibility with Node.js native TypeScript type stripping.
- Fall back to a short per-user control socket directory when the default SSH control path would exceed the Unix-socket path limit, and require the control socket directory to be owned by the current user.

## [pi-better-background-tasks@0.9.1] - 2026-10-17

### Changed

- Remove the shared work-count footer badge while preserving the keyboard work navigator.

### Fixed

- Update the vendored shared SSH runtime with Unix-socket forwarding over multiplexed connections and compatibility with Node.js native TypeScript type stripping.
- Fall back to a short per-user control socket directory when the default SSH control path would exceed the Unix-socket path limit, and require the control socket directory to be owned by the current user.
- Run the Windows raw-argv trampoline with non-login `bash -c` to avoid loading shell profiles on every spawn. Shell-string commands retain their login-shell behavior. (#533)

## [pi-better-subagents@0.19.1] - 2026-10-17

### Changed

- Remove the shared work-count footer badge while preserving the keyboard work navigator.

### Fixed

- Guard asynchronous child finalizers and recovery-snapshot callbacks against stale session contexts, and clear the captured UI context on session shutdown. (#528)

## [pi-better-goal@0.9.1] - 2026-10-17

### Changed

- Remove the routine background-count footer badge while preserving paused, stalled, and question feedback.

## [pi-better-harness@0.30.0] - 2026-10-16

### Changed

- Bundle Subagents 0.19.0 with model-visible live settings, read-only capacity inspection, and launch-time enforcement of cap changes. Keep all other component versions unchanged.

## [pi-better-subagents@0.19.0] - 2026-10-16

### Added

- Add the read-only `subagent_settings` tool with effective delegation mode, concurrency limit, setting sources, a stable revision, and running/reserved/available slots.
- Refresh one temporary settings context block before every model request, including continuations after mid-run settings changes, without accumulating snapshots in session history.

### Fixed

- Refresh cached configuration when saved settings change, preserving session overrides.
- Recheck live capacity immediately before child creation so a lowered cap applies to launches still awaiting preparation, without stopping existing children.

## [pi-better-harness@0.29.2] - 2026-10-16

### Fixed

- Extend the active-tool shimmer through the entire visible tool name and detail text, preserving dim details between highlight passes and stable terminal layout.

### Changed

- Bundle Plan 0.9.1 with eligible completion counts and delayed hiding of canceled rows. Keep all other component versions unchanged.

## [pi-better-plan@0.9.1] - 2026-10-16

### Fixed

- Exclude canceled workflow items from the completion-count denominator, recognizing both `canceled` and `cancelled` spellings.
- Hide canceled rows 30 seconds after first observing cancellation without deleting workflow records. Preserve deadlines across session reloads and show reactivated items immediately.
- Keep an open full-plan view synchronized with cancellation, expiry, and reactivation.

## [pi-better-harness@0.29.1] - 2026-10-15

### Changed

- Bundle Goal 0.9.0 with the workflow re-read after compaction. Keep all other component versions unchanged. (#462)

## [pi-better-goal@0.9.0] - 2026-10-15

### Added

- After a context compaction, re-inject the bound workflow coordinator skill as a `workflow-rehydrate` message. A skill's `scripts/rehydrate.mjs` (or `rehydrate.mjs`) output decides the text, and empty output injects nothing; without a script, or when it fails, the model is told to re-read its `SKILL.md` in full. (#462)

## [pi-better-harness@0.29.0] - 2026-10-11

### Added

- Define one execution-concurrency policy shared by Subagents, Background Tasks, and Plan. Start ready independent work concurrently, record concrete serialization constraints, and ask about unresolved fleet-availability trade-offs.

### Changed

- Bundle Subagents 0.18.0, Background Tasks 0.9.0, and Plan 0.9.0. Keep all other component versions unchanged.

## [pi-better-subagents@0.18.0] - 2026-10-11

### Changed

- Apply the shared Harness execution policy independently of subagent delegation mode. Manual mode still forbids proactive subagents but permits concurrent foreground and background operations.

## [pi-better-background-tasks@0.9.0] - 2026-10-11

### Added

- Inject the shared Harness execution policy in standalone sessions so independent long-running operations are launched concurrently instead of waiting for each other without a concrete constraint.

## [pi-better-plan@0.9.0] - 2026-10-11

### Changed

- Apply the shared Harness execution policy to ready independent milestones, including separate per-host migrations, without making concurrency depend on subagent delegation mode.
- Preserve workflow-owned plans while delivering the shared policy once per prompt, including sessions without a generic plan.

## [pi-better-harness@0.28.2] - 2026-10-09

### Changed

- Bundle Goal 0.8.4 with resumable workflow handbacks. Keep all other component versions unchanged. (#457)

## [pi-better-goal@0.8.4] - 2026-10-09

### Changed

- `release_workflow` pauses its Goal as a `handback`, which the user's go-ahead (conversational resume), `/goal resume`, or `alt+g` resumes. Resuming rebinds the coordinator skill instead of requiring it to be reinvoked first. `release_workflow` is for unfinished handbacks; a finished workflow completes its Goal. (#457)

## [pi-better-harness@0.28.1] - 2026-10-09

### Changed

- Bundle Goal 0.8.3 with released-workflow pauses and sticky no-progress holds. Keep all other component versions unchanged. (#455)

## [pi-better-goal@0.8.3] - 2026-10-09

### Fixed

- Pause the associated Goal when its workflow is released, preserving its unfinished objective and requiring explicit skill re-entry before resuming. (#455)
- Keep exhausted no-progress holds closed across conversation, callbacks, settings, reloads, and interrupts. Only `/goal resume` or `alt+g` reopens them.
- Prevent model-triggered resume from bypassing an exhausted hold after an interrupt.

## [pi-better-harness@0.28.0] - 2026-10-08

### Added

- Add a traveling highlight to running tool names in fullscreen Pi, with a persisted Tool animation: Shimmer / Off setting. (#452)

### Changed

- Color the tool icon and name together: accent while running, muted on completion, and error color on failure. Keep arguments dim and preserve status labels.
- Use a lighter, theme-aware highlight without moving text, changing row widths, or disturbing editor focus. Animate only visible fullscreen rows; keep scrollback rendering static.
- Keep all bundled component versions unchanged.

## [pi-better-harness@0.27.2] - 2026-10-08

### Changed

- Bundle Plan 0.8.0 with a compact, foldable checklist and read-only workflow handoffs. Keep all other component versions unchanged. (#450)

## [pi-better-plan@0.8.0] - 2026-10-08

### Added

- Show up to five relevant steps, following active work from the beginning through the middle to the end, with counts for omitted steps. (#450)
- Expand or collapse the plan with a fullscreen mouse click or `/plan expand` and `/plan collapse`, preserving editor input and saving the display preference across reloads and session branches.
- Include start, middle, near-end, and expanded screenshot examples in a shorter README, with a packaged technical reference.

### Fixed

- Keep released workflow plans visible as read-only handoffs without granting permission to write. Clear or replace them explicitly, and invalidate old bindings when a workflow is newly invoked.
- Use singular labels when only one step is omitted.

## [pi-better-harness@0.27.1] - 2026-10-07

### Fixed

- Fold custom transcript messages from any extension into quiet disclosure rows in Minimal mode, including background completion batches and subagent health/timing alerts.
- Preserve original message payloads and custom renderers when expanded through Ctrl+O or fullscreen clicks, with cleanup across reloads and shared hook owners.
- Keep all bundled component versions unchanged.

## [pi-better-harness@0.27.0] - 2026-10-07

### Added

- Bundle disabled-by-default, local-only sandbox permission diagnostics with redacted summaries and explicit local export. (#445)

### Changed

- Bundle Sandbox 0.12.0, Subagents 0.17.0, and Background Tasks 0.8.0. Keep Goal, Plan, and SSH versions unchanged.

## [pi-better-sandbox@0.12.0] - 2026-10-07

### Added

- Add `/sandbox diagnostics` opt-in, status, summary, export, and off commands, retaining history when disabled. (#445)
- Collect redacted foreground policy refusals and trusted OS permission errors without changing enforcement or tool outcomes.
- Bound local evidence to 2,000 observations, 1 MiB, and 30 days, with signed records, keyed identities, and explicit journal gaps.

### Changed

- Keep diagnostic storage fail-closed under paused writers and orphaned locks, with no age-based lock eviction.

## [pi-better-subagents@0.17.0] - 2026-10-07

### Added

- Relay fixed, redacted worker observations to the trusted parent as agent-reported evidence, preserving worker runtime metadata and deduplicating retained reports across reloads. (#445)
- Keep the global diagnostic journal and installation key inaccessible to confined workers; grant no new permissions.

## [pi-better-background-tasks@0.8.0] - 2026-10-07

### Added

- Collect redacted local spawn and watch preflight refusals and trusted launch permission errors when sandbox diagnostics are enabled. (#445)
- Preserve task outcomes and avoid classifying arbitrary shell output or nonzero exits as sandbox evidence.

## [pi-better-harness@0.26.1] - 2026-10-07

### Fixed

- Collapse compaction summaries to one quiet row in Minimal mode, retaining the original summary when expanded.
- Show compact argument hints for tools without a custom call renderer, using the generic icon fallback.
- Keep all bundled component versions unchanged.

## [pi-better-harness@0.26.0] - 2026-10-07

### Added

- Add an Agents catalog shortcut to `/harness-settings`. Save catalog model and effort defaults with Ctrl+S. (#442)

### Fixed

- Persist tool-output defaults in global `settings.json`, retaining branch-local choices on resume and rolling back failed saves.
- Render compact call headers for Harness tools in Minimal mode while preserving native expanded results and custom call renderers.

### Changed

- Bundle Subagents 0.16.0, Background Tasks 0.7.1, Goal 0.8.2, and Sandbox 0.11.1 with durable global Harness defaults. Keep Plan and SSH versions unchanged.

## [pi-better-subagents@0.16.0] - 2026-10-07

### Added

- Contribute the Agents catalog shortcut to the Harness settings hub. (#442)

### Fixed

- Save Subagents and callback defaults under `piBetterHarness` in global `settings.json`, preserving defaults across reinstalls and migrating legacy settings on first use.

## [pi-better-background-tasks@0.7.1] - 2026-10-07

### Fixed

- Persist shared callback defaults in global `settings.json` with legacy migration, compatible locking, and preservation of unrelated Pi settings. (#442)

## [pi-better-goal@0.8.2] - 2026-10-07

### Fixed

- Persist Goal preferences in global `settings.json` so saved defaults survive reinstalls, and migrate validated legacy preferences on first use. (#442)

## [pi-better-sandbox@0.11.1] - 2026-10-07

### Fixed

- Persist activation, permission profiles, and deny-rule defaults in global `settings.json` with legacy migration and atomic updates that preserve unrelated Pi settings and symlinked dotfiles. (#442)
- Keep deny-rule resets durable without reimporting legacy overrides.

## [pi-better-harness@0.25.0] - 2026-10-06

### Changed

- Bundle Plan 0.7.0 with the universal `update_plan` API for workflow binding, reloading, and saved transitions. (#440)
- Keep all other bundled component versions unchanged.

## [pi-better-plan@0.7.0] - 2026-10-06

### Changed

- Make `update_plan` the universal planning interface: bind or reload workflow checkpoints with `workflow.path` and `revision`, or save transitions with `event` and `changes`. Binding and the first transition can be combined in one call. (#440)

### Removed

- Remove the separate `sync_workflow_plan` tool. Move its `{path, revision}` arguments into `update_plan`'s `workflow` object; existing persisted bindings remain compatible.

## [pi-better-harness@0.24.0] - 2026-10-06

### Added

- Highlight compact tool calls and completed-block disclosures on hover in fullscreen Pi, using the theme selection background or reverse video when no background is supplied. (#438)

### Changed

- Center tool icons in a fixed three-column gutter while preserving the quiet name, argument, and state styling.
- Keep all bundled component versions unchanged.

### Fixed

- Clear hover feedback on pointer exit, scrolling, expansion, mode changes, resize, and reload without changing click disclosure or Ctrl+O behavior.

## [pi-better-harness@0.23.0] - 2026-10-06

### Added

- Fold each consecutive completed tool block into an expandable summary with call and failure counts, keeping assistant text visible. (#436)

### Changed

- Indent minimal tool rows and use one tool-specific icon whose color indicates state, with quieter tool names and dimmer arguments.
- Fold tool blocks only when the agent settles, preserving active retries and automatic continuation.
- Keep all bundled component versions unchanged.

### Fixed

- Synchronize automatic folding with Pi's tool-expansion state so the next Ctrl+O reopens tool details.
- Preserve tool-block grouping, click disclosure, and native expansion across reload and saved-session resume.

## [pi-better-plan@0.6.0] - 2026-10-06

### Added

- Distinguish implemented, review passed, and delivered Rush issue rows. Only delivered units count as complete; code-done units remain in flight until delivery. (#429, #428)

## [pi-better-harness@0.22.0] - 2026-10-06

### Added

- Add Tool output: Normal / Minimal directly to `/harness-settings`, sharing the existing session preference and `/tool-output` command shortcuts. (#434)

### Changed

- Style compact tool calls as muted activity rows with inline command/path context, distinct from conversation input.
- Preserve click-to-expand full native tool details in newer Pi fullscreen mode; Ctrl+O remains available in all terminal modes.
- Bundle Plan 0.6.0 with the implemented, review passed, and delivered row states from #429.
- Keep all other bundled component versions unchanged.

### Fixed

- Restore tool-output session preferences across branch navigation, reload, and saved-session resume, and keep failed saves from applying rejected changes.

## [pi-better-harness@0.21.0] - 2026-10-06

### Added

- Add `/harness-settings` with shortcuts to loaded Sandbox, Subagents, and Goal settings. Each package retains its direct settings command and standalone configuration ownership.
- Add Completions while busy with Wait until idle and Steer active run modes. Changes autosave to the current session; Ctrl+S saves the default for future sessions without changing already-open sessions. (#425, #432)
- Record the next-prompt suggestion design, with inference deferred until safe public auth/header resolution is available. (#426)

### Changed

- Bundle Subagents 0.15.0 and Background Tasks 0.7.0 with shared callback delivery settings and tool-boundary completion batching.
- Remove `PI_BETTER_CALLBACK_WHILE_BUSY`; configure callback delivery through `/harness-settings` instead.
- Keep Sandbox 0.11.0, Goal 0.8.1, Plan 0.5.4, and SSH 0.1.2 unchanged.

## [pi-better-subagents@0.15.0] - 2026-10-06

### Added

- Support shared session callback delivery settings and explicit saved defaults for standalone and bundled installations. (#432)
- Aggregate busy-run completions into one steering message after the last active tool ends when Steer active run is enabled. (#425)

### Changed

- Remove `PI_BETTER_CALLBACK_WHILE_BUSY` support; retain Wait until idle as the default.

### Fixed

- Hold callbacks during compaction and preserve retries, receipts, deduplication, and session ownership across delivery-mode changes.
- Prevent failed session writes from activating rejected settings and keep saved defaults isolated from already-open sessions.

## [pi-better-background-tasks@0.7.0] - 2026-10-06

### Added

- Support shared session callback delivery settings and explicit saved defaults for standalone and bundled installations. (#432)
- Batch mixed background-task and subagent completions at the final active-tool boundary when Steer active run is enabled. (#425)

### Changed

- Remove `PI_BETTER_CALLBACK_WHILE_BUSY` support; retain Wait until idle as the default.

### Fixed

- Hold callbacks during compaction and preserve retries, receipts, deduplication, and session ownership across delivery-mode changes.
- Prevent failed session writes from activating rejected settings and keep saved defaults isolated from already-open sessions.

## [pi-better-harness@0.20.0] - 2026-10-05

### Changed

- Fold minimal tool output into one truncated call header per running or completed tool, hiding result bodies, images, boxes, and spacers while preserving full-output expansion. (#422)
- Bundle Sandbox 0.11.0, Subagents 0.14.1, Goal 0.8.1, and Background Tasks 0.6.6 with the current sandbox settings and permission-blocker fixes.
- Keep Plan 0.5.4 and SSH 0.1.2 unchanged.

## [pi-better-sandbox@0.11.0] - 2026-10-05

### Changed

- Default fresh Main and Subagents Process access profiles to Read; retain explicit saved restrictions and legacy Off values. (#422)
- Display explicitly built-in tool groups as `built-in` in `/sandbox` without changing saved package identities or admission rules. (#422)

### Fixed

- Avoid optional Git index locks during confined inventory without broadening permissions; preserve explicit environment overrides and required writes. (#421)

## [pi-better-subagents@0.14.1] - 2026-10-05

### Fixed

- Retain actionable permission blockers and failure history, validating worker-report provenance and failing closed when scope is incomplete. (#420)
- Avoid optional Git index locks during confined inventory. (#421)
- Carry built-in tool display provenance without changing package admission identities. (#422)

## [pi-better-goal@0.8.1] - 2026-10-05

### Fixed

- Preserve durable permission holds and require explicit human release for one same-scope retry, preventing automatic repeated attempts against permission blockers. (#420)

## [pi-better-background-tasks@0.6.6] - 2026-10-05

### Fixed

- Carry the strict shared permission-blocker and failure-observation contracts used by trusted worker reports. (#420)

## [pi-better-harness@0.19.0] - 2026-10-04

### Changed

- Adopt the refined pi monogram in the project and npm README headers and all eight package gallery previews.
- Bundle Goal 0.8.0, Sandbox 0.10.0, Subagents 0.14.0, and Background Tasks 0.6.5, including the newly merged goal and sandbox settings.
- Keep Plan 0.5.4 and SSH 0.1.2 unchanged.

## [pi-better-goal@0.8.0] - 2026-10-04

### Added

- Make Escape pausing configurable in `/goal settings`, with session persistence and Ctrl+S default saving. (#416)

## [pi-better-sandbox@0.10.0] - 2026-10-04

### Added

- A human-controlled Process access setting and fixed read-only `process_list` adapter for current-user process names and PIDs. Process access remains Off by default and does not grant arbitrary commands or process control. (#417)

### Changed

- Use Write & delete consistently for full file permissions and default new Subagents profiles to writable stored credential files, retaining saved profile values. (#414)

## [pi-better-subagents@0.14.0] - 2026-10-04

### Added

- Admit the guarded `process_list` adapter under the launcher-selected Process access permission without exposing arbitrary shell commands. (#417)

### Changed

- Carry the updated sandbox settings, labels, and new-profile credential defaults. (#414)

## [pi-better-background-tasks@0.6.5] - 2026-10-04

### Changed

- Synchronize the shared sandbox policy type with the optional Process access field; omitted legacy profiles remain Off. (#417)

## [pi-better-harness@0.18.0] - 2026-10-04

### Changed

- Bundle Goal 0.7.0 with the interactive `/goal settings` page and independent automatic continuation and conversational resume controls. (#412)
- Bundle Background Tasks 0.6.4 and Subagents 0.13.1 so ordinary completions accumulate while Pi is busy and produce one bounded aggregate when it becomes available. (#410)
- Bundle Sandbox 0.9.1, SSH 0.1.2, and Plan 0.5.4 with updated package gallery metadata and documentation.

## [pi-better-goal@0.7.0] - 2026-10-04

### Added

- Open an interactive settings page with `/goal settings`. Toggle automatic idle/background-drain continuation independently from conversational resume after Escape; both settings persist immediately and default to enabled. Text commands remain available outside the TUI. (#412)
- Preserve goal kickoff, explicit `/goal resume`, and `alt+g` with either or both settings disabled.

## [pi-better-background-tasks@0.6.4] - 2026-10-04

### Fixed

- Keep ordinary completion callbacks queued while Pi is busy, aggregate them with subagent completions on availability, and hold new arrivals until the next run settles. Preserve urgent alert delivery and reload continuity. (#410)

## [pi-better-subagents@0.13.1] - 2026-10-04

### Fixed

- Aggregate ordinary subagent completions with background-task completions only when Pi is available; avoid separate deferred turns and hold arrivals during callback runs. Support shared lifecycle identity across Pi versions and reload. (#410)

## [pi-better-sandbox@0.9.1] - 2026-10-04

### Changed

- Include package gallery preview metadata and document macOS Seatbelt's setuid/setgid process-inspection limitation without weakening sandbox permissions.

## [pi-better-ssh@0.1.2] - 2026-10-04

### Changed

- Include package gallery preview metadata and strengthen packed-extension, output-capture, process-termination, and session-isolation regression coverage.

## [pi-better-plan@0.5.4] - 2026-10-04

### Changed

- Include package gallery preview metadata in the manifest and README.

## [pi-better-harness@0.17.1] - 2026-10-04

### Fixed

- Bundle Plan 0.5.3 so `resolve-issues` and other compatible workflows can display and update owner-bound task plans. (#407)

## [pi-better-plan@0.5.3] - 2026-10-04

### Fixed

- Bind compatible persisted task plans to any active workflow, including `resolve-issues`, instead of requiring the `rush-issues` skill name. Display the actual owner and retain path confinement, revision checks, and the shared task-plan contract. (#407)
- Reject cross-owner bindings on reads, updates, and session restore; hide cached plan views when persisted ownership changes even if the ownership event is missed.

## [pi-better-harness@0.17.0] - 2026-10-03

### Changed

- Bundle subagents 0.13.0 and sandbox 0.9.0 with session-persisted settings and Ctrl+S default saving.
- Keep Goal 0.6.1, including its 60-second default continuation delay.

## [pi-better-subagents@0.13.0] - 2026-10-03

### Added

- Edit agent and role model and effort from `/agents`; changes persist on the active session branch and affect discovery and new single and batch launches. Ctrl+S saves the selected definition's own defaults without flattening inheritance or modifying bundled roles.

### Changed

- Simplify `/subagents` settings to one editable value column styled like `/sandbox`. Edits persist for the session; Ctrl+S saves mode and concurrency defaults, and reset restores saved defaults.
- Remove selectable save rows from the subagent and agent settings pages.

## [pi-better-sandbox@0.9.0] - 2026-10-03

### Changed

- Persist permission edits and confirmed `/sandbox on|off` changes on the active session branch across resume, reload, fork, and tree navigation. New sessions inherit saved defaults.
- Save defaults with Ctrl+S only in the permissions page; Enter folds tool groups. Keep independent Main and Subagents permission profiles and existing default and deny-rule commands.

### Fixed

- Reject malformed session permissions without falling back to a broader policy.
- Preserve enforcement and session history when activation persistence fails; successful retries remain durable.

## [pi-better-harness@0.16.0] - 2026-10-03

### Changed

- Bundle Sandbox 0.8.2, Subagents 0.12.0, and Goal 0.6.1: independent shell sandbox profiles, unified subagent settings, and a 60-second default continuation delay.

## [pi-better-subagents@0.12.0] - 2026-10-03

### Added

- A unified `/subagents` settings page for delegation mode and concurrency, with session-local changes and saved defaults.

### Fixed

- Give each confined shell invocation its own profile so overlapping launches cannot rewrite a profile another sandbox process is reading. Retire profiles after execution, spawn failure, timeout, or cancellation without changing permission rules. Historical sandbox profile-reading failures remain unconfirmed as instances of this race.

## [pi-better-sandbox@0.8.2] - 2026-10-03

### Fixed

- Use independent per-invocation shell profiles for the Main task executor and clean them up after execution or launch failure. Concurrent calls retain the same sandbox policy and protected-path rules.

## [pi-better-goal@0.6.1] - 2026-10-03

### Changed

- Increase the default automatic continuation delay from 30 seconds to 60 seconds. Existing explicit delay configuration still takes precedence.

## [pi-better-harness@0.15.3] - 2026-10-02

### Changed

- Bundle `pi-better-plan@0.5.2` with corrected rush-issues fleet stages and warehouse-only canary display. (#402)

## [pi-better-plan@0.5.2] - 2026-10-02

### Changed

- The rush-issues plan board names its fleet stages as the skill records them: `implement` instead of `combine`, and `ci` instead of `cicd` (the skill has no deploy stage). `workflow_plan_update` accepts `ci` as a delivery status; `cicd` stays valid for older plans.
- The board hides the `canary` cell unless the run has warehouse (data) work: a unit with `warehouseCanary` set, or the run-level `warehouseCanaryRequired` flag. When shown, it comes last, after `ci`, where the canary runs.

## [pi-better-harness@0.15.2] - 2026-10-02

### Changed

- `/tool-output minimal` hides tool blocks completely, including running calls, errors, headers, summaries, and blank tool spacers. Ctrl+O and normal mode still reveal the original output; agent-facing results are unchanged.

## [pi-better-harness@0.15.1] - 2026-10-02

### Fixed

- Minimal tool output patches the running bundled Pi renderer instead of a separate unbundled SDK class. Tool results now hide and finished runs fold in Pi 1.0.0's bundled CLI; Ctrl+O and normal mode still reveal the original results.

## [pi-better-harness@0.15.0] - 2026-10-02

### Added

- `/tool-output minimal` folds each finished tool run into one line after later model text is on screen. The live run stays open. Ctrl+O and a click still reveal results.

### Changed

- Bundle sandbox 0.8.1, subagents 0.11.0, and background-tasks 0.6.3.

## [pi-better-sandbox@0.8.1] - 2026-10-02

### Changed

- `ctrl+s` saves `/sandbox` settings from any row on the first press. Enter on Save also saves immediately, including looser defaults, and the note names what loosened.

## [pi-better-subagents@0.11.0] - 2026-10-02

### Added

- The navigator `main` row opens a detail sheet. `m` cycles the session delegation mode. `ctrl+s` saves that mode as the next session's default. `x` does not stop main.
- `/subagents save` writes the current mode into `config.json` after confirmation when a UI is available.

### Changed

- `/tool-output`, `/subagents`, and `/agents` show their options in the slash-menu subtitle.
- Child tool and model incident summaries stay out of navigator rows and detail chrome. Run status, transcripts, result-tool diagnostics, and callbacks are unchanged. Tool names render as `bash` and `read`, without a `tool` prefix.

## [pi-better-background-tasks@0.6.3] - 2026-10-02

### Changed

- Bundle the navigator that hides incident summaries from row chrome, shows plain tool names, and forwards `ctrl+s` on a detail sheet.

## [pi-better-harness@0.14.0] - 2026-10-01

### Changed

- Bundle Goal 0.6.0: ten outer no-progress retries with linear backoff, timer-overflow protection, explicit held-goal recovery, and durable background-drain progress. Pi's inner network retry settings remain unchanged. Callback-inbox changes are not included.

## [pi-better-goal@0.6.0] - 2026-10-01

### Changed

- pi-better-goal: automatic continuation now allows ten identical no-progress retries (was three) before holding the goal, and backs off linearly: each identical outcome waits one more grace period than the last (30s, 60s, 90s, ... by default). New evidence, interactive input or a background drain resets it to the base delay. `PI_BETTER_GOAL_MAX_NO_PROGRESS_RETRIES` still overrides the limit.

### Fixed

- pi-better-goal: saturate calculated continuation delays at Node's timer limit instead of overflowing into a 1 ms retry.
- pi-better-goal: `/goal resume` reopens an active no-progress hold without accruing its active clock twice, while preserving the existing paused-goal and model-resume policies.
- pi-better-goal: persist background-drain progress before activity listeners run, invalidate cached pre-drain evidence, and preserve progress across callback cancellation; repeated active-to-idle cycles with the same task identity each reset backoff.
- pi-better-goal: reject stale collections and in-flight wake audits after goal/turn/session changes or cancellation, without treating missing evidence as a synthetic empty turn.

### Added

- pi-better-goal: real Pi runtime coverage proving inner exponential network retries finish before the Goal ledger updates, and held goals recover through the actual command path. The pinned Pi 0.99.1 compatibility lane runs this check.

## [pi-better-harness@0.13.1] - 2026-09-30

### Changed

- Bundle subagents 0.10.0 with typed foreground native Pi codemode batch launch receipts. Publish the component before this bundle; confined-child codemode and busy-period callback coalescing remain unchanged.

## [pi-better-harness@0.13.0] - 2026-09-30

### Added

- Global minimal tool-output toggle to keep tool output compact across the harness. (#382)

### Changed

- Bundle sandbox 0.8.0 with foldable package/provider tool groups, single-Space toggles, and more visible selection styling. (#384)

## [pi-better-sandbox@0.8.0] - 2026-09-30

### Added

- Two-level trusted-tool groups by package/provider, with folding, bulk selection, partial-selection checkboxes, and selected/total counts. Saved permissions remain individual tool/package grants. (#384)

### Changed

- One Space applies every permission toggle immediately. Saving looser defaults still requires a second Enter.
- Focused rows use a full-width colored background and bold text; the active Main/Subagents cell also uses inverse styling. (#384)

## [pi-better-subagents@0.10.0] - 2026-09-30

### Added

- Native Pi codemode launch receipts for foreground `subagent_spawn_batch` calls on Pi 0.99.1+: typed launch status, batch identity, and launched, failed, and skipped job lists. Direct-call text, catalog snapshots, capacity reservations, and per-run callbacks remain unchanged. Codemode cancellation does not stop launched children.
- Real native-codemode integration coverage for durable run IDs, partial launches, capacity skips, clarification, and permission-hook denial, with a pinned SDK compatibility check in CI.
- Package the usage guide documenting codemode setup and launch receipt handling. Codemode in confined children and busy-period callback coalescing are not enabled by this release.

## [pi-better-harness@0.12.3] - 2026-09-29

### Changed

- Bundle sandbox 0.7.3, plan 0.5.1, subagents 0.9.3, and background-tasks 0.6.2: credential permissions stay independent under broad outside writes, long-running subagents default to stall detection without elapsed-time limits, and `/plan` and `/subagents` provide argument completions.

## [pi-better-sandbox@0.7.3] - 2026-09-29

### Changed

- `Outside project = Write` now respects the independent Stored credentials setting instead of forcing it Off. The default Read setting exposes known file-based credentials such as `~/.npmrc` to confined tasks without permitting credential writes. (#379)

## [pi-better-plan@0.5.1] - 2026-09-29

### Changed

- `/plan` now provides labeled, described argument completions for its display and pinning commands. (#379)

## [pi-better-subagents@0.9.3] - 2026-09-29

### Changed

- Soft deadlines and hard ceilings are disabled by default. The 10-minute no-progress wake remains enabled, and callers can still opt into `deadline_minutes` or `max_minutes`. (#378)
- `Outside project = Write` now respects the independent Stored credentials setting, and `/subagents` provides labeled mode completions. (#379)

## [pi-better-background-tasks@0.6.2] - 2026-09-29

### Changed

- The vendored sandbox policy now respects the independent Stored credentials setting under `Outside project = Write`. (#379)

## [pi-better-harness@0.12.2] - 2026-09-28

### Changed

- Bundle subagents 0.9.2: `subagent_result` states its default and maximum page budgets as the exact `max_bytes` values, 2048 and 8192 bytes.

## [pi-better-subagents@0.9.2] - 2026-09-28

### Changed

- `subagent_result` now states its default and maximum page budgets as 2048 and 8192 bytes, so agents can pass the exact `max_bytes` value without converting from KiB notation. (#376)

## [pi-better-harness@0.12.1] - 2026-09-28

### Fixed

- Bundle sandbox 0.7.2, subagents 0.9.1 and background-tasks 0.6.1: macOS sandbox pre-checks fold case on every volume, as Seatbelt does; the Linux placeholder notice says to remove it before creating the real target.

## [pi-better-sandbox@0.7.2] - 2026-09-28

### Fixed

- On macOS the write, read, and remove pre-checks now fold case on every volume, as Seatbelt does, instead of probing whether the volume is case-insensitive. On a case-sensitive APFS volume the policy and the kernel now agree: `~/.SSH` is refused like `~/.ssh`, and a directory differing from the workspace only in case gets the workspace's rights. Linux never folds. ADR 0008 notes the case-sensitive-volume consequence. (#358)
- The one-line notice a Linux launch prints when it leaves an empty read-only placeholder for a dangling protected link now tells the user to remove the placeholder before creating the real target. (#358)

## [pi-better-subagents@0.9.1] - 2026-09-28

### Fixed

- On macOS the write, read, and remove pre-checks now fold case on every volume, as Seatbelt does, instead of probing whether the volume is case-insensitive. On a case-sensitive APFS volume the policy and the kernel now agree: `~/.SSH` is refused like `~/.ssh`, and a directory differing from the workspace only in case gets the workspace's rights. Linux never folds. ADR 0008 notes the case-sensitive-volume consequence. (#358)
- The one-line notice a Linux launch prints when it leaves an empty read-only placeholder for a dangling protected link now tells the user to remove the placeholder before creating the real target. (#358)

## [pi-better-background-tasks@0.6.1] - 2026-09-28

### Fixed

- On macOS the write, read, and remove pre-checks now fold case on every volume, as Seatbelt does, instead of probing whether the volume is case-insensitive. On a case-sensitive APFS volume the policy and the kernel now agree: `~/.SSH` is refused like `~/.ssh`, and a directory differing from the workspace only in case gets the workspace's rights. Linux never folds. ADR 0008 notes the case-sensitive-volume consequence. (#358)
- The one-line notice a Linux launch prints when it leaves an empty read-only placeholder for a dangling protected link now tells the user to remove the placeholder before creating the real target. (#358)

## [pi-better-harness@0.12.0] - 2026-09-28

### Changed

- Bundle subagents 0.9.0: roles take and show short names (`role: "developer"`); agent ids ignore case; a blank role or agent is refused.

## [pi-better-subagents@0.9.0] - 2026-09-28

### Changed

- pi-better-subagents: roles are typed and read by their short name. The `role` field of `subagent_spawn`, `subagent_spawn_batch` (per job and `shared`), `agents_catalog` inspect, and `/agents create|import-codex --role` accept `developer` for `role.developer`, trimmed and case-insensitive; the prefixed id keeps working. A role field only ever selects a role, never an `agent.*` named agent, and an unknown name fails with the list of valid role names. Named agent ids in `agent` and inspect are trimmed and lowercased too, and a present-but-blank `role` or `agent` is rejected instead of launching a catalog-free child. `agents_catalog` list lines, navigator details, and the launch override note (`role developer default openai/gpt-6-sol@high`) show the short name; inspect output, structured details, role files, and run metadata keep the stored `role.` id. (#370)

## [pi-better-harness@0.11.0] - 2026-09-28

### Changed

- Bundle subagents 0.8.0: `agents_catalog` shows each role's default model, spawn guidance says to omit `model` to use it, and the launch line flags an override or a fallback.

## [pi-better-subagents@0.8.0] - 2026-09-28

### Changed

- Role default models are now visible, so an orchestrator stops guessing them. `agents_catalog` list and inspect lines end with each role's and named agent's default model and effort (for example `default openai/gpt-6-sol@high`), and the structured view carries it as `defaults`. The spawn and batch guidance says to omit `model` and `thinking` to use that default and to name one only for a stated reason. A catalog launch whose model or effort differs from its role or agent default says so on its launch line, for example `model openai/gpt-6-astra@high (role default openai/gpt-6-sol@high)`, including each batch job and batch `shared` settings. A fallback from an unavailable default reads `(role default … unavailable; foreground fallback)` and a capped effort adds `effort capped at … by the model`, so neither looks like an override to undo. A launch on the default adds nothing. (#365)

## [pi-better-harness@0.10.0] - 2026-09-28

### Changed

- Bundle goal 0.5.0: an escape-paused goal stays paused while you talk and resumes on a clear go-ahead (`goal_resume`), `/goal resume` or alt+g.

## [pi-better-goal@0.5.0] - 2026-09-28

### Changed

- A goal paused by `escape` stays paused while you talk. Your next message no longer resumes it; the agent answers, and the goal's work loop does not restart. A new `goal_resume` tool, offered to the model only while an `escape`-paused goal waits, resumes it exactly as `/goal resume` does. The agent is told to call it only when your latest message clearly says to proceed ("go", "continue", "ok do it") or answers a decision it asked for with a choice that means proceed, never for questions or discussion. `/goal pause` still resumes only through `/goal resume`, and `goal_resume` refuses it. A new `alt+g` hotkey resumes any paused goal (on a macOS terminal without Option-as-Meta it types `©`; use `/goal resume` there). The status line shows `goal paused · say "go" or /goal resume` (or `goal paused · /goal resume` after `/goal pause`). Goals paused by `escape` under the old rule stay paused until resumed. (#362)

## [pi-better-harness@0.9.0] - 2026-09-28

### Changed

- Bundle subagents 0.7.1, background-tasks 0.6.0 and sandbox 0.7.1: a watch shows its first check and flags checks that run blind; the Linux sandbox guards only the first missing part of a dangling dotfile target; macOS sandbox pre-checks agree with the kernel on letter case; the navigator closes its overlay when another extension replaces the editor and hands typing back when one wraps it; failure-observation fixes.

## [pi-better-sandbox@0.7.1] - 2026-09-28

### Fixed

- Sandbox (Linux, Outside project = Write): a protected dotfile that dangles into a missing directory (for example `~/.zshrc -> ~/.cache/zsh/zshrc`) no longer locks all of `~/.cache` or `~/.config` against new entries. Only the missing directory is guarded, with an empty read-only placeholder directory. A dangling link into the workspace gets a placeholder of the right kind: a directory for a directory-type entry such as `~/.ssh` or for a missing directory on the way, a file otherwise, instead of always a file. Each placeholder stays on disk, and the launch that creates one says so in one line: the bash tool's output, the foreground shell's stderr, or the background task's log. A dangling link to a missing file directly inside a dot directory still locks that directory for new top-level entries (see ADR 0008). The subagents and background-tasks copies of the sandbox core carry the same fix. (#350)
- Sandbox (macOS): the policy pre-checks for write, remove and `apply_patch` validation now agree with the kernel on case-insensitive APFS. `~/.SSH/id_ed25519` or a new `~/.ZSHRC` is refused up front, as Seatbelt refuses it, instead of passing validation and failing with EPERM in the write phase. Paths are canonicalized with the OS `realpath`, which returns the on-disk case, and a missing tail is matched to protected entries without regard to case. (#354)

## [pi-better-subagents@0.7.1] - 2026-09-28

### Fixed

- An empty `attemptId` (`""` or `null`) names no attempt. The parent no longer predicts an "already used" refusal for a second call with `attemptId: ""`, which it then filed under the exact command instead of the declared `operationId`, so a later `operationId` retry could not recover it. The child reads earlier attempt ids through the same normalization, so `attemptId: 7` and `"7"` are one id on both sides. (#332)
- After a parent restart, `/reload` or scan-cache eviction, the "run metadata could not be read" gap is held only by incidents the exact-rule scan left unresolved. A failure with declared intent from the trusted period no longer keeps it open, and a failure from a later exact-rule period (the metadata became unreadable again) still does. Each switch between exact-rule and trusted scans is marked in the failure journal. (#332)
- When another extension replaces the editor (`setEditorComponent(undefined)` or its own factory), the detail overlay closes instead of covering the new editor, where Esc could not close it and typed text did not show. Closing the overlay never hands focus to our unmounted editor. An extension that wraps our editor inside its own keeps the overlay open, and Esc from it still returns the keyboard to the editor. A Pi dialog that briefly takes the editor's place also closes the overlay. (#332)
- The journal's 400-character cut no longer leaves half of a surrogate pair, which full rows showed as `�`. (#332)
- Sandbox (Linux, Outside project = Write): a protected dotfile that dangles into a missing directory (for example `~/.zshrc -> ~/.cache/zsh/zshrc`) no longer locks all of `~/.cache` or `~/.config` against new entries. Only the missing directory is guarded, with an empty read-only placeholder directory. A dangling link into the workspace gets a placeholder of the right kind: a directory for a directory-type entry such as `~/.ssh` or for a missing directory on the way, a file otherwise, instead of always a file. Each placeholder stays on disk, and the launch that creates one says so in one line: the bash tool's output, the foreground shell's stderr, or the background task's log. A dangling link to a missing file directly inside a dot directory still locks that directory for new top-level entries (see ADR 0008). The subagents and background-tasks copies of the sandbox core carry the same fix. (#350)
- Sandbox (macOS): the policy pre-checks for write, remove and `apply_patch` validation now agree with the kernel on case-insensitive APFS. `~/.SSH/id_ed25519` or a new `~/.ZSHRC` is refused up front, as Seatbelt refuses it, instead of passing validation and failing with EPERM in the write phase. Paths are canonicalized with the OS `realpath`, which returns the on-disk case, and a missing tail is matched to protected entries without regard to case. (#354)

### Changed

- Documented that an incident page smaller than the next code point returns no text and a retry cursor, the same contract as `pageVerbatimText`. The subagents doc explains what a corrupt `meta.json` does to a running trusted run. (#332)
- Internal: one file change-identity helper for the list incident cache and the journal fingerprint; `TaskIntentParams` shared by spawn and watch parameters; subagents import the intent validator from the failure-observations module directly; the terminal summary's budget ladder finds the unclassified note by value, not by a regex on its text; the metadata-gap recovery id uses `failureIdentity`. (#332)

## [pi-better-background-tasks@0.6.0] - 2026-09-28

### Added

- `bg_task_watch` and the `bg_task` watch action wait up to 15 seconds for the first check and include its exit code and the newest stderr and stdout lines in the tool result; stdout is cut first, and the log path is shown whole or not at all. If the check is still running when the wait ends, Esc is pressed, or the session shuts down, the result says so at once and the watch continues. Local and SSH watches alike. (#359)
- A watch whose checks exit 0, write stderr, and match neither `success_when` nor `failure_when` 3 times in a row records one incident that needs action, with the latest stderr line and how to silence expected stderr (`2>/dev/null` or `blind_checks:0`), and wakes the parent once. The watch keeps running. A check with empty stderr recovers it whatever its exit code, as does a matched condition; a non-zero check that writes stderr leaves it open. Clean pending checks never count. `blind_checks` sets the count (`0` turns it off). Before, a check broken this way (an invalid gcloud `--format` followed by `exit 0`) ran blind for 47 checks without anything recorded. (#359)

### Changed

- The watch tool descriptions and README say not to end a check with `exit 0` or `|| true`, to map an unknown state to failure, and show a JSON plus `jq -e` check. (#359)
- Documented that an incident page smaller than the next code point returns no text and a retry cursor, the same contract as `pageVerbatimText`. The subagents doc explains what a corrupt `meta.json` does to a running trusted run. (#332)
- Internal: one file change-identity helper for the list incident cache and the journal fingerprint; `TaskIntentParams` shared by spawn and watch parameters; subagents import the intent validator from the failure-observations module directly; the terminal summary's budget ladder finds the unclassified note by value, not by a regex on its text; the metadata-gap recovery id uses `failureIdentity`. (#332)

### Fixed

- When another extension replaces the editor (`setEditorComponent(undefined)` or its own factory), the detail overlay closes instead of covering the new editor, where Esc could not close it and typed text did not show. Closing the overlay never hands focus to our unmounted editor. An extension that wraps our editor inside its own keeps the overlay open, and Esc from it still returns the keyboard to the editor. A Pi dialog that briefly takes the editor's place also closes the overlay. (#332)
- A remote tmux session whose creation finishes after the task stopped is killed by the launch that created it. Before, a stop from the instance that `/reload` loaded, or a timeout before the session started, left the session running on the remote host. (#332)
- The completion callback's history line (for example `No failures need action · 1 expected (history)`) now leads the decision, so a tight callback budget no longer clips it first. A declared expected exit is no longer read as a plain failure. (#332)
- The journal's 400-character cut no longer leaves half of a surrogate pair, which full rows showed as `�`. (#332)
- Sandbox (Linux, Outside project = Write): a protected dotfile that dangles into a missing directory (for example `~/.zshrc -> ~/.cache/zsh/zshrc`) no longer locks all of `~/.cache` or `~/.config` against new entries. Only the missing directory is guarded, with an empty read-only placeholder directory. A dangling link into the workspace gets a placeholder of the right kind: a directory for a directory-type entry such as `~/.ssh` or for a missing directory on the way, a file otherwise, instead of always a file. Each placeholder stays on disk, and the launch that creates one says so in one line: the bash tool's output, the foreground shell's stderr, or the background task's log. A dangling link to a missing file directly inside a dot directory still locks that directory for new top-level entries (see ADR 0008). The subagents and background-tasks copies of the sandbox core carry the same fix. (#350)

## [pi-better-harness@0.8.0] - 2026-09-28

### Changed

- Bundle subagents 0.7.0, background-tasks 0.5.0 and sandbox 0.7.0: sandboxed subagents get a guarded `apply_patch` and the trusted tools ticked in `/sandbox` → Subagents · Tools (`web_fetch` and `web_search` by default); the Linux sandbox no longer locks a whole directory for a dotfile symlink and protects dangling symlink targets; the navigator no longer freezes the keyboard after closing a row or stacks overlays; history-only rows show their normal columns again.

### Fixed

- The publish workflow waits up to 10 minutes (backing off 5 s to 60 s) for the new version and checks the registry's version document, not only `npm view`, so a slow but successful publish still gets its tag and GitHub release. A rerun skips a version that is already on npm. (#332)
- The navigator TUI e2e and the other root script suites run against a private registry, so they no longer leave `by-parent-active/<pid>/sa_navigator_e2e_*` markers or tasks in the real `$TMPDIR` registries. The background-tasks suite no longer leaks an empty temp directory for each fully skipped test file, and its macOS process-tree stop test counts zombies and a vanished process group as stopped. (#332)

## [pi-better-sandbox@0.7.0] - 2026-09-28

### Added

- `/sandbox` gains a Subagents · Tools section. Guarded tools follow the file rules; trusted tools (the other tools your Pi has loaded, by package) run outside them and need a second Space to tick. Defaults: `apply_patch`, `web_fetch` and `web_search` on. A ticked trusted tool's package loads into the child (a single extension file with no manifest loads by itself, never its directory), which admits the tool only when its name and package both match. Known network tool names (`web_fetch`, `web_search`, `firecrawl_scrape`, `firecrawl_extract`, `mcp`, `mcpScript`, `remote_bash`, and any `mcp__*` name) are refused while Network is Off; a ticked tool whose package can't be found is refused at launch. Settings persist in the permissions file. See ADR 0009. (#351)
- Upgrading: existing sandbox permission files have no Tools settings, so they pick up the defaults, and `apply_patch`, `web_fetch` and `web_search` become available to sandboxed subagents. Untick them in `/sandbox` → Subagents · Tools to opt out. (#351)

### Fixed

- On Linux, a protected symlink inside a writable dot directory (a stow link such as `~/.config/git -> ../dotfiles/.config/git`, or mise's `~/.local/bin -> ~/.local/share/mise/shims`) no longer makes that whole directory read-only. The directory stays read-only so the link can't be replaced, but every existing entry in it is bound writable again; only creating new top-level entries there is refused. Symlink entries and protected entries are never re-bound. A symlink loop among those links no longer fails every launch with "Cannot protect denied path": the looping links are protected and the loop is left unresolvable. A dangling link inside a writable directory no longer fails the launch either. (#345)
- A protected entry that is a dangling symlink (for example `~/.zshrc -> ~/.dotfiles/zshrc` with the target missing) now protects the path it would resolve to, on macOS and Linux: the task can't create the target or any missing directory on the way to it, and existing ancestors can't be renamed. On Linux the target's nearest existing directory is locked the same way as above rather than getting a placeholder file. The subagents and background-tasks copies of the sandbox core carry the same fixes. (#345)

## [pi-better-subagents@0.7.0] - 2026-09-28

### Added

- Confined subagents get a guarded `apply_patch`: the Codex tool's name, schema and patch format (`*** Begin Patch`, Add/Update/Delete File, `*** Move to`, `@@` hunks), applied only through the task's guarded file operations and a new guarded remove, which judges both the resolved target and the entry itself without following it, so a link planted in `~/.ssh`, `~/.pi` or a sibling repository can't be removed. The Project files / Outside project levels govern it exactly as they govern write, edit and bash. The whole patch is checked before anything is written, no file is left half-patched, and a failure part-way reports what was and wasn't applied. (#351)
- Trusted tools ticked in `/sandbox` → Subagents · Tools load into sandboxed children and are admitted only from their own package (or, for a single extension file, that file); known network tools are refused while Network is Off. (#351)

### Changed

- `expectedExitCodes` (subagent bash) and `expected_exit_codes` (background tasks) accept `0` and drop it, since exit 0 is already success; a list of only zeros declares nothing. Before, a call that listed `0` was refused and wasted a turn. The schema descriptions say so. (#332)

### Fixed

- Pressing `x` twice in the navigator detail view no longer leaves a hidden list overlay that swallows every key. The view moves to the next row's detail (or the previous one); when nothing is left, it closes and typing reaches the editor again. (#332)
- If the navigator detail view loses focus while it is open (for example, another extension re-installs the editor), moving through the work list reuses it instead of stacking a second overlay. Esc closes the navigator rather than revealing an older one underneath, and hands focus to the editor Pi has mounted now, not the one that was mounted when the view opened. Esc also closes such a view when no work is left in the list. (#332)
- An expanded output section in the navigator detail view fits the terminal, and its `showing N/M rows` count matches what is on screen. A terminal shorter than the work list plus the editor no longer gets more lines than it has rows; the input frame stays at the bottom. (#332)
- Navigator rows for subagents and background tasks show their normal columns (model, effort, tool, tokens, or the command) again when a run only has failure history. Failure text leads a row only when something needs action; the "No failures need action · … (history)" line stays in the detail view. (#332)
- After an exact-rule scan (run metadata unreadable), a later trusted rescan no longer closes the "run metadata could not be read" gap while a leftover it cannot re-key (a failure whose call declared intent) is unresolved. The gap is re-checked on every scan and closes once those leftovers are resolved; a plain failure never holds it. (#332)
- The provenance sweep deletes a run's trust record only when the run directory is definitely gone (ENOENT), not on any stat error. (#332)
- A sandboxed subagent that fails to spawn no longer leaves its `sessions/<id>` directory or its `git_clone_workspace` clone behind. (#332)
- Only Pi's exact schema-refusal format (`Validation failed for tool "bash":`, `  - path: message` lines, `Received arguments:`) files a bash call as a rejected intent; a command that ran and printed that prefix is an ordinary failure. (#332)
- The parent reads intent the way Pi coerced it before execute, so `expectedExitCodes: ["1"]` with a declared exit 1 records an expected failure instead of nothing, and a scalar `0`, `""`, or `false` exit-code value or an empty id counts as undeclared. Exact operation identity uses the same normalized intent, so a `[0]` declaration and its plain retry are one operation. (#332)
- Unconfined runs treat an explicit-null intent field like an absent one, so `{command, expectedExitCodes: null}` and `{command}` are the same operation. (#332)
- A `null` canonical output control no longer hides its deprecated alias (`{max_bytes: null, maxBytes: 300}` uses 300); `include: 42` gets an unknown-value note; a `bg_task_list` page cursor passed to `bg_task_status` gets a clear note instead of a stale-cursor reset. (#332)
- Docs: the subagent run-timing notes now cover three limits of the deadline hold: `max_minutes: 0` means a steer stuck behind a hung tool call is never stopped, `/reload` on a child log over 32 MiB can lose the hold, and the steer receipt matches the steer by exact text. (#332)

## [pi-better-background-tasks@0.5.0] - 2026-09-28

### Changed

- `expectedExitCodes` (subagent bash) and `expected_exit_codes` (background tasks) accept `0` and drop it, since exit 0 is already success; a list of only zeros declares nothing. Before, a call that listed `0` was refused and wasted a turn. The schema descriptions say so. (#332)

### Fixed

- Pressing `x` twice in the navigator detail view no longer leaves a hidden list overlay that swallows every key. The view moves to the next row's detail (or the previous one); when nothing is left, it closes and typing reaches the editor again. (#332)
- If the navigator detail view loses focus while it is open (for example, another extension re-installs the editor), moving through the work list reuses it instead of stacking a second overlay. Esc closes the navigator rather than revealing an older one underneath, and hands focus to the editor Pi has mounted now, not the one that was mounted when the view opened. Esc also closes such a view when no work is left in the list. (#332)
- An expanded output section in the navigator detail view fits the terminal, and its `showing N/M rows` count matches what is on screen. A terminal shorter than the work list plus the editor no longer gets more lines than it has rows; the input frame stays at the bottom. (#332)
- After `/reload`, the check on a task still run by the earlier instance backs off from 250 ms to 4 s instead of reading the task's metadata four times a second for as long as it runs. (#332)
- The README's "Reloads and session switches" now says an exit during a session switch is recorded only while the same Pi process stays open; after Pi quits, a resumed task whose process is gone is marked lost. (#332)
- Navigator rows for subagents and background tasks show their normal columns (model, effort, tool, tokens, or the command) again when a run only has failure history. Failure text leads a row only when something needs action; the "No failures need action · … (history)" line stays in the detail view. (#332)
- A `null` canonical output control no longer hides its deprecated alias (`{max_bytes: null, maxBytes: 300}` uses 300); `include: 42` gets an unknown-value note; a `bg_task_list` page cursor passed to `bg_task_status` gets a clear note instead of a stale-cursor reset. (#332)

## [pi-better-harness@0.7.0] - 2026-09-27

### Changed

- Bundle subagents 0.6.0, background-tasks 0.4.0, sandbox 0.6.0, and plan 0.5.0: a new sandbox Write level (write broadly, delete only where disposable) that is the subagent default outside the project; harness-owned subagent run timing (soft deadline, ceiling, stuck wake); delegation modes; `update_plan` writes the bound Rush workflow plan; failure output lists only what needs action and keeps history on request; aligned output parameters; mutation ownership; completions survive `/reload`; null intent fields no longer hide real failures; navigator detail views show 25 rows.

## [pi-better-sandbox@0.6.0] - 2026-09-27

### Added

- Project files and Outside project gain a **Write** level: read, create, and overwrite in place, but nothing removed or renamed away. The former Read / write is now labelled **Write & delete**, and saved `read-write` values keep that meaning. Removal is always allowed in temp, hidden home entries, and git worktree folders (`.worktrees/`, `*-worktrees/`).
  - Outside project = Write writes across home and temp behind one fixed deny list. Credential files, plus `~/Library/Keychains`, Claude and Codex auth, `~/.gnupg`, cargo credentials, `~/.pgpass` and rclone, are unreadable and unwritable.
  - Code that runs later can't be written, removed, or renamed: shell startup files, `~/.pi`, `~/.claude`, `~/.agents`, `~/Library/LaunchAgents`, git config and templates, `~/.local/bin`, `~/bin`, oh-my-zsh custom, gradle init scripts, and cargo config. Harness state stays protected. Git config and hooks inside repositories are deliberately not protected, so `git init`, `git clone`, and `git worktree add` work.
  - Entries are guarded under their literal path, every symlink hop, and their target, so symlinked dotfiles (including chains of links) can't be swapped out or retargeted.
  - macOS enforces this with Seatbelt `file-write-unlink`. Linux uses a Bubblewrap fallback that keeps ordinary top-level home folders read-only, and refuses Project files = Write.
  - In `/sandbox`, a looser value applies only on a second Space, and saving looser defaults needs a second Enter. See ADR 0008. (#341)
- On macOS, a confined subagent or background task launched with Outside project = Write or Write & delete starts an APFS local snapshot (`tmutil localsnapshot`) in the background, at most one per 15 minutes. A failure is reported and never blocks the run. `PI_SANDBOX_RECOVERY_SNAPSHOT=off` disables it. (#341)


## [pi-better-subagents@0.6.0] - 2026-09-27

### Added

- The harness now times every run. A soft deadline (default 30 min) steers the child to stop starting new work, commit what is done, and report, and wakes the parent once; grace (default 5 min) starts when that message reaches the child, after its current tool call, so a test run started just before the deadline is not killed mid-run; an unfinished run is then stopped and its completion reports `stopped: deadline`. A hard ceiling (default 90 min) stops without grace (`stopped: ceiling`), also for orphaned runs. No progress for 10 min (progress = any successful tool call that is not an exact repeat of an earlier one, by tool name and normalized arguments; edits, writes, commits, and a success after a failure always count; time inside a running tool call does not count) wakes the parent once (`stuck`) without stopping the run. `subagent_spawn` and `subagent_spawn_batch` accept `deadline_minutes`, `grace_minutes`, `max_minutes`, and `stuck_minutes` (0 = off; null = inherit: shared in a batch, then the default); global defaults come from `PI_SUBAGENT_*_MINUTES` or `config.json`. The policy lives in run metadata, so `/reload` keeps it. The reason shows on list, output, result, and completion callbacks.
- Add adjustable `manual`, `adaptive`, and `coordinator` delegation modes, session-persisted `/subagents mode ...` overrides, role-first coordinator guidance, and explicit ownership boundaries for bundled roles. Generic plans now follow the active delegation mode. (#334)
- `subagent_result` accepts `lines`, an optional per-page line cap for the answer; `nextCursor` continues after the last line shown. (#321)
- `subagent_output` and `subagent_result` accept `include: ["cost", "tools"]` to add one token/cost spend line and one tool-call count line (with the distinct tool names). Ordinary payloads still omit both. (#321)
- `subagent_result`, `subagent_output`, `bg_task_status`, and the `bg_task`/`bg_status` `action:status` wrappers accept `history: true`, which returns an incident page listing failure history (unclassified tool errors, expected failures, recovered and superseded incidents) as well as what needs action. The page's `nextCursor` stays in the history view.

### Changed

- The default Subagents profile is Outside project = Write, so tool caches such as `~/.gradle` work with no per-tool configuration while sibling repositories cannot be removed or moved. Set Outside project to Read (strict) or Write & delete in `/sandbox` to opt out. (#341)
- The navigator detail view opens showing up to the latest 25 transcript rows (was 10); `l` switches between 25 and 10. The metadata lines always stay visible, and on a short terminal the transcript shows as many newest rows as fit below them (previously metadata gave way to the transcript). `subagent_result` and `subagent_output` defaults are unchanged. (#340)
- Only failures that need action are "active": `Action required` incidents (non-tool failures, a tool operation failing three times, incidents disposed `open`) and observation gaps. Unclassified tool errors and expected failures are history: counted, never listed or paged by default. When nothing needs action, result, output, and status say so in one line (`No failures need action · 8 unclassified tool errors · 2 expected (history)`) with no `incidentCursor`; the active count, `shown`/`omitted`, and the incident cursor cover actionable incidents only. List rows and list lead-ins count only what needs action. Completion callbacks keep their once-only counts.
- Incident rows are compact on every surface (result, output, list, callbacks, status, log). A tool error stored as its result JSON (`{"content":[{"type":"text","text":…`) is shown as its text, the excerpt is capped at 120 UTF-8 bytes on a code-point boundary, and evidence is shortened to the log name and offset (`output.log#byte=N`). `mode: "raw"` (`subagent_output`/`subagent_result`) and raw background logs show the journal summary verbatim with the full evidence path; the failure journal is unchanged. Incident cursors issued before this change reset once with `reset=stale-cursor`. Background-task completion callbacks carry the same history count line.
- New child tool errors are recorded with the tool's text instead of its JSON result wrapper.
- Output-control parameters use one spelling across both tool families: `max_bytes` and `lines`. Byte budgets, hard caps, and defaults are unchanged. (#321)
- Completion callback rows no longer clip the `status` field to 80 bytes with an ellipsis. Background-task rows carry the lifecycle status plus an attention count (`failed; 2 incidents need attention`); the incident text stays on its own rows with exact counts. Any status longer than 160 bytes keeps whole `; `-separated notes and says how many it left out. (#323)
- `subagent_list` caches each run's incident counts and recomputes only runs whose child log or failure journal changed, so a list call no longer rescans every matching run. (#323)
- Structured intent and `failure_disposition` are honoured only when a parent-authored provenance record exists alongside `meta.taskRuntime`. The record is written before the child starts, outside every run directory, under the registry root the task runtime denies to the child, so a child that could rewrite its own metadata cannot claim the trusted runtime. Unconfined children keep the exact-retry rule by design: the parent cannot trust anything an unconfined child can rewrite (#325)
- The confined child checks `attemptId` reuse and validates dispositions against its whole session record (every branch), matching the parent's whole-log scan. After a branch switch or compaction a reuse the parent sees is always one the child refused, so a command that really ran and failed is never filed as a non-escalating `rejected-intent` (#325)
- After an orphaned or lost run's health callback, observation gaps are delivered promptly (once) instead of waiting for a callback that may never come (#325)
- The provenance record is removed on every run-removal path (age and size sweeps, including runs with unreadable metadata) and records whose run is gone are swept. A launch whose spawn fails removes its run directory, provenance, and task scratch (#325)

### Deprecated

- `maxBytes` is deprecated in favor of `max_bytes` on `subagent_list`, `subagent_output`, and `subagent_result`; it still works, and `max_bytes` wins when both are given. (#321)
- `tail_lines` is deprecated in favor of `lines` on `bg_task_log`, `bg_task`, `bg_status`, `subagent_output`, and `subagent_result`; `maxBytes` is likewise accepted on the background tools as an alias of `max_bytes`. Both still work, and the canonical name wins when both are given. (#321)

### Fixed

- A transient failure reading a run's metadata no longer pins its failure scan to the exact-retry rule. The scan waits for trust to be readable, for at most 30 seconds or until the run ends; after that the log is scanned under the exact-retry rule so real failures stay visible, with an `Observation incomplete` note that the metadata could not be read (#325)
- The terminal failure summary never exceeds its byte budget and is made of whole lines. Under a tight budget incident rows are dropped first, then lower-priority notes and the count line; the "Work correctness was not inferred from lifecycle alone." note is kept whenever it fits and never cut mid-sentence (#325)
- A confined child's `bash` call that sent optional intent fields as explicit `null` (for example `"expectedExitCodes": null`, as openai/gpt-5.6-sol does on nearly every call) ran, but the parent's replay filed its real failure as `rejected-intent` ("bash not run: invalid command intent"), which never escalates, so repeated real failures were hidden. `null` now means "not declared" in the shared intent validator and in the `bash` intent schema, so Pi hands `execute` the same raw arguments the log records. The parent files `rejected-intent` only when the child's tool result is its own pre-run refusal (or Pi's schema refusal of intent fields), never by re-validating the logged arguments; a command that ran and failed is always an ordinary failure under the escalation rules. Journals written by harness 0.6.x may still show real failures as "not run: invalid command intent"; those records are not rewritten (no migration: read them as possibly-real failures and check the run log at the cited byte offset)

## [pi-better-background-tasks@0.4.0] - 2026-09-27

### Added

- Confined local tasks accept the Write levels from Main's profile and take the macOS recovery snapshot for Outside project = Write or Write & delete. (#341)
- `bg_task`/`bg_status` `action:clear` with `id` dismisses that one terminal task. (#322)
- `bg_task_spawn`, `bg_task_watch`, and the `bg_task` wrapper accept `operation_id` and `expected_exit_codes`, validated before launch by the same validator as the subagent task runtime's `bash` (a malformed declaration starts nothing). A declared exit code is recorded as an `Expected failure`, not an incident needing action; signals and timeouts never are. A later task with the same `operation_id` (same kind, cwd, SSH target, and owner: the same session id, or for sessionless tasks the same Pi process) that succeeds recovers the earlier task's unresolved failures, so a retry with a changed command or timeout closes the original incident (#325)
- `subagent_result`, `subagent_output`, `bg_task_status`, and the `bg_task`/`bg_status` `action:status` wrappers accept `history: true`, which returns an incident page listing failure history (unclassified tool errors, expected failures, recovered and superseded incidents) as well as what needs action. The page's `nextCursor` stays in the history view.

### Changed

- The navigator detail view opens showing up to the latest 25 log rows (was 10); `l` switches between 25 and 10. The metadata lines always stay visible, and on a short terminal the log shows as many newest rows as fit below them. `bg_task_log` and `bg_task_status` defaults are unchanged. (#340)
- Only failures that need action are "active": `Action required` incidents (non-tool failures, a tool operation failing three times, incidents disposed `open`) and observation gaps. Unclassified tool errors and expected failures are history: counted, never listed or paged by default. When nothing needs action, result, output, and status say so in one line (`No failures need action · 8 unclassified tool errors · 2 expected (history)`) with no `incidentCursor`; the active count, `shown`/`omitted`, and the incident cursor cover actionable incidents only. List rows and list lead-ins count only what needs action. Completion callbacks keep their once-only counts.
- Incident rows are compact on every surface (result, output, list, callbacks, status, log). A tool error stored as its result JSON (`{"content":[{"type":"text","text":…`) is shown as its text, the excerpt is capped at 120 UTF-8 bytes on a code-point boundary, and evidence is shortened to the log name and offset (`output.log#byte=N`). `mode: "raw"` (`subagent_output`/`subagent_result`) and raw background logs show the journal summary verbatim with the full evidence path; the failure journal is unchanged. Incident cursors issued before this change reset once with `reset=stale-cursor`. Background-task completion callbacks carry the same history count line.
- Output-control parameters use one spelling across both tool families: `max_bytes` and `lines`. Byte budgets, hard caps, and defaults are unchanged. (#321)
- Stop and clear use the same session ownership rule as reads. `bg_task_stop` and `action:stop` refuse a task owned by another session or whose ownership cannot be verified unless `all:true` is passed; clearing by id works the same way. Bulk `action:clear` dismisses only tasks the current session owns and never crosses sessions (even with `all:true`); a sessionless caller is told how many same-cwd terminal tasks it skipped because their ownership could not be verified. (#322)
- A raw log `nextCursor` passed to `bg_task_status` continues the raw log page, and a verbose-metadata cursor continues verbose pages, instead of resetting as a stale status cursor. (#323)
- Completion callback rows no longer clip the `status` field to 80 bytes with an ellipsis. Background-task rows carry the lifecycle status plus an attention count (`failed; 2 incidents need attention`); the incident text stays on its own rows with exact counts. Any status longer than 160 bytes keeps whole `; `-separated notes and says how many it left out. (#323)
- Page and status cursors issued by 0.3.x (bundled in harness 0.6.x) reset once after upgrading, with a clean `reset=stale-cursor`, because the cursor scope key is now the shared `session:<hex24>` form. Request the page again without the cursor. (#323)
- The `env` and `ssh.options` parameters of `bg_task_spawn`, `bg_task_watch`, and `bg_task` are declared as plain string maps (`additionalProperties`) instead of `Type.Record`; accepted values are unchanged. A test runs the provider-schema check over every background-task tool schema and the subagent list/output/result/stop schemas.
- Resume is per session. After `/new`, `/resume`, fork, or a session switch, the previous session's tasks keep running, but their watches, remote output collection, and `timeout_seconds` deadlines pause until that session is active again; an overdue deadline is enforced on resume. (#324)

### Deprecated

- `tail_lines` is deprecated in favor of `lines` on `bg_task_log`, `bg_task`, `bg_status`, `subagent_output`, and `subagent_result`; `maxBytes` is likewise accepted on the background tools as an alias of `max_bytes`. Both still work, and the canonical name wins when both are given. (#321)

### Fixed

- A navigator log tail taller than the terminal now drops its oldest rows instead of cutting off the newest ones. (#340)
- The terminal failure summary never exceeds its byte budget and is made of whole lines. Under a tight budget incident rows are dropped first, then lower-priority notes and the count line; the "Work correctness was not inferred from lifecycle alone." note is kept whenever it fits and never cut mid-sentence (#325)
- Completion callbacks are no longer lost across `/reload`. Before, the unloaded extension instance kept running watch and poll timers and child exit handlers with no active session; when a task finished there, its callback was durably suppressed as "active session identity is unavailable". Session shutdown now stops that instance's timers and it never notifies; work already in flight (a child exit, a remote tmux start, a timeout kill) only records its result, and the resuming instance delivers the callback once. A same-process task whose exit nobody records is marked lost after a 5 s grace period instead of immediately. (#324)
- `bg_task_spawn`, `bg_task_watch`, and `bg_task` accept `operation_id: null` and `expected_exit_codes: null` as "not declared" and launch the task normally, instead of refusing it as a malformed intent (or, on Pi 0.82, failing schema validation)

## [pi-better-plan@0.5.0] - 2026-09-27

### Changed

- Generic plan guidance follows the active subagents delegation mode (`manual`, `adaptive`, or `coordinator`): manual never authorizes proactive delegation, adaptive favors substantial independent work, and coordinator delegates role-owned milestones after `agents_catalog` discovery. (#334)

## [pi-better-plan@0.4.0] - 2026-09-27

### Added

- While `rush-issues` owns the plan and a run is bound with `sync_workflow_plan`, `update_plan` accepts a `workflow` transition instead of `plan`. It sets fields on units, components, fleet stages, and run-level fields by id, can add new unit and component rows for a mid-run scope change, can append a `decisions` entry, and saves them as one revision: the task plan is replaced atomically with `planRevision + 1` and a new `updatedAt`, and one profiling event with the same revision is appended to the run's existing log (`profiling/run.jsonl` or `profiling.jsonl`). Unknown or duplicate ids, unknown or cyclic dependencies, invalid worker slots, off-contract status/stage values (fleet `n/a` is saved as `not-applicable`), and a stale expected `revision` are refused without writing. If a crash leaves the profiling log one revision ahead of the plan, the next event says so with `logAheadRevision`. The generic checklist is unchanged when no workflow owns the plan.

## [pi-better-harness@0.6.1] - 2026-09-27

### Fixed

- Bundle subagents 0.5.1, which fixes OpenAI-backed confined subagents failing on their first request.

## [pi-better-subagents@0.5.1] - 2026-09-27

### Fixed

- Confined children's `bash` schema no longer uses `uniqueItems` on `expectedExitCodes`. OpenAI rejects that keyword (`400 invalid_function_parameters`), so every OpenAI-backed confined subagent failed on its first request in 0.5.0. Distinct codes are still enforced when the intent is validated, and a test now checks every child-facing tool schema for provider-rejected keywords (#327).

## [pi-better-harness@0.6.0] - 2026-09-27

### Changed

- Bundle subagents 0.5.0, background-tasks 0.3.0, goal 0.4.1, and sandbox 0.5.3: bounded, paged tool output scoped to the current session (#312); failure incidents separated from history, with child tool errors no longer waking the parent (#315); goals resuming after an interrupt and alias-started workflows binding their coordinator (#317, #318).

## [pi-better-subagents@0.5.0] - 2026-09-27

### Added

- Append-only incident dispositions (`recovered`, `superseded`, `expected`, `open`) that name incidents, a reason, and evidence, and fail closed on unknown, already-disposed, or evidence-free requests. (#315)
- Sandboxed children's `bash` accepts `operationId`, `attemptId`, and `expectedExitCodes`, validated before the command runs, and children get a `failure_disposition` tool. The parent re-validates each disposition from the child's log before journaling it. (#315)

### Changed

- Model-facing tool output is bounded by UTF-8 byte budgets that cover the whole response: status, log excerpts, and lists 1 KiB (10 rows/lines); subagent answer pages and callback batches 2 KiB; explicit raw evidence pages 16 KiB. Callers can ask for larger pages up to hard caps (status 2 KiB, log/list 4 KiB, answer/callback 8 KiB, raw 64 KiB) with `maxBytes` (subagents) or `max_bytes` (background tasks). (#312)
- Long answers, logs, lists, incidents, and verbose metadata are paged instead of truncated. Responses carry `nextCursor` to continue, `statusCursor` for a small "no new evidence" reply until something changes (failure-only changes are reported), and `incidentCursor` for omitted failure incidents; pass any of them back as `cursor`. Raw pages end with an append-ready cursor. New parameters: `cursor` and `maxBytes` on `subagent_list`/`subagent_output`/`subagent_result`, `lines` on `subagent_output`, `mode: "raw"` on `subagent_output`/`subagent_result`; `cursor`, `max_bytes`, `all`, `raw` on the background list/status/log tools and wrappers. (#312)
- List, status, output, result, and log default to the current session. Pass `all:true` to read another session's runs or tasks. When ownership cannot be verified (session identity unreadable, or a legacy record without an origin) the response is an ownership gap, never evidence and never "not found". (#312)
- Ordinary results, lists, and callbacks no longer include ordered tool-name histories or default token/cost lines. `subagent_list` defaults to 10 rows (was 20); `bg_task_log` defaults to a 10-row tail (was 5) and `tail_lines: 0` now pages raw bytes instead of returning up to 512 KiB. (#312)
- A live child's individual tool errors no longer wake the parent. Running attention is limited to non-tool failures, an operation that failed three times with no recovery, and incidents the child marks `open`, each delivered once; observation gaps ride the completion or health callback. Unresolved incidents are reported once in the completion callback, with unclassified tool failures as a count and lifecycle stated separately. (#315)
- Failure notifications render only their pending incidents; earlier deliveries are counted, not repeated. (#315)
- Shared failure observations use distinct labels: `Action required`, `Unclassified failure observation`, `Expected failure`, and `Observation incomplete`. Recovered and superseded incidents stay in history and leave active summaries. (#315)

### Fixed

- Missing or corrupt metadata, missing logs, capture overflow, and log retention are reported as explicit gaps instead of empty or healthy results; final answers keep their whitespace; completion and urgent callbacks count exactly which failure incidents they show. (#312)

## [pi-better-background-tasks@0.3.0] - 2026-09-27

### Added

- Append-only incident dispositions (`recovered`, `superseded`, `expected`, `open`) that name incidents, a reason, and evidence, and fail closed on unknown, already-disposed, or evidence-free requests. (#315)

### Changed

- Model-facing tool output is bounded by UTF-8 byte budgets that cover the whole response: status, log excerpts, and lists 1 KiB (10 rows/lines); subagent answer pages and callback batches 2 KiB; explicit raw evidence pages 16 KiB. Callers can ask for larger pages up to hard caps (status 2 KiB, log/list 4 KiB, answer/callback 8 KiB, raw 64 KiB) with `maxBytes` (subagents) or `max_bytes` (background tasks). (#312)
- Long answers, logs, lists, incidents, and verbose metadata are paged instead of truncated. Responses carry `nextCursor` to continue, `statusCursor` for a small "no new evidence" reply until something changes (failure-only changes are reported), and `incidentCursor` for omitted failure incidents; pass any of them back as `cursor`. Raw pages end with an append-ready cursor. New parameters: `cursor` and `maxBytes` on `subagent_list`/`subagent_output`/`subagent_result`, `lines` on `subagent_output`, `mode: "raw"` on `subagent_output`/`subagent_result`; `cursor`, `max_bytes`, `all`, `raw` on the background list/status/log tools and wrappers. (#312)
- List, status, output, result, and log default to the current session. Pass `all:true` to read another session's runs or tasks. When ownership cannot be verified (session identity unreadable, or a legacy record without an origin) the response is an ownership gap, never evidence and never "not found". (#312)
- Ordinary results, lists, and callbacks no longer include ordered tool-name histories or default token/cost lines. `subagent_list` defaults to 10 rows (was 20); `bg_task_log` defaults to a 10-row tail (was 5) and `tail_lines: 0` now pages raw bytes instead of returning up to 512 KiB. (#312)
- Failure notifications render only their pending incidents; earlier deliveries are counted, not repeated. (#315)
- Shared failure observations use distinct labels: `Action required`, `Unclassified failure observation`, `Expected failure`, and `Observation incomplete`. Recovered and superseded incidents stay in history and leave active summaries. (#315)

### Fixed

- Missing or corrupt metadata, missing logs, capture overflow, and log retention are reported as explicit gaps instead of empty or healthy results; final answers keep their whitespace; completion and urgent callbacks count exactly which failure incidents they show. (#312)

## [pi-better-goal@0.4.1] - 2026-09-27

### Fixed

- An `escape` interrupt no longer leaves an active goal paused indefinitely. It is now a soft pause (`pauseReason: "interrupt"`): the next conversational message reactivates the goal, and automatic continuation resumes once that exchange settles. `/goal pause` and pauses for an unavailable command or workflow stay sticky until `/goal resume`; completed and budget-limited goals are unaffected. Previously a long orchestrator run sat idle after the user interrupted to ask a question, until the skill was re-invoked.
- Background work that finishes while a blocking `ask_user_question` is pending is now steered to the agent right after the answer, instead of waiting behind the follow-up callback batch until the whole run ends. The prompt context also warns the agent, while background work runs, that a blocking question holds completions.
- A skill alias declaring `metadata.workflow-alias-of: <coordinator>` now binds its target coordinator as the workflow owner. Previously `/skill:resolve-issues` (an alias of `rush-issues`) recorded no owner, so `sync_workflow_plan` refused with "Only an active rush-issues workflow can sync its plan.".

## [pi-better-sandbox@0.5.3] - 2026-09-27

### Changed

- Synchronize the shared task-sandbox core, which adds an optional `bashDefinition` hook used by subagents for structured command intent (#315).

## [pi-better-harness@0.5.2] - 2026-09-27

### Fixed

- Bundle sandbox 0.5.2, subagents 0.4.2, and background-tasks 0.2.20 with Linux fail-closed protection for denied paths that cannot be materialized.

### Tests

- Require five real SDK compatibility golden paths on macOS and Linux, including isolated Keychain and Secret Service retrieval, with uploaded ALIVE/DEAD evidence.

## [pi-better-sandbox@0.5.2] - 2026-09-27

### Fixed

- Refuse Linux task launch when a required guard cannot be established, including denied children beneath replaceable regular files.

## [pi-better-subagents@0.4.2] - 2026-09-27

### Fixed

- Synchronize Linux fail-closed guard handling in the shared sandbox core.

## [pi-better-background-tasks@0.2.20] - 2026-09-27

### Fixed

- Synchronize Linux fail-closed guard handling for both legacy and permission-profile launches.

## [pi-better-harness@0.5.1] - 2026-09-27

### Fixed

- Bundle sandbox `0.5.1`, subagents `0.4.1`, and background-tasks `0.2.19` for restored default temporary-file and macOS Keychain compatibility.

## [pi-better-sandbox@0.5.1] - 2026-09-27

### Fixed

- Restore explicit runtime access to `/tmp`, the current user's macOS temporary directory, and its Security.framework MDS cache when Outside is Read or Read/write. Keychain-backed CLI authentication can initialize and refresh its runtime state without a global lock-file or home-directory allowance.
- Preserve credential/control denials, stricter project permissions, and runtime symlink protection under the restored temporary-directory grants.

## [pi-better-subagents@0.4.1] - 2026-09-27

### Fixed

- Apply the shared runtime compatibility policy to guarded task tools, restoring literal temporary-log writes and macOS Keychain-backed GitHub authentication.
- Reject runtime aliases under newly writable temporary paths; protect Linux project ancestors against replacement between task launches.

## [pi-better-background-tasks@0.2.19] - 2026-09-27

### Fixed

- Synchronize the shared sandbox core, including mount ordering that prevents sibling protections from being hidden by later ancestor binds.

## [pi-better-harness@0.5.0] - 2026-09-27

### Changed

- Bundle `pi-better-sandbox@0.5.0`, `pi-better-subagents@0.4.0`, and `pi-better-background-tasks@0.2.18` to separate trusted Pi startup from kernel-confined task execution.
- Enabled actor profiles now reject tool implementations without a verified execution adapter. Main remains Off by default.

## [pi-better-sandbox@0.5.0] - 2026-09-27

### Changed

- Run read/write/edit filesystem operations in fixed kernel-confined workers, preserving SDK tool behavior while closing symlink-check races.
- Verify guarded tool implementations and reject unknown extension execution under enabled profiles. Currently supported task tools are read, write, edit, and bash; SSH, MCP, background, and nested-agent tools require future adapters.
- Protect runtime configuration/code and provide private task scratch space without granting writes to the rest of the system temporary directory. Confined file operations have an explicit 8 MiB limit.

## [pi-better-subagents@0.4.0] - 2026-09-27

### Fixed

- Allow Pi settings/authentication locks, provider transport, and session persistence to run in a trusted runtime while task access to outside paths, including `~/.pi`, remains Read by default.

### Changed

- Start confined children through a mandatory guard and immutable permission snapshot. Missing backends, invalid guard initialization, inherited extension discovery, and unsupported runtimes fail closed.
- Apply Commands Off and Network Off to task operations without disabling Pi startup or its provider connection. Require Pi SDK 0.82.1 or newer.
- Load only admitted task dependencies and trusted provider dependencies. Report requested tools without adapters as unavailable, and keep task workspaces separate from protected runtime metadata.

## [pi-better-background-tasks@0.2.18] - 2026-09-27

### Fixed

- Synchronize shared Linux confinement support so protected leaves remain read-only inside explicitly writable runtime directories.

## [pi-better-harness@0.4.0] - 2026-09-27

### Changed

- Bundle `pi-better-sandbox@0.4.0`, `pi-better-subagents@0.3.0`, and `pi-better-background-tasks@0.2.17` for independent permission profiles and durable failure reporting.

## [pi-better-sandbox@0.4.0] - 2026-09-27

### Added

- Configure independent Main and Subagents permission profiles in the flat `/sandbox` table, with saved defaults and retained inactive values.
- Enforce project and outside file modes, credential-file overrides, command gates, and network restrictions on integrated execution surfaces.

## [pi-better-subagents@0.3.0] - 2026-09-27

### Added

- Snapshot human permission profiles at launch and reserve private runtime directories; reject tool opt-outs that bypass enabled profiles.
- Keep structured failure observations separate from lifecycle status and show them before stale assistant progress. Recovery requires a later matching retry.

### Fixed

- Retry notification handoffs and receipt writes without suppressing alerts on temporary read errors or repeatedly sending an already handed-off event.
- Retain pending evidence on failed writes and report missing, truncated, or corrupt observations explicitly.

## [pi-better-background-tasks@0.2.17] - 2026-09-27

### Fixed

- Reject invalid watcher JSON paths before launch; keep evaluator errors visible and withhold success while failure detection is incomplete.
- Retain structured failure observations and matching recovery across task reporting surfaces, and replay undelivered terminal callbacks on session startup.
- Retry evidence and delivery-receipt writes, defer unreadable callback state, and prevent repeated handoffs while receipt persistence is unavailable.

### Changed

- Inherit Main permissions for local launches and reject structured SSH when its client cannot apply those restrictions.

## [pi-better-plan@0.3.5] - 2026-09-25

### Fixed

- **plan**: remove the empty row between the heading or workflow metadata and the steps, preserving spacing between widgets

## [pi-better-harness@0.3.20] - 2026-09-25

### Changed

- **harness**: bundle `pi-better-plan@0.3.5` with compact heading-to-step spacing

## [pi-better-subagents@0.2.0] - 2026-09-25

### Added

- **subagents**: discover six bundled specialist roles, create named agents with live role inheritance, and inspect current model, effort, capabilities, and launchability through `/agents` and `agents_catalog`
- **subagents**: import Codex agent definitions explicitly with secret redaction, restriction checks, and replacement previews
- **subagents**: preserve coherent launch identity and configuration snapshots across concurrent writers, process crashes, and reloads

## [pi-better-background-tasks@0.2.16] - 2026-09-25

### Changed

- **background-tasks**: include the shared navigator detail-inspection helper used by agent catalog acceptance checks

## [pi-better-harness@0.3.19] - 2026-09-25

### Changed

- **harness**: bundle `pi-better-subagents@0.2.0` and `pi-better-background-tasks@0.2.16`, including the catalog's TOML runtime dependency

## [pi-better-plan@0.3.4] - 2026-09-23

### Changed

- **plan**: unify native and workflow-synced plans with a shared heading, progress summary, aligned rows, semantic status colors, and section spacing
- **plan**: show workflow revision and fleet progress as secondary metadata, preserving stage, worker, dependencies, and notes in the full view
- **plan**: use consistent selection and keyboard navigation in both full plan views

### Fixed

- **plan**: distinguish failed, skipped, and unknown workflow states from active work, and count diagnosing work as active
- **plan**: fit status labels and Unicode titles within narrow terminal widths

## [pi-better-harness@0.3.18] - 2026-09-23

### Changed

- **harness**: bundle `pi-better-plan@0.3.4` with unified native and workflow plan styling

## [pi-better-subagents@0.1.31] - 2026-09-23

### Fixed

- **subagents**: separate the passive navigator from the plan with a blank line
- **subagents**: fit CJK titles and wrap Unicode log text without losing content or exceeding terminal width

## [pi-better-background-tasks@0.2.15] - 2026-09-23

### Fixed

- **background-tasks**: separate the passive navigator from the plan with a blank line
- **background-tasks**: prevent navigator crashes for CJK titles and preserve Unicode log text when wrapping

## [pi-better-plan@0.3.3] - 2026-09-23

### Fixed

- **plan**: use consistent section spacing and themed headings for passive plans and Rush workflows

## [pi-better-harness@0.3.17] - 2026-09-23

### Changed

- **harness**: bundle `pi-better-subagents@0.1.31`, `pi-better-background-tasks@0.2.15`, and `pi-better-plan@0.3.3` with the widget spacing, heading styling, and Unicode navigator fixes

## [pi-better-plan@0.3.2] - 2026-09-23

### Fixed

- **plan**: keep the passive Rush workflow area hidden until a valid persisted task plan has been synced

## [pi-better-harness@0.3.16] - 2026-09-23

### Changed

- **harness**: bundle `pi-better-plan@0.3.2` with hidden unsynced Rush workflow state

## [pi-better-plan@0.3.1] - 2026-09-23

### Fixed

- **plan**: accept live Rush task plans that persist units under `units` and fleet states as strings while retaining compatibility with the original projection schema

## [pi-better-harness@0.3.15] - 2026-09-23

### Changed

- **harness**: bundle `pi-better-plan@0.3.1` with live Rush task-plan schema compatibility

## [pi-better-plan@0.3.0] - 2026-09-22

### Added

- **plan**: display persisted `rush-issues` fleet stages and actual units in the widget, `/plan`, and `get_plan` without taking workflow ownership

### Fixed

- **plan**: reject mismatched Rush revisions and prevent a new run from showing a previous run's plan

## [pi-better-harness@0.3.14] - 2026-09-22

### Changed

- **harness**: bundle `pi-better-plan@0.3.0` with the Rush workflow plan view and blocking TUI smoke coverage

## [pi-better-subagents@0.1.30] - 2026-09-22

### Fixed

- **subagents**: keep the structured transcript renderer when another extension registers the shared navigator, preserving the visible tail in the Pi TUI

## [pi-better-background-tasks@0.2.14] - 2026-09-22

### Fixed

- **background-tasks**: retain the subagent transcript renderer when both extensions register the shared navigator

## [pi-better-harness@0.3.13] - 2026-09-22

### Changed

- **harness**: bundle `pi-better-subagents@0.1.30` and `pi-better-background-tasks@0.2.14` with the transcript display fix and blocking TUI smoke check

## [pi-better-goal@0.4.0] - 2026-09-19

### Added

- **goal**: supervise resolved skill and prompt commands through kickoff and resumed turns, and support one-shot extension commands as goal objectives

### Changed

- **goal**: require Pi 0.84.4 or newer for command expansion and pause goals whose bound command is no longer available

## [pi-better-harness@0.3.12] - 2026-09-19

### Changed

- **harness**: bundle `pi-better-goal@0.4.0` with supervised skill and command objectives

## [pi-better-goal@0.3.1] - 2026-09-19

### Changed

- **goal**: accept harness-neutral `workflow-role: coordinator` skill metadata while preserving compatibility with existing workflow declarations

## [pi-better-plan@0.2.1] - 2026-09-19

### Changed

- **plan**: document the harness-neutral coordinator role for skill-owned planning

## [pi-better-harness@0.3.11] - 2026-09-19

### Changed

- **harness**: bundle `pi-better-goal@0.3.1` and `pi-better-plan@0.2.1`

## [pi-better-subagents@0.1.29] - 2026-09-19

### Changed

- **subagents**: align delegated-work guidance with concurrent foreground and delegated plan milestones

## [pi-better-goal@0.3.0] - 2026-09-19

### Added

- **goal**: recognize opt-in skill-owned coordinator workflows, restore their instructions on resumed turns, and release ownership after completion

### Fixed

- **goal**: reject slash-shaped goal objectives that would bypass skill activation and pause legacy slash-shaped goals on resume

## [pi-better-plan@0.2.0] - 2026-09-19

### Added

- **plan**: track independent in-progress milestones and optional dependency edges; defer the generic plan to opted-in skill workflows

### Changed

- **plan**: prompt an early delegation decision for substantial independent work

## [pi-better-harness@0.3.10] - 2026-09-19

### Changed

- **harness**: bundle `pi-better-subagents@0.1.29`, `pi-better-goal@0.3.0`, and `pi-better-plan@0.2.0`

## [pi-better-subagents@0.1.28] - 2026-09-17

### Fixed

- **subagents**: preserve the requested latest 10 or 25 transcript rows in constrained detail viewports

## [pi-better-background-tasks@0.2.13] - 2026-09-17

### Fixed

- **background-tasks**: reserve detail viewport space for rolling transcript rows before optional metadata

## [pi-better-harness@0.3.9] - 2026-09-17

### Changed

- **harness**: bundle `pi-better-subagents@0.1.28` and `pi-better-background-tasks@0.2.13` with corrected detail transcript tails

## [pi-better-goal@0.2.3] - 2026-09-14

### Fixed

- **goal**: pause an active goal immediately when Escape aborts the current turn, including interrupts during tool execution

## [pi-better-harness@0.3.8] - 2026-09-14

### Changed

- **harness**: bundle `pi-better-goal@0.2.3` with reliable pause-on-Escape behavior

## [pi-better-plan@0.1.5] - 2026-09-14

### Changed

- **plan**: guide the foreground model to use structured plans as coordinator milestones, delegate independent work early, and inspect delegated outcomes before verification or completion

## [pi-better-subagents@0.1.27] - 2026-09-14

### Changed

- **subagents**: coordinate launches with an active parent plan and fetch terminal results from completion or attention callbacks without polling

## [pi-better-background-tasks@0.2.12] - 2026-09-14

### Changed

- **background-tasks**: reserve durable tasks for long-running work and keep active plans synchronized with terminal background outcomes

## [pi-better-goal@0.2.2] - 2026-09-14

### Changed

- **goal**: keep plan verification and completion open until relevant delegated work is terminal, inspected, and integrated

## [pi-better-harness@0.3.7] - 2026-09-14

### Changed

- **harness**: bundle coordinated plan, subagent, background-task, and goal guidance from the new component patch releases

## [pi-better-plan@0.1.4] - 2026-09-12

### Fixed

- **plan**: keep completed plans visible for 30 seconds, then clear them durably across active, resumed, and branch-navigated sessions

## [pi-better-harness@0.3.6] - 2026-09-12

### Changed

- **harness**: bundle `pi-better-plan@0.1.4` with automatic completed-plan cleanup

## [pi-better-plan@0.1.3] - 2026-09-12

### Changed

- **plan**: remove the `→ plan` navigation hint and empty-editor right-arrow shortcut; `/plan` remains available for the full view

## [pi-better-background-tasks@0.2.11] - 2026-09-12

### Changed

- **background-tasks**: remove obsolete plan navigation composition from the shared background-work footer

## [pi-better-subagents@0.1.26] - 2026-09-12

### Changed

- **subagents**: remove obsolete plan navigation composition from the shared background-work footer

## [pi-better-harness@0.3.5] - 2026-09-12

### Changed

- **harness**: bundle the passive plan widget and background-work navigator cleanup from the new component patch releases

## [pi-better-plan@0.1.2] - 2026-09-12

### Added

- **plan**: publish persistent structured plan state, explicit checklist progress tools, branch-aware restoration, and empty-editor keyboard navigation as a standalone Pi package

### Changed

- **plan**: show the complete checklist and compose `→ plan · n/total` through the shared navigator while retaining a standalone status fallback
- **plan**: supersede the manually bootstrapped `0.1.1` package with a provenance-backed trusted-publisher release

## [pi-better-harness@0.3.4] - 2026-09-12

### Added

- **harness**: include `pi-better-plan@0.1.2` in the bundled extension set and standalone installer with `update_plan`, `get_plan`, and `/plan`

### Changed

- **harness**: require the plan shim and package entry point in CI, release tarball checks, and whole-session coverage

## [pi-better-harness@0.3.3] - 2026-09-12

### Added

- **harness**: include `pi-better-ssh@0.1.1` in the bundled extension set and standalone installer so short remote commands use `remote_bash`, `ssh_profile`, and `ssh_mux` by default

### Changed

- **harness**: require the SSH entry point and vendored shared SSH core in CI and release tarball checks while continuing to exclude the unpublished plan extension

## [pi-better-background-tasks@0.2.10] - 2026-09-09

### Fixed

- **background-tasks**: scope goal, navigator, resume, and clear paths to session-owned task indexes instead of repeatedly scanning the machine-wide registry
- **background-tasks**: reconcile abandoned local processes conservatively with process-start identity, daily locked maintenance, and seven-day terminal retention while preserving remote tmux tasks

### Changed

- **background-tasks**: cache owner snapshots behind directory revision checks and use an active-only index for resume, eliminating repeated metadata parsing on warm reads

## [pi-better-goal@0.2.1] - 2026-09-09

### Fixed

- **goal**: sleep the activity poll when no goal or owned work is active, wake from provider metadata events, and stop polling again after work drains

## [pi-better-subagents@0.1.25] - 2026-09-09

### Fixed

- **subagents**: scope navigator, health, capacity, callback recovery, and shutdown paths to parent- or session-owned indexes instead of rereading the global run registry

### Changed

- **subagents**: cache owner snapshots behind directory revision checks and maintain an active-only parent index for capacity checks

## [pi-better-harness@0.3.2] - 2026-09-09

### Changed

- **harness**: bundle background-tasks 0.2.10, goal 0.2.1, and subagents 0.1.25 with owner-scoped registry reads and event-driven idle behavior
- **harness**: keep the experimental plan workspace available for local development while excluding it from the npm harness bundle and installer until its standalone release is authorized

## [pi-better-subagents@0.1.24] - 2026-09-05

### Fixed

- **subagents**: render exactly one input bar in background-work detail overlays and cover the real Pi TUI navigation path with a regression test

## [pi-better-background-tasks@0.2.9] - 2026-09-05

### Fixed

- **background-tasks**: render exactly one input bar in background-work detail overlays and cover the real Pi TUI navigation path with a regression test

## [pi-better-harness@0.3.1] - 2026-09-05

### Changed

- **harness**: bundle subagents 0.1.24 and background-tasks 0.2.9 with the single-input detail overlay fix

## [pi-better-goal@0.2.0] - 2026-09-04

### Added

- **goal**: add selectable `/goal` action completions for pause, resume, clear, and complete with contextual descriptions while preserving free-form objectives

## [pi-better-sandbox@0.3.0] - 2026-09-04

### Changed

- **sandbox**: add contextual descriptions to the `/sandbox` activation, default, deny-rule, and rules-page completions

## [pi-better-harness@0.3.0] - 2026-09-04

### Changed

- **harness**: bundle goal 0.2.0 and sandbox 0.3.0

## [pi-better-subagents@0.1.23] - 2026-09-03

### Fixed

- **subagents**: stop serving stale background-work navigator contexts after session replacement and detach invalid contexts safely during teardown

## [pi-better-background-tasks@0.2.8] - 2026-09-03

### Fixed

- **background-tasks**: stop serving stale background-work navigator contexts after session replacement and detach invalid contexts safely during teardown
- **background-tasks**: validate Windows task-tree termination outcomes and preserve running state when termination cannot be confirmed
- **background-tasks**: preserve raw Windows argv across MSYS2 shells and close log descriptors when spawn marker writes fail

## [pi-better-harness@0.2.1] - 2026-09-03

### Changed

- **harness**: bundle subagents 0.1.23 and background-tasks 0.2.8

## [pi-better-sandbox@0.2.0] - 2026-09-02

### Added

- **sandbox**: add `/sandbox default on|off` to persist the foreground activation preference across sessions

### Changed

- **sandbox**: start foreground shell, write, edit, user-bash, and local background-task confinement inactive by default; explicit or persisted opt-in remains fail-closed, while subagent sandboxing remains default-on
- **sandbox**: distinguish available-but-inactive foreground status without breaking older background-task consumers

## [pi-better-background-tasks@0.2.7] - 2026-09-02

### Changed

- **background-tasks**: inherit the foreground sandbox's opt-in activation state for local tasks while preserving captured launch policy and fail-closed behavior after enablement

## [pi-better-harness@0.2.0] - 2026-09-02

### Changed

- **harness**: bundle sandbox 0.2.0 and background-tasks 0.2.7; foreground confinement is now opt-in while detached subagents remain sandboxed by default

## [pi-better-sandbox@0.1.1] - 2026-08-23

### Changed

- **sandbox**: republished through the release workflow so the package carries npm provenance; 0.1.0 was published by hand during a first-publish outage and has no attestation. No code changes from 0.1.0.

## [pi-better-ssh@0.1.1] - 2026-08-23

### Changed

- **ssh**: republished through the release workflow so the package carries npm provenance; 0.1.0 was published by hand during a first-publish outage and has no attestation. No code changes from 0.1.0.

## [pi-better-harness@0.1.27] - 2026-08-23

### Changed

- **harness**: bundle sandbox 0.1.1, the provenance-carrying republish of 0.1.0

## [pi-better-sandbox@0.1.0] - 2026-08-23

### Added

- **sandbox**: confine Pi's built-in `bash` tool and user-entered `!` / `!!` commands to the canonical launch directory with macOS Seatbelt or Linux Bubblewrap
- **sandbox**: confine Pi's built-in `write` and `edit` tools to the same policy while keeping Pi's schemas, renderers, result details, mutation queue, and cancellation
- **sandbox**: deny writes to `.git/hooks`, `.env`, and `.env.local` by default, and add `/sandbox deny list|add|remove|reset` plus the `/sandbox rules` editor over one validation and persistence path
- **sandbox**: add `/sandbox`, `/sandbox on`, and `/sandbox off` with a truthful footer for the enabled, disabled, unavailable, and failed states; `/sandbox off` needs interactive confirmation and is never model-callable
- **sandbox**: fail closed when the backend is missing or cannot be applied, and publish an immutable effective-policy snapshot on `pi.events` for first-party consumers

## [pi-better-harness@0.1.26] - 2026-08-23

### Added

- **harness**: load `pi-better-sandbox` by default and configure/remove it alongside the other components

### Changed

- **harness**: bundle sandbox 0.1.0, subagents 0.1.22, and background-tasks 0.2.6

## [pi-better-subagents@0.1.22] - 2026-08-23

### Changed

- **subagents**: run the OS write sandbox through the shared `sandbox-core` mechanism behind a thin policy adapter; tool parameters, default-on/explicit behaviour, and spawn lifecycle are unchanged

## [pi-better-background-tasks@0.2.6] - 2026-08-23

### Added

- **background-tasks**: confine locally launched tasks and watch polls to the foreground sandbox policy captured at launch, blocking a launch instead of running it unconfined when the backend is unavailable or failed; structured remote SSH tasks keep their existing remote semantics

## [pi-better-ssh@0.1.0] - 2026-08-22

### Added

- **ssh**: add synchronous `remote_bash` execution over safe reusable ControlMaster connections
- **ssh**: add session-scoped SSH profiles, mux status/stop controls, and an active-profile footer chip
- **ssh**: document SSH config Host aliases, safety defaults, and the short-sync versus durable-background split

### Changed

- **release**: make `pi-better-ssh` independently publishable while keeping it out of the harness meta bundle

## [pi-better-harness@0.1.25] - 2026-08-22

### Changed

- **harness**: bundle goal 0.1.22 (multiline objective rail flattening)

## [pi-better-goal@0.1.22] - 2026-08-22

### Fixed

- **goal**: flatten multiline objectives on the above-editor rail so dock height stays stable and Working... / Elapsed no longer stack into scrollback

## [pi-better-harness@0.1.24] - 2026-08-21

### Changed

- **harness**: bundle background-tasks 0.2.5 (default `bg_task_log` tail 5 lines)

## [pi-better-background-tasks@0.2.5] - 2026-08-21

### Changed

- **background-tasks**: default `bg_task_log` / compact log tails to 5 lines instead of 20

## [pi-better-harness@0.1.23] - 2026-08-21

### Changed

- **harness**: bundle background-tasks 0.2.4 (SSH tmux probe MOTD hardening)

## [pi-better-background-tasks@0.2.4] - 2026-08-21

### Fixed

- **background-tasks**: parse remote tmux probe path/version via protocol markers so SSH login MOTD/banners cannot be mistaken for the tmux binary

## [pi-better-harness@0.1.22] - 2026-08-18

### Changed

- **harness**: bundle subagents 0.1.21 and background-tasks 0.2.3 (aligned focused background-work detail rendering)

## [pi-better-background-tasks@0.2.3] - 2026-08-18

### Fixed

- **background-tasks**: keep focused background-work detail rendering aligned with the main rail height by removing the duplicate detail footer above the persistent navigator

## [pi-better-subagents@0.1.21] - 2026-08-18

### Fixed

- **subagents**: keep focused background-work detail rendering aligned with the main rail height and show subagent transcripts as a latest-10-row tail by default, with `l` cycling to 25 rows

## [pi-better-harness@0.1.21] - 2026-08-17

### Changed

- **harness**: bundle subagents 0.1.20 and background-tasks 0.2.2 (quiet background-work navigator repainting)

## [pi-better-background-tasks@0.2.2] - 2026-08-17

### Fixed

- **background-tasks**: stop repainting the shared background-work rail for volatile elapsed/deadline-only updates, making terminal copy/paste stable while tasks run

## [pi-better-subagents@0.1.20] - 2026-08-17

### Fixed

- **subagents**: stop repainting the shared background-work rail for elapsed-only running updates and replace the animated running dot with a stable indicator

## [pi-better-harness@0.1.20] - 2026-08-17

### Changed

- **harness**: bundle background-tasks 0.2.1 (clearer SSH background-task schema guidance)

## [pi-better-background-tasks@0.2.1] - 2026-08-17

### Fixed

- **background-tasks**: make the structured SSH remote-task path explicit on the `ssh` and `remote` parameter schemas, steering agents away from hand-written outer `ssh` commands and toward tmux-backed remote spawns

## [pi-better-harness@0.1.19] - 2026-08-17

### Changed

- **harness**: bundle goal 0.1.21 (mid-stream `/goal` no longer stacks `Working...` / bash `Elapsed` into scrollback)

## [pi-better-goal@0.1.21] - 2026-08-17

### Fixed

- **goal**: stop `Working...` / bash `Elapsed` stacking when setting a goal mid-stream — mid-stream feedback uses footer status (not chat notify), skip replace confirm while busy, and force a full TUI redraw when the goal clock appears or disappears

## [pi-better-harness@0.1.18] - 2026-08-17

### Changed

- **harness**: bundle background-tasks 0.2.0 (SSH remote-task preset: structured ssh fields, tmux lifecycle, watch polls, resume/timeouts)

## [pi-better-background-tasks@0.2.0] - 2026-08-17

### Added

- **background-tasks**: first-class SSH remote-task preset — structured `ssh` / `remote` fields on spawn/watch, agent-safe argv (`BatchMode`, connect timeout, `-T`, shell:false), injectable fake remote runner for tests
- **background-tasks**: remote tmux bootstrap (probe / non-interactive package-manager install / fail-closed needs-user with copy-pasteable commands)
- **background-tasks**: SSH watch as direct one-shot remote polls with existing success/failure conditions
- **background-tasks**: SSH spawn defaults to durable remote tmux sessions with log capture and real remote stop (`tmux kill-session`); explicit `remote.session=direct` escape hatch with weak-stop warning
- **background-tasks**: resume after reload for tmux-backed and direct-watch remote tasks; `timeout_seconds` yields `timed_out` (including deadline-bounded supervision polls)
- **background-tasks**: Remote SSH usage docs and tool descriptions steering models to structured `ssh` fields

## [pi-better-harness@0.1.17] - 2026-08-14

### Changed

- **harness**: bundle goal 0.1.20 (the active goal pauses when a running turn is interrupted; the reserved `escape` shortcut conflict is gone), background-tasks 0.1.18, and subagents 0.1.19

## [pi-better-goal@0.1.20] - 2026-08-14

### Fixed

- **goal**: pause the active goal when a running turn is interrupted (escape / ctrl+c), replacing an `escape` shortcut that pi's reserved built-in `app.interrupt` always skipped

## [pi-better-harness@0.1.16] - 2026-08-14

### Changed

- **harness**: bundle goal 0.1.19, background-tasks 0.1.18, and subagents 0.1.19

## [pi-better-background-tasks@0.1.18] - 2026-08-14

### Fixed

- **background-tasks**: cancelled tasks record a durable callback suppression instead of queueing a completion follow-up, so an explicit stop never wakes the agent and stays silent across session restarts

## [pi-better-goal@0.1.19] - 2026-08-13

### Added

- **goal**: pause the active goal on `escape` (preserving the interrupt of a running agent turn) and never poke paused goals

## [pi-better-harness@0.1.15] - 2026-08-13

### Changed

- **harness**: bundle goal 0.1.19, background-tasks 0.1.17, and subagents 0.1.19

## [pi-better-subagents@0.1.19] - 2026-08-12

### Changed

- **subagents**: render bounded Pi-style structured transcripts and keep the shared navigator, input box, and full-height detail view stable while switching between the foreground and active subagents

## [pi-better-background-tasks@0.1.17] - 2026-08-12

### Changed

- **background-tasks**: use the persistent shared activity navigator with stable selection gutters and input geometry in detail views

## [pi-better-goal@0.1.18] - 2026-08-12

### Changed

- **goal**: align the goal clock with the flattened shared activity-rail section and row layout

## [pi-better-background-tasks@0.1.16] - 2026-08-11

### Changed

- **background-tasks**: batch completion callbacks into one bounded follow-up while preserving retry, session isolation, and urgent health notifications

## [pi-better-subagents@0.1.18] - 2026-08-11

### Changed

- **subagents**: batch completion callbacks across subagent and background-task sources while preserving durable retries and urgent health notifications

## [pi-better-subagents@0.1.17] - 2026-08-04

### Added

- **subagents**: show the foreground `main` agent above child runs with live model, effort, tool, context-token, status, and elapsed metadata

### Changed

- **subagents**: wrap detail tool-call logs at readable path and JSON boundaries instead of truncating long rows

## [pi-better-subagents@0.1.16] - 2026-08-04

### Fixed

- **subagents**: keep completion callbacks focused on outcome metadata while preserving full execution evidence in `subagent_result`

## [pi-better-background-tasks@0.1.15] - 2026-08-04

### Added

- **background-tasks**: report quiet and stalled running tasks from observable process output or completed watcher polls; stalled tasks remain advisory and never trigger automatic termination

## [pi-better-goal@0.1.17] - 2026-08-04

### Added

- **goal**: report observable goal progress and stalled state while preserving foreground and active-background exemptions

## [pi-better-subagents@0.1.15] - 2026-08-04

### Changed

- **subagents**: use shared observable-progress stall thresholds while preserving model, tool, compaction, and terminal health semantics

## [pi-better-goal@0.1.16] - 2026-08-04

### Fixed

- **goal**: bound self-sustaining continuation loops after repeated identical tool outcomes while preserving retries for changed evidence, interactive input, and background-drain events

## [pi-better-goal@0.1.15] - 2026-08-02

### Changed

- **goal**: establish package-scoped releases for the Goal spacing and 30-second completion-retention behavior

## [0.1.14] - 2026-08-02

### Fixed

- **goal**: keep equal spacing between Goal and navigator sections, and hide completed goals after the shared 30-second terminal retention window

## [0.1.13] - 2026-08-02

### Added

- **subagents**: configure child reasoning effort with `thinking` or a validated `model@effort` shorthand, including shared and per-job batch options

## [0.1.12] - 2026-08-02

### Added

- **subagents**: show a shared, rolling 10- or 25-row live log tail in the detail view while it is open

## [0.1.11] - 2026-07-31

### Added

- add `npx pi-better-harness install` and `uninstall` shortcuts for managing all three standalone component packages, with optional project-local scope

## [0.1.10] - 2026-07-31

### Changed

- expose clean harness extension entry points so Pi displays `pi-better-harness:subagents`, `pi-better-harness:background-tasks`, and `pi-better-harness:goal`

## [0.1.9] - 2026-07-31

### Fixed

- bundle the subagents, background-tasks, and goal extension entry points inside `pi-better-harness` so Pi can load all three from one install

## [0.1.8] - 2026-07-31

### Changed

- show both package-gallery images in every published package README ([#118](https://github.com/1aboveio/pi-better-harness/pull/118))

## [0.1.7] - 2026-07-31

### Added

- **background-tasks**: retain task logs within a bounded size and expose terminal-aware bounded log tails ([#114](https://github.com/1aboveio/pi-better-harness/pull/114))

### Changed

- **background-tasks**: expand task commands by default and limit evidence-tail controls to 10 or 25 rows ([#114](https://github.com/1aboveio/pi-better-harness/pull/114))
- **subagents**: share bounded raw log-tail reading with background tasks while preserving incremental lifecycle parsing ([#114](https://github.com/1aboveio/pi-better-harness/pull/114))

## [0.1.6] - 2026-07-30

### Changed

- **subagents**: fold parseRun incrementally instead of re-reading a tail ([#110](https://github.com/1aboveio/pi-better-harness/pull/110))

### Fixed

- **subagents**: read run logs incrementally on the UI hot path ([#100](https://github.com/1aboveio/pi-better-harness/pull/100))
- clean up subagent runtime ownership ([#102](https://github.com/1aboveio/pi-better-harness/pull/102))
- **subagents**: bound the run registry by size, and scan it once per rebuild ([#104](https://github.com/1aboveio/pi-better-harness/pull/104))
- **subagents**: reconcile runs whose spawning pi is gone ([#106](https://github.com/1aboveio/pi-better-harness/pull/106))
