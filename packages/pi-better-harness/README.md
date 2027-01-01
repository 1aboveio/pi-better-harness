# pi-better-harness

[![License: MITNC-1.0](https://img.shields.io/badge/License-MITNC--1.0-007677)](https://raw.githubusercontent.com/the-shop/mitnc/main/LICENSE)

See the current step in a live Todo list. Run builds and tests in the background while you keep talking to Pi. When the results arrive, an active Goal can continue the work and verify the outcome.

[![Play the Pi terminal demo from prompt entry to the test result and elapsed time.](https://raw.githubusercontent.com/1aboveio/pi-better-harness/main/docs/images/package-gallery/harness-workflow.png)](https://github.com/1aboveio/pi-better-harness/blob/main/docs/images/package-gallery/harness-workflow.mp4)

[Play the 12-second demo](https://github.com/1aboveio/pi-better-harness/blob/main/docs/images/package-gallery/harness-workflow.mp4)

Install with `npx pi-better-harness install`, then start `pi`. [Install options](https://github.com/1aboveio/pi-better-harness/tree/main/packages/pi-better-harness#install) · [Feature index for agents](https://github.com/1aboveio/pi-better-harness/blob/main/llms.txt) · [Compare Pi extensions](https://github.com/1aboveio/pi-better-harness/blob/main/docs/extension-comparison.md)

Join the [Agentier Discord community](https://agentier.app/community) for help with Pi Better Harness, feature discussions, and workflow examples. Report bugs in [GitHub Issues](https://github.com/1aboveio/pi-better-harness/issues).

## Quick Answer

Use `pi-better-harness` when you want the full working set for Pi. It manages:

- `pi-better-sandbox` for an opt-in write sandbox around Pi's foreground tools.
- `pi-better-subagents` for detached, sandboxed subagent runs.
- `pi-better-background-tasks` for durable shell tasks and watchers.
- `pi-better-server` provides the shared task runtime and opt-in remote session commands.
- `pi-better-ssh` for short remote commands over reusable SSH connections.
- `pi-better-goal` for explicit triggers, pause/resume, and background-aware continuation.
- Harness-owned Goal & Todo for session context and checklist progress. Saved work appears in the panel. Automatic Goal execution defaults to Off.

Both Harness install methods include the shared server for subagents and background tasks. Remote session commands are off by default. Set `PI_BETTER_SERVER_ENABLE_REMOTE=1` before starting Pi to enable `/harness-settings remote` and `/harness-settings detach`. The same variable enables the `pi-remote` CLI.

`pi-better-read-aloud` is intentionally not included yet.

## Official Codex model prompts

When **Use model instruction templates for matching OpenAI models** is on for a matching model on `openai` or `openai-codex`, Harness loads OpenAI's exact
`model_messages.instructions_template` alongside Pi's own instructions. Both
foreground and isolated worker sessions use the packaged catalog. No local
Codex installation, network request or Codex model cache is required.
Open **Prompts → Model instruction templates** in the Web console to toggle the setting or read the original template by release and model. It defaults to Off and changes apply on the next prompt. Select a connected session under **Source** to
read its loaded version. The viewer includes the upstream commit and SHA-256.
Sessions pin the release on first use and retain it across resume and fork.
Use `/reload` after upgrading Harness to adopt a newer packaged release.
Choosing a Codex template is independent of model selection and Pi's custom
system prompt configuration.

The GPT-6.3 Astra template first shipped in `rust-v0.177.3`. Harness includes it
verbatim and adds a Pi section directing the model to use the current session's
tools, permission rules, and background notifications. Codex's optional
`persistent_instructions`, `confirmation_policies`, and `persistent_turn_budget`
are specific to Codex modes and are excluded. Pi's forced system prompt override
still supplies the entire prompt when set.

The daily synchronization workflow resolves the latest stable release of
`openai/codex` to its commit. It skips version-only updates and model reordering.
When templates or model membership change, it pushes a review branch and opens
a GitHub issue with a summary, a downloadable per-model diff and a link to open
a PR. The diff expires with the Actions artifact. The same changes against the
same snapshot are reported once, even across releases. Set a repository-scoped
`CODEX_PROMPT_SYNC_TOKEN` with contents and pull requests write access to open a
PR directly instead. Run
`node scripts/sync-codex-model-prompts.mjs` to reproduce the update.
The separate opt-in `node scripts/codex-model-prompt.eval.mjs 2` uses the
configured OpenAI provider for paired first-action probes with inert tools.

<a id="outcome--todo"></a>
## Goal & Todo

The Goal records what the user wants to achieve. The Goal bar shows its status,
decision mode, next action and active time. The Todo below it lists the steps.
Click **Start Goal** or enter `/goal resume` to start a saved Goal, even without
a checklist or acceptance criteria. If you have only an unfinished Todo,
**Start Goal** in the Todo header turns it into a Goal and keeps your progress.
Use **Pause** or `/goal pause` to interrupt foreground work and hold continuation.
**Resume** keeps the same Goal and checklist. Already delegated work runs independently.

`/harness-settings` has one Goal setting, **Auto-start Goals** (default **Off**).
Turn it on to start a newly saved Goal with acceptance criteria, restart explicitly
reopened work, or bind a Goal when invoking `/skill:rush-issues` or
`/skill:resolve-issues`. Changing the switch takes effect on the next such action.
With it off, use `/goal resume` to start saved work manually.

The panel shows **Ready** before execution starts and **Active** with a
clock while it runs. Open **···** or `/harness-settings todo controls` for details,
decision history and other actions. Completing or cancelling a Goal requires confirmation.
Use `/harness-settings todo` to reveal the panel and `/harness-settings todo expand` to see
all steps. `get_todo` returns the full Goal and Todo, including acceptance criteria
and boundaries. Completing a step updates checklist progress. The Goal stays
open until its completion is recorded.

Use `update_todo({ goal: { objective, doneWhen, boundaries }, todo })` to save
work. Any of `doneWhen`, `boundaries` and `todo` may be omitted. Set
`newTask: true` for an unrelated task when no unfinished Goal owns execution.
To replace an unfinished Goal, enter `/goal <objective>` or invoke the new
workflow skill and confirm. Existing session records, settings and
clients using the legacy `outcome` field remain supported.

Todo uses the same workflow view for a bound task plan and a dynamic workflow.
The task list and diagram start at equal widths. Drag their divider in fullscreen Pi
or enter `/harness-settings todo split 3:2` to give the task list three fifths of the available width.
The session remembers the ratio across reloads. Use `/harness-settings todo split 1:1` to restore equal columns.
Below 36 terminal columns, the diagram follows the task list. Stage counts use the task symbols, so `Implement ●2` shows two tasks in progress. A pending stage shows `○`. In a mixed stage, `!1 ●2` shows one blocked task and two running.

Existing Plan session histories restore as Todo. Workflow task-plan files and
revision checks continue to govern workflow-owned plans. See the [usage guide](docs/usage.md#goal--todo).

### Dynamic workflows

Run `/harness-settings dynamic-workflow` to plan the current task once. In `/harness-settings`,
**Automatic dynamic workflows (Beta)** defaults to **Off**. With **On**, Pi handles
simple requests directly and can plan a workflow for dependencies, role handoffs
or repeated review. Existing **Adaptive** settings are treated as **On**.
The command works with either setting and keeps your saved preference.

The agent records an objective, acceptance criteria, required outputs and task
dependencies. When the steps form a single chain in list order, the task list
uses the full width. Parallel branches, joins and review loops keep their
diagram as work progresses. The list uses full task titles. The diagram uses
short step or stage labels such as `Code review` and `UX review`.
Task icons distinguish ready (○), working (●), waiting (·), optional standby (–),
failed (×), and completed (✓) steps. In mouse-enabled Pi, click a task to highlight
its stage and inspect its latest result. Use `/harness-settings todo expand` to show every task.
Independent tasks can run together. A join waits for each prerequisite's output.
If a reviewer requests changes, the revision opens and the revised artifact
returns to review. Delivery waits for approval of the current version.

The agent can select an inspected catalog role or named agent for a step.
The ordinary subagent launch applies the catalog skills and current permissions.
Harness associates the returned assignment and its verified result with the step.
Resume the session branch to continue from its saved outputs. A bound Goal also
requires evidence for its objective. A standalone workflow can finish on its own.

The separate **Project work ledger** setting enables a durable project-scoped
record of the overall outcome, boundaries, and high-level items. It stays off by
default; turning it off removes ledger views and hints without deleting records.
The same `update_todo` / `get_todo` interface carries optional ledger payloads and
selectors for create, update, attach, detach, list, and read. Updates require the
current revision, preserve completed evidence and history, and never associate old
work with a new session automatically. Use `/harness-settings ledger attach <id>` (or an explicit
`update_todo` ledger attach) to continue the same record; `/harness-settings ledger list`,
`/harness-settings ledger switch`, and `/harness-settings ledger detach` manage the reference without copying it. A
resumed session keeps its reference, a fresh session stays unassociated, and
bounded recovery reminders after compaction or resume are rebuilt from durable
state. Workflow-owned rows keep their canonical stage/status rendering; the
ledger adds context, not a second execution model. See
[usage](docs/usage.md#associate-a-ledger-with-a-session).

Subagent and background-task rows can be clicked to open their existing navigator
details. Enter and keyboard controls remain available, and editor input stays
passive. Harness packages do not write to Pi's status bar. Goal holds and resume
instructions remain available through `/goal`; permission checks are unchanged.

## Screenshots

<p><img src="https://raw.githubusercontent.com/1aboveio/pi-better-harness/main/docs/images/package-gallery/pi-better-harness.png" alt="pi-better-harness rendered in Pi" width="49%" /><img src="https://raw.githubusercontent.com/1aboveio/pi-better-harness/main/docs/images/package-gallery/overview/pi-better-harness.png" alt="pi-better-harness package overview" width="49%" /></p>

## Install

Install the extensions as standalone Pi packages, so Pi displays and manages each by its own package name:

```sh
npx pi-better-harness install
```

For project-local Pi settings:

```sh
npx pi-better-harness install --local
```

The installer also registers Harness with filters for its own settings, minimal output, and Goal & Todo extensions. It removes an old `pi-better-plan` registration in the selected scope. The component packages keep their separate identities. Pi's normal installation prompts and errors still apply.

The single-bundle installation remains available:

```sh
pi install npm:pi-better-harness
```

To add model routing, run `pi install npm:pi-better-model-router` and select
`router/deepseek-flash-auto` in `/model`. The router package includes the Ollama
Cloud provider and requires Pi's `registerVirtualModel` API.

After a normal bundle install or `pi update`, Harness masks any separately loaded
`pi-better-plan` package before Pi registers its tools, `/plan` command, widgets,
or prompt hooks. This applies in either load order. The old registration and cached files may remain, but are inactive while
Harness is loaded. Settings and session history are not rewritten. The explicit
installer above removes the old registration in its selected scope instead.

## Ordinary Startup

If Managed, Direct, or Auto execution is unavailable, run `/harness-doctor` inside Pi or `pi-better-doctor --json` from the same shell. See the [Runtime Doctor guide](docs/runtime-doctor.md) for interpretation and optional probes.

You keep launching Pi the way you always have:

```sh
pi
```

The foreground write sandbox starts inactive. Use `/harness-settings sandbox on` for the current
session or `/harness-settings sandbox default on` to persist opt-in across startup, new session,
resume, fork, and reload. There is no launcher.

While it is on, Pi's built-in `bash`, `write`, and `edit` tools, your own `!` / `!!` commands, local background tasks, and subagents can write only under the directory you launched Pi from, minus the packaged deny paths (`.git/hooks`, `.env`, `.env.local`).

**Reads and network access are unrestricted** — this sandbox limits writes only. Writes are confined for those integrated first-party execution paths; Pi's own process, arbitrary `pi.exec` calls, and unrelated third-party extension code are **not** confined. Confinement is also **per surface**: each integrated surface denies its own control plane, not every other surface's, so with several first-party surfaces installed a confined process on one can still write another's control plane.

Sandbox state is human-only: `/harness-settings sandbox`, `/harness-settings sandbox on`, `/harness-settings sandbox off`,
`/harness-settings sandbox default on|off`, `/harness-settings sandbox deny ...`, and `/harness-settings sandbox rules` are slash
commands with no tool equivalent. `/harness-settings sandbox off` and `/harness-settings sandbox default off`
need interactive confirmation. Full policy: [pi-better-sandbox](https://github.com/1aboveio/pi-better-harness/tree/main/packages/pi-better-sandbox#readme).

## Minimal Tool Output

In the interactive TUI, **Tool output** defaults to **Compact**. In fullscreen Pi,
click **⚒ Tools Compact** or **⚒ Tools Full** on the top edge of the input box to switch styles.
Use **Tool output** in `/harness-settings` to switch from the keyboard.

Minimal mode folds each tool call into a single-line header, including running
calls. The tool-specific icon and tool name share a state color: accent while
running, muted when completed, and error-colored when failed. In fullscreen Pi, a soft highlight travels through the entire visible running tool name and its
inline command/path details; details stay dim between highlight passes. Scrollback terminals keep static state colors.

Running and failed calls retain text labels so state never depends on color or
motion alone. Tool rows are indented two columns past
the assistant text padding. Long
headers are truncated to the terminal width; result bodies,
images, boxes, and tool spacers are hidden. Built-in, extension, and MCP calls
are included. Tools without a custom call renderer use a generic icon and a
compact argument hint. Compaction summaries also collapse to one quiet row with
the pre-compaction token count; Ctrl+O reveals their original summary.
Custom transcript messages from any extension also fold to a quiet disclosure
row with the message type and first content line. This includes background
completion batches and subagent health/timing alerts. Ctrl+O or a fullscreen
click reveals the original content and any custom renderer. Direct UI notices
are unchanged.
Execution, sandboxing, and agent-facing payloads are unchanged.
When a foreground run ends, each consecutive block of tool calls folds further
into one disclosure row showing the call count and any failures. Only the failure
count uses the error color; the disclosure and total stay muted. Assistant text
stays visible, and restored history uses the same folded view. In newer Pi
fullscreen mode, click a block disclosure to reveal its call rows, then click a
call to expand its original details. Hover highlights compact call and disclosure
rows using the selection background (reverse video for themes without one), and
tool icons sit centered in a three-column gutter. Click the disclosure again to refold the
block; native expanded call/result clicks collapse individual details. Regular
terminals keep mouse input for terminal selection and scrollback; Ctrl+O expands
all original tool details in both modes and folds them again on the next toggle.
Error result bodies are also
hidden in minimal mode and remain available when expanded.

Minimal mode also covers Harness tools: Subagents, Background Tasks, Goal, Todo,
catalog inspection, and SSH. Compact calls retain the run or task ID, launch name
and task, background command, goal action, or plan summary without showing result
bodies. Finished calls fold into the same disclosure blocks as built-in tools;
expanding them restores their original package renderers. Goal and Todo widgets
and the background-work navigator are independent UI surfaces and remain visible.

Changing tool output saves the choice in
global `settings.json` under `piBetterHarness.toolStyle`, as well as the current
session. New sessions inherit it; resumed branches retain their own saved choice.
The adapter uses internal TUI APIs. If those APIs are incompatible, Harness warns and keeps ordinary output enabled. Print/RPC output and
exported transcripts are unchanged.

The installer includes this Harness-owned extension. To run it directly from a checkout:

```sh
pi -e ./packages/pi-better-harness/extensions/minimal-output/index.ts
```

## Harness Settings

Open `/harness-settings` or `/better-harness-settings` for the same menu.
Use ←/→ or Tab/Shift+Tab to switch tabs, ↑/↓ to select a row, and Enter or Space to open or change it.
The navigation stays in place while the selection scrolls. Esc returns from a page to the row that opened it. The slash menu also offers `/goal` and `/subagents`.

| Tab | Settings and actions |
| --- | --- |
| Goals | Goal execution, Todo display and actions, project ledgers, workflow ownership and dynamic workflows |
| Agents | Delegation, Subagents execution override, concurrency, run limits, skills, agent catalog and history |
| Sandbox | Sandbox activation, permissions, protected paths and diagnostics |
| Background | Current activity, wait reviews and completion delivery |
| Display | Pinned panels and tool output |
| Supervision | Recovery commitments |
| OpenAI Optimization | Responses compaction |
| Prompts | Recaps, prompt editor and prompt experiments |
| Remote | Connect to a host, pull a session or move it to a host |
| Audio | Read a reply or selected text aloud and stop playback |
| Runtime | Global execution default, Subagents override and Background Tasks override |
| Autopilot | Delegate ordinary task decisions for the session, workspace or all sessions in this Pi agent directory |

The menu shows actions from loaded extensions. Remote appears when remote sessions are enabled.
Audio appears when `pi-better-read-aloud` is installed. For scripts and direct access, both settings
aliases accept an action and its arguments, for example `/harness-settings sandbox deny list`.

**Runtime → Execution modes** shows each component's effective mode and source.
Set **Default execution mode** to **Direct** and both component overrides to
**Inherit** to select Direct for both. An explicit component override, including
an existing **Auto** choice, takes precedence over the global default. With no
saved choice, the default is **Auto**. Standalone packages read the same values
from `piBetterHarness.runtime.executionMode`, `piBetterHarness.subagents.executionMode`
and `piBetterHarness.backgroundTasks.executionMode` in the agent settings file.

Pi chooses the execution backend at process startup. Start a new Pi process to
apply changes from settings and slash commands. Existing work keeps its original
owner and permissions. Supervisor and other Managed-only features require a
verified Server. Use `/harness-doctor` to check the current startup profile.
Sandbox activation and SSH session type have their own settings.

On Windows x64, an ordinary Harness npm install in Pi's agent directory uses
Embedded when Background Tasks is set to Auto. Subagents set to Auto share
that host. Each foreground keeps its selected package generation while
`pi update` installs the generation for new foregrounds. A private local NTFS
agent directory and verified runtime state are required. An active Subagent
stops when its owning foreground exits. An admitted Background runner can
finish under its own supervisor, and a later foreground can recover its result.
Use the Managed execution mode for an unattended Daemon.

Click **≡ View Flat** or **≡ View Tree** on the top edge of the input box, or press **v** while the Navigator has focus.
**Flat** (the default) keeps the Subagents
and Background Tasks groups and includes tasks launched by subagents. Tree puts
Main and subagents at the same level, with each agent's background tasks indented
beneath it. Switching applies immediately and saves `piBetterHarness.navigatorView`.
Worker-owned tasks expose status and logs; their execution remains managed by the
owning agent. Older worker tasks appear when a retained assignment wait proves
their parent, so unrelated sessions are never inferred from a reused conversation.

**Pin work panels** controls the shared navigator used by Goal & Todo,
Subagents, and Background Tasks. **On** (the default) keeps it above the input;
**Off** places it in the conversation so it scrolls with chat. Changes apply
immediately and save under `piBetterHarness.navigator` for future sessions.
Package controls and detail views remain available in either mode. Standalone
packages use the same shared navigator and saved preference.

The hub includes **Tool output** when the bundled renderer extension is loaded.
**Compact** folds tool output and animates running headers in fullscreen Pi.
**Full** uses the standard Pi tool display. Existing preferences for normal output
or disabled animation start in **Full**.
The hub also owns **Completion delivery**, shared by Subagents and Background
Tasks. Choose **When idle** (the default) or **During run**. Changes
apply immediately and autosave to the current session branch, including across
reloads. Press **Ctrl+S** to save the current choice as your default for future
Pi sessions; changing a session afterward does not change that saved default.
Saving a default leaves already-open sessions unchanged, including when
navigating to a branch without a session override.
The user default is stored in
`<agent-dir>/settings.json` under `piBetterHarness.callbacks` and also applies
when either callback package is loaded standalone. The former
`PI_BETTER_CALLBACK_WHILE_BUSY` environment variable is no longer supported.

All Harness-owned defaults use the `piBetterHarness` section of global
`~/.pi/agent/settings.json` (or `PI_CODING_AGENT_DIR/settings.json`): tool output,
Subagents configuration, callback delivery, Goal controls, and Sandbox activation,
permissions, and deny-rule templates. Existing preference files migrate on first
use after validation; global choices take precedence, and old files remain intact.
Updates preserve Pi's own settings and other packages' choices. SSH profiles,
plans, run records, and role/agent definitions remain in their existing stores:
they are session data or reusable definitions, not global UI defaults.
In `/harness-settings agents`, model and effort edits are session-local until Ctrl+S saves them
to the user or trusted project's `agents/settings.json`. Markdown definitions
remain unchanged, so bundled prompt updates keep applying. The Settings,
Instructions, and Files tabs keep configuration separate from prompts.
**Reset to bundled** in Settings restores model/effort without changing the
prompt; in Instructions, it restores the prompt while preserving model/effort.
A user Markdown override is archived when its prompt is reset. Saved defaults
survive sessions and upgrades.

### OpenAI native compaction

**Responses compaction** under **OpenAI Optimization** defaults to On. Manual `/compact` and automatic compaction use the provider’s native compressor. Switching it off applies to future compactions.

For GPT models on OpenAI Responses, Harness sends `compaction_trigger` directly to `/responses`. If the provider rejects or ignores the trigger, Harness tries `/responses/compact`. Codex Responses tries the dedicated endpoint first. Routes without either capability use Pi’s summary.

Pi saves the complete compacted window in the session journal alongside the boundary of the recent messages it kept. Restarting before that write leaves the previous history available for retry. After the write, Pi can reopen the session and reuse the saved window. Switching to another route restores the original Pi history for that route.

The first request with a newly compacted prefix can be cold. Later turns reuse the same prefix, including across a restart. Cache hit rate depends on the length of the reusable input and the provider. To run the metered acceptance check, set `PI_NATIVE_COMPACTION_LIVE=1` and run `node --import tsx --test --test-name-pattern 'live GPT' packages/pi-better-harness/test/native-compaction.test.mjs` from the repository root with a configured `OPENAI_API_KEY`. The check reports each turn and requires more than 95% cached input on each of three warm follow-ups.

### Session recap

Enable **Session recap** in `/harness-settings` to show a summary below the corresponding answer. The default is Off. Saved recaps scroll with the conversation and reappear on their original branch.

`↳ Recap:` summarizes the outcome. `Next:` shows a step you already agreed on. The same request can suggest a question, such as checking deployment status after a merge or the latest pipeline run after deploying a data service.

In either mode, the suggestion appears as dim text in the empty editor. Press **Tab** to insert the full question, edit it as needed, then press **Enter** to send. Typing your own draft hides the preview. Clearing the draft brings it back. Saved recaps omit the suggestion.

In fullscreen mode, you can also click **[ Send ]** beside the suggestion to send it immediately. The button moves to the start of the next line if needed and stays hidden when the preview is truncated. You can select and copy the text without sending it. Each suggestion can be sent once. After a click sends a message, the next suggestion shows **[ Wait ]** until the button has gone half a second without another click.

Recap waits for the foreground turn and queued messages to settle and for the session’s background workers to drain. If a Goal exists, it must be paused or complete. A later pause or worker completion can produce the recap without another turn. Work that resumes during generation cancels the pending summary.

**Recap prompt** changes the instructions for the next summary. Clear the prompt to restore the default. Each recap uses a separate request to the answering model with bounded recent conversation text. Saved recaps stay outside the main model’s context. Generation requires a Pi host with configured model streaming and transcript entry renderers.

### Harness instructions

In the Web console, open **Prompts → Edit → Harness instructions**. Enable the block to edit its full-text override.
Saving updates the Harness block and stores the text in the global Pi settings
under `piBetterHarness.instructionsPrompt`. Turning the switch off removes the
block. Turning it back on restores the saved text. Changes apply on the next
startup or explicit `/reload`.

The CLI manages the same switch. To enable it from the command line:

```sh
npx pi-better-harness instructions enable
```

By default, Harness renders the ordered Markdown modules in
`extensions/harness-instructions/AGENTS.md` into a marked block in
`<agent-dir>/APPEND_SYSTEM.md`. It preserves text outside the markers,
including blocks owned by other extensions. To use your own Markdown, set
`piBetterHarness.instructionsFile` in the global Pi `settings.json` to an
absolute path or a path relative to the agent directory (normally
`~/.pi/agent`), then run `instructions sync`. A prompt saved in the editor takes precedence
over this file. Choose **Remove override** to restore the configured file or modular revision.

| Command | Effect |
| --- | --- |
| `npx pi-better-harness instructions preview` | Print the selected modular prompt. |
| `npx pi-better-harness instructions enable` | Create or refresh the block. |
| `npx pi-better-harness instructions sync` | Refresh an existing block after editing the source or changing its path. |
| `npx pi-better-harness instructions disable` | Remove the block and preserve the surrounding file. |

A global Harness CLI install refreshes an enabled block. A global CLI uninstall
removes it. If you remove the package directly with Pi, disable the block first.
Setting `instructionsFile` to `false` removes the block on the next sync.
The CLI stops on missing or duplicate delimiters in an existing block.
Keep other extensions' content outside the Harness markers.

Pi loads the file as a system prompt addendum. Ordinary turns and compaction
retain the loaded text. A new Pi process or an explicit `/reload` reads the
current file. Pi gives a trusted project's `.pi/APPEND_SYSTEM.md` precedence
over the global file. Explicit `--append-system-prompt` sources also take
precedence over automatic discovery.

### Try a prompt edit

The Web UI is off by default. Run `PI_HARNESS_WEB_UI=1 pi-better-harness web`
to inspect the local server, sessions and inventories. To open **Prompts → Edit**
directly, run `PI_HARNESS_WEB_UI=1 pi-better-harness instructions web`.
To open either editor from Pi, start `PI_HARNESS_WEB_UI=1 pi`, run
`/harness-settings` or `/better-harness-settings`, and press Enter on the
first row of **Agents** or **Prompts**. **Edit agent defaults** saves the
model and reasoning effort for a personal role or named agent. It uses
the models available to the current Pi session. **Manage prompts**
opens the prompt revision editor. In the standalone Web Console, open **Agent Catalog**
to set the default model for any personal catalog role, including Supervisor.
In the TUI, select the role and model, then press **Ctrl+S** to save the same personal default.
All use the current Pi agent directory
(`PI_CODING_AGENT_DIR`). The CLI prints a
private loopback URL and opens the browser. Set `BROWSER=none` to print
the URL only. Stop the CLI to close the server.

**Prompts**, **Agent Catalog**, **MCP**, **Skills** and **Tools** use the host agent
directory. You can open them with no Pi sessions running. Skills are grouped by
directory or package. Tools groups registered definitions by source and cached MCP
tools by server. MCP lists configured servers. **Authenticate** opens Pi's OAuth
sign-in for an eligible HTTP server and reports the result after Pi reconnects.

Opening the session list automatically connects running interactive Pi terminals in
this agent directory. After upgrading, run `/reload`
once in already-open terminals to load the extension. Select a terminal to see
its live Pi screen at the terminal's current dimensions. Browser and terminal
input share the same editor, menus and dialogs. A daemon session with no attached
interactive Pi terminal shows its read-only output.
On a connected interactive session, switch to **Conversation** for a scrollable
message history with expandable tool calls. The two views share the message
draft. **Settings → Appearance** sets the console theme to Light, Dark or System.
Closing the last console tab releases the web connections. The terminals and
their current work continue.

<a id="local-conversation-selection"></a>

To browse interactive MCP results in Conversation, install [pi-better-ui](../pi-better-ui/README.md)
in the same Pi and open the connected session from **Sessions**. When a live
selection is available, select **Choose here** to open it in this tab. Search,
sort, or inspect details locally, then choose a row and any fields. **Use selection**
adds the choice to the waiting tool result for your next question. It preserves
both drafts and leaves query or export for an explicit request. **Cancel** or
Escape returns without a selection or a new model request.

Only the claiming Conversation tab receives the projected rows. Switch back to
Terminal, close the tab, or press **R** in Pi to return control to Pi. If the
selection receipt is lost, check the conversation before trying again. The
terminal remains available when browser projection is too large or the installed
packages cannot agree on the protocol. Hosted sessions and history are read-only.
Existing MCP permissions still apply. Pi may save oversized source output in its
own temporary directory even though the browser selection itself stays in memory.

Each bundled module retains its package original and position. Edit its local
override, toggle inclusion, or use **Reset to original**. Turning a slot off
retains its override for the next time it is enabled.
User modules have separate names, text and order, including when a user module
shares a name with a bundled module. Enabled bundled modules render first.
Package updates retain the toggles and user text. Historical snapshots keep
their original rendering. The manager shows the scope of matching upstream
validation or says when evidence is missing.

Select a revision, edit the local composition and save a candidate. Review
the parent and active diffs before publishing. Manual publication and
rollback appear in activation history. Reload Pi to load the installed
revision. Off, saved-text and custom-file configurations retain their source.

To evaluate a complete session, run `/harness-settings prompt-task-capture <manifest.json>`
before the task. The manifest specifies the number of user turns, required
workspace files and expected final file contents. In **Replay → Evaluate
sessions**, review the recommended tasks from connected sessions and their
expectation sources. Each arm restores the starting Git checkout and working
files. A later user turn runs when the preceding reply matches the historical
one, or when the reviewed manifest explicitly lists that turn in
`independentTurns`. The report includes each file check and the reason for
any unscored session.

To compare a candidate on one response, capture it with `/harness-settings prompt-capture` or load
a reviewed suite with `/harness-settings prompt-import`. Open **Prompts → Manage prompts** in the owning Pi session and choose **Connect this Pi session** in the browser. The connection lasts until disconnect, reload or session
shutdown. Select a captured request or a suite and model
in **Replay** and choose the two saved revisions. Results and judgments stay in the agent directory and
can be reopened in the Web console. Promotion requires a reviewed result
for the displayed baseline and candidate.

Enable the modular instructions and reload Pi. For existing overrides, remove
`instructionsPrompt` and `instructionsFile` from the global Harness settings
before syncing. Use a streaming `openai-completions` model for response replay.

1. Run `/harness-settings prompt-capture`, then send the writing request you want to evaluate,
   for example "Unit checks passed and deployment verification is pending. Can we close delivery?"
2. Ask the agent to list modules, read `bundled:verification`, and use
   `prompt_edit` to create a `user:verification` module requiring the pending
   check in the first sentence. To replace a bundled rule, turn it off in the manager.
3. Ask it to run `prompt_replay` with the case and candidate IDs, inspect
   both new responses, and use `prompt_compare` to record the rubric and judgment.
4. Request `prompt_promote` for those revisions and the evaluation ID. Confirm
   the change in Pi. Use `/reload` to adopt it in the working session.
5. Request `prompt_rollback` with the current and former active IDs. Confirm
   and reload to use the previous rendering.

Capture holds one pre-answer provider payload in session memory until another
capture or reload. Replay sends two requests to the captured model endpoint.
A capture uses Pi's `before_provider_request` hook. Load the experiment extension
after any extension that rewrites the request body so capture sees those edits.
A requested tool ends that arm and is reported for turn replay. Comparisons
and revision history are saved under `<agent-dir>/harness-prompt-revisions`.
The offline walkthrough runs with `node --test packages/pi-better-harness/test/harness-instructions.test.mjs` from the repository root.

In **Experiments → Datasets**, discover behavior in scoped Pi history and save reviewed cases for Instruction or Supervisor Replay. The local Pi extension supports the same workflow from a conversation. [Discover and review cases](docs/case-discovery.md)

### Replay a turn or task

After `/harness-settings prompt-capture`, let the original turn finish. Ask for
`prompt_turn_replay` with the case ID, candidate ID and generation budget
(1 through 64 per arm). Each requested tool must match the next recorded
name and arguments. The result includes the assistant actions, returned tool
data and the first divergence, cancellation or budget stop.

For a multi-turn file task, run `/harness-settings prompt-task-capture task.json` from the Git
repository root before sending the first task input. For example:

```json
{
  "turns": 2,
  "required": ["notes.txt"],
  "omit": ["node_modules"],
  "checks": [{ "path": "notes.txt", "equals": "Ready for review.\n" }]
}
```

Capture records the starting commit and working files, including untracked
and uncommitted inputs. Use `omit` for paths outside the task. Send the
declared number of user turns and request `prompt_task_replay` with the same
arguments as turn replay. Each arm restores a private checkout, shares its
budget across the turns and reports its diff and file-equality checks.
The fixture supports whole-file `read` and `write` on restored regular files.
Other actions, including shell commands and external writes, stop that arm
with a trace. Reload or start another capture to release the saved checkpoint.

### Evaluate cases and propose edits

Run `prompt_evaluate` with a sample count (1 through 16) and an optional
candidate ID. The default suite pairs narrow status questions with a delivery
question that needs a qualification. Each case has expected behavior, a
counterexample and a case-insensitive required/forbidden phrase rubric.
The report includes every response and its score or reason it could not be scored.

After a response replay, `/harness-settings prompt-export path.json` opens its captured input
for review and redaction. Add the rubric and examples before saving the new
file. In another session, `/harness-settings prompt-import path.json` loads the reviewed suite.
An empty import argument restores the bundled cases.

To use evaluated cases for an edit, enable `/harness-settings prompt-learning on`. Ask the
agent to select two distinct baseline failures with the same failure category
and one passing counterexample. With `prompt_propose`, it supplies those IDs
and a user module edit. Inspect the before/after samples, then use
`prompt_judge_proposal` and `prompt_promote` or clear the pending proposal
with `/harness-settings prompt-learning discard`. Learning is disabled in a fresh session.

Run `node --test packages/pi-better-harness/test/prompt-experiments.test.mjs`
from the repository root for the offline turn, task and historical-case fixtures.

Next-prompt inference is deferred pending safe public auth/header resolution in
Pi's SDK. It is not loaded by the bundle, has no toggle or preference store in
this version, and makes no auxiliary model requests. The integration blocker is
[issue #426](https://github.com/1aboveio/pi-better-harness/issues/426).

The hub is TUI-only and is included by the installer. To load the settings extension directly from the checkout:

```sh
pi -e ./packages/pi-better-harness/extensions/settings/index.ts
```

### Autopilot

In fullscreen Pi, click **Ask me** or **Autopilot** in the Goal bar to choose who answers questions for this Goal. Choose before starting or change it while working or paused. The choice stays on this session branch through reloads. Use `/harness-settings` → **Autopilot** for session, workspace and global defaults. **Ask me** is the initial default. Older Shadow settings also resolve to **Ask me**.

Both modes let Goal continue automatically when work is ready. **Ask me** leaves questions to you. **Autopilot** can answer routine questions, but approvals always stay with you. Click the decision count to inspect answers. For manual continuation, use `/goal settings auto-continue off`. When a standalone Goal is idle, **Continue** requests one more turn. Use `/goal settings auto-continue on` to restore automatic continuation.

When Autopilot is On, User Proxy answers ordinary implementation questions within your existing instructions. It cannot grant permission. You can answer in the original dialog until it accepts a response. The question tool shows **Autopilot** when it answered for you. Expand the tool to see the question, recommendation, choice and reason.

A choice on the Goal bar takes priority over the session, workspace and all-session defaults. If another session changes a shared default, the bar refreshes when work starts or a question is checked. If Harness first sees a new opt-in as a question opens, you answer that question. Turning off inherited Autopilot also stops an unsent answer.

The session selection overrides **This workspace**, which overrides **All sessions** in the same Pi agent directory. Choose **Inherit** to clear a narrower override. Use **Decision preferences** to describe how to weigh trade-offs.

Autopilot uses two independently configurable roles. Neither can launch as a worker.

| Role | Default | Open in the Agent Catalog |
| --- | --- | --- |
| User Proxy answers routine questions | `openai/gpt-6.3-astra@low` | `/harness-settings agents show role.user-proxy` |
| Suggestion Reviewer evaluates a proposed follow-up | `openai/gpt-6-luna@low` | `/harness-settings agents show role.suggestion-reviewer` |

In `/harness-settings` → **Autopilot**, open **User Proxy model** or **Suggestion Reviewer model**. Select **Model** and **Effort** to use an available alternative. Changes apply to the current session branch. Press **Ctrl+S** to save a default. Existing overrides take precedence over the bundled choices. An unavailable preference follows the [catalog fallback rules](../pi-better-subagents/docs/agent-model-resolution.md#precedence). If no model resolves, you can still answer questions and use the original preview manually.

To see advice on a follow-up, enable **Prompts → Session recap** and **Autopilot → Review suggestions** in `/harness-settings`. Review is off by default and independent of automatic answers. The answering model still generates the suggestion. For an eligible preview, the reviewer receives the suggestion, bounded recent conversation text and decision preferences in a separate tool-free request. A wide enough editor shows **Recommended** or **Review first**. Tab inserts only the original suggestion. You choose whether to send it. Review never starts work or resumes a paused Goal.

Install `@juicesharp/rpiv-ask-user-question@2.16.0` separately in your Pi user profile. Autopilot listens to the existing `ask_user_question` dialog in native Pi TUI sessions with Embedded, Managed or Direct work providers. It needs neither Goal nor Supervisor. RPC dialogs, missing provider provenance, a paused Goal, a changed branch or settings, an unavailable model and invalid or late answers leave the decision with you.

Each eligible question makes one tool-free model request with the current task, options, scoped evidence and preferences. The role interprets ordinary engineering questions in that context. It can accept an explicit recommendation, choose another option, suggest a direction, request a specific check or leave the question open for you. Say “Ask me before choosing” to reserve a decision. Harness verifies owner and question identity and keeps detected credential material out of the role request and proxy review. When Pi records task completion, a new user instruction and the new task, Harness uses that boundary to scope prior evidence.

Proxy answers are advice within your existing instructions. Sandbox permissions and operation-specific approvals still require their usual authorization, and only the user can resume a paused Goal. Review the source, rationale and receipt in the terminal transcript or local Web Conversation view. [Offline replay guide](docs/user-proxy-replay.md)

### Agent Supervisor

Live Supervisor is off by default. Set `PI_BETTER_HARNESS_ENABLE_SUPERVISOR=1` before starting Pi, the Web Console and any Managed server. Restart already running processes with the same setting. To disable live Supervisor, unset the variable and restart those processes. Saved settings stay intact. Offline Supervisor Replay remains available.

```sh
export PI_BETTER_HARNESS_ENABLE_SUPERVISOR=1
PI_HARNESS_WEB_UI=1 pi-better-harness web
```

Open **Supervisor Settings** in the Web Console sidebar. First use starts Off in **All sessions** with no scenarios enabled. To try Supervisor on a running session, choose **Selected sessions**, check the session in the list, choose the scenarios and switch **Supervisor mode** on. The list shows live hosted sessions and local Pi terminals connected to the console for the current agent directory. Use **Refresh** to update the hosted session list.

Scope and scenario changes apply live. Uncheck a session to stop supervising it. An empty selection in **Selected sessions** enables no sessions. **All sessions** applies Supervisor directory-wide and keeps the saved session selection for when you switch back. Turning the mode off preserves the scope and scenario settings and invalidates in-flight diagnosis.

The page shows availability and the personal Catalog values for the `role.supervisor` model, reasoning effort and instructions. Save an override, choose **Inherit** for an individual model or effort, or restore the bundled defaults. Project and saved session overrides can affect the preferences used for a specific owner. Goal wake admission and watcher evidence are checked for the actual owner and operation when they are needed.

| Scenario | What the owner receives |
| --- | --- |
| CI observation recovery | A suggestion to resume observation of the original GitHub run when its local watcher exits and a fresh check confirms the run is active. Use `supervisor_consult` for the managed observer. |
| Diagnose stalled Goals | **Supervisor Events** records repeated reads, healthy waits, commit changes, selected tool outcomes and no-progress deadlines. **Supervisor Pending** holds any resulting steering draft for approval. |
| Review unverified blocker handoffs | **Supervisor Events** records selected terminal blocker reports on active Outcomes. A supported check appears in **Supervisor Pending** as a steering draft for the original owner. |
| Review unverified Outcome recovery | **Supervisor Events** shows whether successful local fixes leave the original Outcome unverified. When the session records an authorized verification step for the original operation, a draft can appear in **Supervisor Pending**. The original owner carries out the check. |
| Review Goal scope | A review of changed Todo steps against the latest user instruction and Goal. The owner chooses which steps to keep or prune. Use `supervisor_review` for an on-demand review. |
| Shared daemon fault diagnosis | A shared read-plane diagnosis with an owner-specific verification step when a runtime read fails and the daemon confirms degraded or rebuilding inventory. |
| Consolidate authorization requests | Owners in a trusted workspace can use `supervisor_request_decision` for the same proposal. **Supervisor Pending** shows the affected owners, trusted workspace, exact operation, host, resource, side effect and expiry. Execution still needs the permissions normally required by the tool. |
| Follow up on recovery commitments | Use `supervisor_followup` to record the action, expected verification and actual tool results. Open the owner's **Supervisor Events** in the Web Console to inspect progress and schedule a one-time reminder. |
| Review repeated merge-queue failures | Review drafts from qualifying `watch_delivery` evidence appear in **Supervisor Pending**. Use **Record verified PR progress** in the owner's **Supervisor Events** to attest evidence for the bound PR, full head SHA and Outcome criterion. |

Use **Event triggers** in Supervisor Settings to select the conditions and set the review cooldown. Commit changes are sampled at owner turn boundaries. The no-progress deadline uses the Goal stall interval while the owner is running. A registered healthy wait is always recorded as a Rule skip.

Harness also exposes an offline Supervisor adapter for paired Experiments. The Conservative, Balanced and Intensive `0.1` profiles are unvalidated hypotheses. Custom can capture the current settings or pin an advanced configuration. Profile replay is independent of the live master switch and session selection. [Offline replay integration](docs/supervisor-replay.md)

**Review unverified blocker handoffs** is opt-in. The initial scenario looks for an unsigned CLI result followed by a terminal handoff with an untested premise. It can suggest reading a repository Markdown file when the user has explicitly asked the owner to read that file and the read tool is available. Mandatory approvals, credential custody, user-only consent, access denial, approved delegation, active investigation and legitimate waits suppress steering. The classifier can skip an observation, and the configured Supervisor role can withhold a draft. The draft cites the observed unsigned context and offers a read-only check. Unknown capability stays unknown. A read or a different principal's result cannot establish the intended principal's export or write authority.

Edit, confirm or dismiss the draft in **Supervisor Pending**. Confirmation appends the approved advice to the original owner without starting a turn. Use the existing scoped authorization request for an operation that requires a human decision. **Supervisor Events** displays **Verified next step** when the original owner produces a successful read of the approved path after the delivery receipt in the same Outcome. An edit that names a single local Markdown read, such as `Read docs/replacement.md only.`, changes the verification target. Edits with ambiguous or additional actions leave progress unverified. Completing the original task or confirming a grant still needs separate evidence.

**Auto** uses a Pi classifier configured as `provider/model` and falls back to Rule checks when the classifier is unavailable or fails. **Decision** records classification failures. **Rule** makes no classifier requests. Pi resolves the model and its credentials from the owning session’s registry. Availability can differ across owners. The selected classifier receives the bounded trigger description and timing. A classifier Skip completes the gate without opening a diagnosis or steering review.

Use **Supervisor Events** to filter by workspace, session, trigger and gate result. Expand an event to see its actual source, fallback reason, recorded circuit state and supporting evidence, request a scoped review or report a missed trigger. Confirmation queues the exact approved text for the owning session. The recipient receipt appears after Pi persists the message, and a change to the Outcome or stall evidence can retire the queued delivery before it sends.

## When To Use

Use the installer when you want every core extension with standalone package identities. Install an individual package instead when you only need the sandbox, subagents, shell task supervision, synchronous SSH, goal tracking, or model routing. Goal & Todo is available through Harness.

## Compatibility

| Requirement | Support |
|-------------|---------|
| Pi | 1.0.0 or later |
| Recommended install | `npx pi-better-harness install` |
| Managed Subagents and Background Tasks | macOS and Linux on x64 or arm64. Windows x64 support starts with Harness 0.64.0 for tasks that can run without kernel sandboxing. [Windows Server 2022 acceptance (#917)](https://github.com/1aboveio/pi-better-harness/issues/917) |
| Write sandbox on macOS | Seatbelt (`sandbox-exec`), ships with the OS |
| Write sandbox on Linux | Bubblewrap — install `bubblewrap` |
| Linked-worktree project context | A Pi host that applies `systemPromptOptions` after `before_agent_start` (Pi 1.x); older hosts keep the loaded prompt |
| Pi host and development runtime | Node.js 22.19.0 or newer, matching Pi |

## Update Or Remove

For an installer-managed setup, run `npx pi-better-harness@latest install` to update Harness, Server and both task clients together. Add `--local` for a project install. For a direct bundle install, run `pi update npm:pi-better-harness`.

Remove every standalone package:

```sh
npx pi-better-harness uninstall
```

Add `--local` to remove them from project-local settings. This also removes the filtered Harness registration in that scope.

## More Detail

- Repository: https://github.com/1aboveio/pi-better-harness
- Detailed notes: https://github.com/1aboveio/pi-better-harness/blob/main/packages/pi-better-harness/docs/usage.md
- License: MITNC-1.0. See `LICENSE` in the npm package.
