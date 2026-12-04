<h1 align="center"><picture><source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/1aboveio/pi-better-harness/main/docs/images/brand/logo-on-charcoal.webp"><img src="https://raw.githubusercontent.com/1aboveio/pi-better-harness/main/docs/images/brand/logo.png" alt="" width="34" height="34" align="absmiddle"></picture> Pi Better Harness</h1>

<p align="center">Track each step in <a href="https://pi.dev">Pi</a> and keep using the prompt while tests run or a second Pi reviews your code.</p>

[<picture><source media="(prefers-reduced-motion: no-preference)" srcset="https://raw.githubusercontent.com/1aboveio/pi-better-harness/main/docs/images/package-gallery/csv-release-check.webp">![Play the Pi Better Harness terminal demo](https://raw.githubusercontent.com/1aboveio/pi-better-harness/main/docs/images/package-gallery/csv-release-check-poster.webp)</picture>](https://cdn.jsdelivr.net/gh/1aboveio/pi-better-harness@56098e09/docs/images/package-gallery/csv-release-check.mp4)

<div align="right">

[![macOS and Linux on x64 or arm64, Windows on x64](https://raw.githubusercontent.com/1aboveio/pi-better-harness/c432f23d19d0f8dc97c99258f24e1be2d36f739c/docs/images/readme/platforms.svg)](https://github.com/1aboveio/pi-better-harness/blob/main/packages/pi-better-harness/README.md#compatibility)

</div>

<a name="try-it"></a><a name="install-the-whole-harness"></a>

## Installation

With Pi installed, run these commands in your project.

```sh
npx pi-better-harness install
pi
```

Windows x64 supports managed tasks that can run without kernel sandboxing.

In a project with tests, try this prompt.

> Run npm test in the background. Tell me when it starts so I can ask a question.

[More installation options](https://github.com/1aboveio/pi-better-harness/blob/main/packages/pi-better-harness/docs/usage.md#install) · [Settings](https://github.com/1aboveio/pi-better-harness/blob/main/packages/pi-better-harness/README.md#harness-settings) · [Platform support](https://github.com/1aboveio/pi-better-harness/blob/main/packages/pi-better-harness/README.md#compatibility)

<a name="watch-native-pi-and-harness-side-by-side"></a><a name="core-features"></a>

## Features

Each recording uses the same CSV exporter project. **Native Pi** is on the left and **Pi Better Harness** is on the right.

### Todo and tool call folding

Watch the checklist go from **0/2 to 2/2** as Pi inspects the exporter and runs its tests. When Pi finishes, Harness folds the eight tool calls into one line by default.

[![Play the Todo and tool call folding comparison](https://raw.githubusercontent.com/1aboveio/pi-better-harness/main/docs/images/package-gallery/compare/todo-preview.webp)](https://cdn.jsdelivr.net/gh/1aboveio/pi-better-harness@56098e09/docs/images/package-gallery/compare/todo.mp4)

[Todo setup](https://github.com/1aboveio/pi-better-harness/blob/main/packages/pi-better-harness/docs/usage.md#goal--todo) · [Tool output settings](https://github.com/1aboveio/pi-better-harness/blob/main/packages/pi-better-harness/README.md#minimal-tool-output) · [MP4 · 18s](https://cdn.jsdelivr.net/gh/1aboveio/pi-better-harness@56098e09/docs/images/package-gallery/compare/todo.mp4)

### Subagents

Ask a second Pi to review how the exporter handles commas. **The main prompt is ready** while the reviewer works. Its findings come back to the same conversation.

[![Play the subagent review comparison](https://raw.githubusercontent.com/1aboveio/pi-better-harness/main/docs/images/package-gallery/compare/subagent-preview.webp)](https://cdn.jsdelivr.net/gh/1aboveio/pi-better-harness@56098e09/docs/images/package-gallery/compare/subagent.mp4)

[Subagent tools](https://github.com/1aboveio/pi-better-harness/blob/main/packages/pi-better-subagents/docs/usage.md#tools) · [MP4 · 21s](https://cdn.jsdelivr.net/gh/1aboveio/pi-better-harness@56098e09/docs/images/package-gallery/compare/subagent.mp4)

### Background tasks

Ask Pi a question while `npm test` runs. The task row shows elapsed time, and **Pi reports the result** when all three tests pass. An active Goal can check that result against its acceptance criteria.

[![Play the background task comparison](https://raw.githubusercontent.com/1aboveio/pi-better-harness/main/docs/images/package-gallery/compare/background-task-preview.webp)](https://cdn.jsdelivr.net/gh/1aboveio/pi-better-harness@56098e09/docs/images/package-gallery/compare/background-task.mp4)

[Background task tools](https://github.com/1aboveio/pi-better-harness/blob/main/packages/pi-better-background-tasks/docs/usage.md#tools) · [Completion callbacks](https://github.com/1aboveio/pi-better-harness/blob/main/packages/pi-better-background-tasks/docs/usage.md#completion-callbacks) · [MP4 · 37s](https://cdn.jsdelivr.net/gh/1aboveio/pi-better-harness@56098e09/docs/images/package-gallery/compare/background-task.mp4)

## Feature Reference

| Icon | Feature and behavior |
| :---: | --- |
| ![](https://raw.githubusercontent.com/1aboveio/pi-better-harness/c432f23d19d0f8dc97c99258f24e1be2d36f739c/docs/images/readme/background-tasks.svg) | **[Background tasks](https://github.com/1aboveio/pi-better-harness/blob/main/packages/pi-better-background-tasks/docs/usage.md#tools)**<br> Run a build or test with `bg_task_spawn` and keep using the prompt. Pi receives a completion notice and can inspect the task's status and logs after `/reload`. |
| ![](https://raw.githubusercontent.com/1aboveio/pi-better-harness/c432f23d19d0f8dc97c99258f24e1be2d36f739c/docs/images/readme/subagents.svg) | **[Subagents](https://github.com/1aboveio/pi-better-harness/blob/main/packages/pi-better-subagents/docs/usage.md#tools)**<br> Delegate a review or run several workers in parallel. The parent can read each worker's findings with `subagent_result` and continue the same worker conversation for a follow-up. |
| ![](https://raw.githubusercontent.com/1aboveio/pi-better-harness/c432f23d19d0f8dc97c99258f24e1be2d36f739c/docs/images/readme/goal-todo.svg) | **[Goal & Todo](https://github.com/1aboveio/pi-better-harness/blob/main/packages/pi-better-goal/README.md#goal--todo-in-harness)**<br> The checklist survives reload and context compaction. An active Goal can resume when background work finishes. To mark it complete, the agent must close open Todo items and provide evidence for each recorded acceptance criterion. |
| ![](https://raw.githubusercontent.com/1aboveio/pi-better-harness/c432f23d19d0f8dc97c99258f24e1be2d36f739c/docs/images/readme/sandbox.svg) | **[Sandbox](https://github.com/1aboveio/pi-better-harness/blob/main/packages/pi-better-sandbox/README.md)**<br> Set file and network permissions separately for the main session, subagents, and local background tasks. For example, give a reviewer read-only project access while the main session edits. Each profile starts off in fresh settings. |
| ![](https://raw.githubusercontent.com/1aboveio/pi-better-harness/c432f23d19d0f8dc97c99258f24e1be2d36f739c/docs/images/readme/prompt-manager.svg) | **[Prompt Manager](https://github.com/1aboveio/pi-better-harness/blob/main/packages/pi-better-harness/README.md#try-a-prompt-edit)**<br> Edit and version Harness instructions in the Web console. Replay a captured request against two revisions and review the results before promoting a change. |
| ![](https://raw.githubusercontent.com/1aboveio/pi-better-harness/c432f23d19d0f8dc97c99258f24e1be2d36f739c/docs/images/readme/visual.svg) | **[Visual task tracking](https://github.com/1aboveio/pi-better-harness/blob/main/packages/pi-better-harness/README.md#harness-settings)**<br> Tree view groups background jobs under the agent that launched them, with status and logs for each job. In the transcript, consecutive tool calls fold into one row. Press Ctrl+O to inspect the original output. |
| ![](https://raw.githubusercontent.com/1aboveio/pi-better-harness/c432f23d19d0f8dc97c99258f24e1be2d36f739c/docs/images/readme/openai.svg) | **[OpenAI Optimization](https://github.com/1aboveio/pi-better-harness/blob/main/packages/pi-better-harness/README.md#openai-native-compaction)**<br> On supported OpenAI and Codex Responses routes, native compaction saves a context window Pi can reuse after restart. Separately, you can enable [official Codex instruction templates](https://github.com/1aboveio/pi-better-harness/blob/main/packages/pi-better-harness/README.md#official-codex-model-prompts) for matching models. |
| ![](https://raw.githubusercontent.com/1aboveio/pi-better-harness/c432f23d19d0f8dc97c99258f24e1be2d36f739c/docs/images/readme/ssh.svg) | **[SSH](https://github.com/1aboveio/pi-better-harness/blob/main/packages/pi-better-ssh/README.md#choose-the-right-tool)**<br> Run a short command with `remote_bash` over a reusable SSH connection. For a long remote job, use `bg_task_spawn` with the `ssh` parameter so Pi can keep working and check the result later. |

[Full tool and command index](https://github.com/1aboveio/pi-better-harness/blob/main/llms.txt) · [Compare Pi extensions by task](https://github.com/1aboveio/pi-better-harness/blob/main/docs/extension-comparison.md)

## Resources

- **Compare** · [Pi extensions](https://github.com/1aboveio/pi-better-harness/blob/main/docs/extension-comparison.md) · [Recording notes and session excerpts](https://github.com/1aboveio/pi-better-harness/blob/main/docs/native-pi-comparison.md)
- **For agents** · [Tools and slash commands by package](https://github.com/1aboveio/pi-better-harness/blob/main/llms.txt)
- **Development** · [Build and release](https://github.com/1aboveio/pi-better-harness/blob/main/docs/development-and-release.md#development) · [Architecture decisions](https://github.com/1aboveio/pi-better-harness/blob/main/docs/adr/README.md) · [License](https://github.com/1aboveio/pi-better-harness/blob/main/LICENSE)

<!-- Document new features in the owning package and link them from llms.txt so this page stays a quick first run. -->
