<h1 align="center"><a href="https://github.com/1aboveio/pi-better-harness"><picture><source media="(prefers-color-scheme: light)" srcset="https://cdn.jsdelivr.net/gh/1aboveio/pi-better-harness@main/docs/images/brand/logo-on-charcoal.webp"><img src="https://cdn.jsdelivr.net/gh/1aboveio/pi-better-harness@main/docs/images/brand/logo.png" alt="GitHub repository" width="32" height="32" align="absmiddle"></picture></a> Pi Better Harness</h1>

[![npm version](https://img.shields.io/npm/v/pi-better-harness?logo=npm&logoColor=white&color=0969b5)](https://www.npmjs.com/package/pi-better-harness)<br>
[![Monthly npm downloads](https://img.shields.io/npm/dm/pi-better-harness?color=21783b)](https://www.npmjs.com/package/pi-better-harness)<br>
[![License: MITNC-1.0](https://img.shields.io/badge/License-MITNC--1.0-007677)](https://raw.githubusercontent.com/the-shop/mitnc/main/LICENSE)<br>
[![Latest CI run on main](https://img.shields.io/github/actions/workflow/status/1aboveio/pi-better-harness/ci.yml?branch=main&label=CI&logo=github)](https://github.com/1aboveio/pi-better-harness/actions/workflows/ci.yml?query=branch%3Amain)<br>
[![Required Node.js version](https://img.shields.io/node/v/pi-better-harness?logo=nodedotjs&logoColor=white&color=21783b)](https://github.com/1aboveio/pi-better-harness/blob/main/packages/pi-better-harness/package.json)<br>
[![macOS and Linux on x64 or arm64, Windows on x64](https://cdn.jsdelivr.net/gh/1aboveio/pi-better-harness@main/docs/images/readme/platforms-stacked.svg)](https://github.com/1aboveio/pi-better-harness/blob/main/packages/pi-better-harness/README.md#compatibility)

<p align="center"><strong>Make <a href="https://pi.dev">Pi</a> a reliable coding agent.</strong> Track progress in Todo and keep using the prompt while tests run or a subagent reviews your code.</p>

<p align="center">
  <strong><a href="https://1aboveio.github.io/pi-better-harness/demo/">Try the interactive demo</a></strong> ·
  <a href="https://cdn.jsdelivr.net/gh/1aboveio/pi-better-harness@readme-media-v1/csv-release-check.mp4">Watch in HD (MP4, 31s)</a>
</p>

<p align="center">
  <a href="https://1aboveio.github.io/pi-better-harness/demo/">
    <img src="https://1aboveio.github.io/pi-better-harness/demo/tour-v1.webp" width="896" alt="Pi Better Harness reviews a PR, fixes a failing CSV test and compares two reviews. Open the interactive demo.">
  </a>
</p>

<a name="try-it"></a><a name="install-the-whole-harness"></a>

## Installation

Harness requires Pi 1.0.0 or later and Node.js 22.19.0 or later. The official Pi installer can install Node.js when needed.

With [Pi](https://pi.dev) installed, choose either method and run it from your project. The Pi Package Catalog command installs Harness as one bundle.

```sh
pi install npm:pi-better-harness
```

Use the Harness installer to register its component extensions as separate Pi packages.

```sh
npx pi-better-harness install
```

Windows x64 supports managed tasks that can run without kernel sandboxing.

### Quick Start

Start `pi`. In a project with an npm test script, try this prompt.

> Run `npm test` in the background. Tell me when it starts so I can ask a question, then report whether it passed when it finishes.

For a longer task, save a Goal with acceptance criteria and start it with `/goal resume`. Pi can check the completed work against those criteria and show progress in Todo.

[More installation options](https://github.com/1aboveio/pi-better-harness/blob/main/packages/pi-better-harness/docs/usage.md#install) · [Settings](https://github.com/1aboveio/pi-better-harness/blob/main/packages/pi-better-harness/README.md#harness-settings) · [Platform support](https://github.com/1aboveio/pi-better-harness/blob/main/packages/pi-better-harness/README.md#compatibility)

Join the [Agentier Discord community](https://agentier.app/community) for help with Pi Better Harness, feature discussions, and workflow examples. Report bugs in [GitHub Issues](https://github.com/1aboveio/pi-better-harness/issues).

<a name="watch-native-pi-and-harness-side-by-side"></a><a name="core-features"></a>

## Features

Each recording uses the same CSV exporter project. **Native Pi** is on the left and **Pi Better Harness** is on the right.

### Todo and tool call folding

Watch the checklist go from **0/2 to 2/2** as Pi inspects the exporter and runs its tests. When Pi finishes, Harness folds the eight tool calls into one line by default.

[Watch the Todo comparison · MP4, 18s](https://cdn.jsdelivr.net/gh/1aboveio/pi-better-harness@readme-media-v1/compare/todo.mp4)

[![Play the side-by-side comparison of Native Pi and Harness running the exporter tests.](https://cdn.jsdelivr.net/gh/1aboveio/pi-better-harness@main/docs/images/package-gallery/compare/todo-play.webp "Play the Todo comparison (18s)")](https://cdn.jsdelivr.net/gh/1aboveio/pi-better-harness@readme-media-v1/compare/todo.mp4)

[Todo setup](https://github.com/1aboveio/pi-better-harness/blob/main/packages/pi-better-harness/docs/usage.md#goal--todo) · [Tool output settings](https://github.com/1aboveio/pi-better-harness/blob/main/packages/pi-better-harness/README.md#minimal-tool-output)

### Subagents

Ask a second Pi to review how the exporter handles commas. **The main prompt is ready** while the reviewer works. Its findings come back to the same conversation.

[Watch the subagent comparison · MP4, 21s](https://cdn.jsdelivr.net/gh/1aboveio/pi-better-harness@readme-media-v1/compare/subagent.mp4)

[![Play the comparison showing a second Pi reviewing the exporter while the main prompt stays available.](https://cdn.jsdelivr.net/gh/1aboveio/pi-better-harness@main/docs/images/package-gallery/compare/subagent-play.webp "Play the subagent comparison (21s)")](https://cdn.jsdelivr.net/gh/1aboveio/pi-better-harness@readme-media-v1/compare/subagent.mp4)

[Subagent tools](https://github.com/1aboveio/pi-better-harness/blob/main/packages/pi-better-subagents/docs/usage.md#tools)

### Background tasks

Ask Pi a question while `npm test` runs. The task row shows elapsed time, and **Pi reports the result** when all three tests pass. An active Goal can check that result against its acceptance criteria.

[Watch the background task comparison · MP4, 37s](https://cdn.jsdelivr.net/gh/1aboveio/pi-better-harness@readme-media-v1/compare/background-task.mp4)

[![Play the comparison showing the exporter tests running in the background while the conversation continues.](https://cdn.jsdelivr.net/gh/1aboveio/pi-better-harness@main/docs/images/package-gallery/compare/background-task-play.webp "Play the background task comparison (37s)")](https://cdn.jsdelivr.net/gh/1aboveio/pi-better-harness@readme-media-v1/compare/background-task.mp4)

[Background task tools](https://github.com/1aboveio/pi-better-harness/blob/main/packages/pi-better-background-tasks/docs/usage.md#tools) · [Completion callbacks](https://github.com/1aboveio/pi-better-harness/blob/main/packages/pi-better-background-tasks/docs/usage.md#completion-callbacks)

## Feature Reference

| Icon | Feature and behavior |
| :---: | --- |
| [![Background tasks](https://cdn.jsdelivr.net/gh/1aboveio/pi-better-harness@c432f23d19d0f8dc97c99258f24e1be2d36f739c/docs/images/readme/background-tasks.svg)][tasks] | **[Background tasks][tasks]**<br> Run a build or test with `bg_task_spawn` and keep using the prompt. Pi receives a completion notice and can inspect the task's status and logs after `/reload`. |
| [![Subagents](https://cdn.jsdelivr.net/gh/1aboveio/pi-better-harness@c432f23d19d0f8dc97c99258f24e1be2d36f739c/docs/images/readme/subagents.svg)][subagents] | **[Subagents][subagents]**<br> Delegate a review or run several workers in parallel. The parent can read each worker's findings with `subagent_result` and continue the same worker conversation for a follow-up. |
| [![Goal & Todo](https://cdn.jsdelivr.net/gh/1aboveio/pi-better-harness@c432f23d19d0f8dc97c99258f24e1be2d36f739c/docs/images/readme/goal-todo.svg)][goal] | **[Goal & Todo][goal]**<br> The checklist survives reload and context compaction. An active Goal can resume when background work finishes. To mark it complete, the agent must close open Todo items and provide evidence for each recorded acceptance criterion. |
| [![Sandbox](https://cdn.jsdelivr.net/gh/1aboveio/pi-better-harness@c432f23d19d0f8dc97c99258f24e1be2d36f739c/docs/images/readme/sandbox.svg)][sandbox] | **[Sandbox][sandbox]**<br> Opt in to separate file and network permissions for the main session, subagents, and local background tasks on supported platforms. For example, give a reviewer read-only project access while the main session edits. |
| [![Prompt Manager](https://cdn.jsdelivr.net/gh/1aboveio/pi-better-harness@c432f23d19d0f8dc97c99258f24e1be2d36f739c/docs/images/readme/prompt-manager.svg)][prompts] | **[Prompt Manager][prompts]**<br> Edit and version Harness instructions in the Web console. Replay a captured request against two revisions and review the results before promoting a change. |
| [![Visual task tracking](https://cdn.jsdelivr.net/gh/1aboveio/pi-better-harness@c432f23d19d0f8dc97c99258f24e1be2d36f739c/docs/images/readme/visual.svg)][tracking] | **[Visual task tracking][tracking]**<br> Tree view groups background jobs under the agent that launched them, with status and logs for each job. In the transcript, consecutive tool calls fold into one row. Press Ctrl+O to inspect the original output. |
| [![OpenAI Optimization](https://cdn.jsdelivr.net/gh/1aboveio/pi-better-harness@c432f23d19d0f8dc97c99258f24e1be2d36f739c/docs/images/readme/openai.svg)][openai] | **[OpenAI Optimization][openai]**<br> On supported OpenAI and Codex Responses routes, native compaction saves a context window Pi can reuse after restart. Separately, you can enable [official Codex instruction templates](https://github.com/1aboveio/pi-better-harness/blob/main/packages/pi-better-harness/README.md#official-codex-model-prompts) for matching models. |
| [![SSH](https://cdn.jsdelivr.net/gh/1aboveio/pi-better-harness@c432f23d19d0f8dc97c99258f24e1be2d36f739c/docs/images/readme/ssh.svg)][ssh] | **[SSH][ssh]**<br> Run a short command with `remote_bash` over a reusable SSH connection. For a long remote job, use `bg_task_spawn` with the `ssh` parameter so Pi can keep working and check the result later. |

[tasks]: https://github.com/1aboveio/pi-better-harness/blob/main/packages/pi-better-background-tasks/docs/usage.md#tools
[subagents]: https://github.com/1aboveio/pi-better-harness/blob/main/packages/pi-better-subagents/docs/usage.md#tools
[goal]: https://github.com/1aboveio/pi-better-harness/blob/main/packages/pi-better-goal/README.md#goal--todo-in-harness
[sandbox]: https://github.com/1aboveio/pi-better-harness/blob/main/packages/pi-better-sandbox/README.md
[prompts]: https://github.com/1aboveio/pi-better-harness/blob/main/packages/pi-better-harness/README.md#try-a-prompt-edit
[tracking]: https://github.com/1aboveio/pi-better-harness/blob/main/packages/pi-better-harness/README.md#harness-settings
[openai]: https://github.com/1aboveio/pi-better-harness/blob/main/packages/pi-better-harness/README.md#openai-native-compaction
[ssh]: https://github.com/1aboveio/pi-better-harness/blob/main/packages/pi-better-ssh/README.md#choose-the-right-tool

[Full tool and command index](https://github.com/1aboveio/pi-better-harness/blob/main/llms.txt) · [Compare Pi extensions by task](https://github.com/1aboveio/pi-better-harness/blob/main/docs/extension-comparison.md)

## Resources

- **Compare** · [Pi extensions](https://github.com/1aboveio/pi-better-harness/blob/main/docs/extension-comparison.md) · [Recording notes and session excerpts](https://github.com/1aboveio/pi-better-harness/blob/main/docs/native-pi-comparison.md)
- **For agents** · [Tools and slash commands by package](https://github.com/1aboveio/pi-better-harness/blob/main/llms.txt)
- **Development** · [Build and release](https://github.com/1aboveio/pi-better-harness/blob/main/docs/development-and-release.md#development) · [Architecture decisions](https://github.com/1aboveio/pi-better-harness/blob/main/docs/adr/README.md)

<!-- Document new features in the owning package and link them from llms.txt so this page stays a quick first run. -->

## License

[MIT + NO CLAUDE License (MITNC-1.0)](https://github.com/1aboveio/pi-better-harness/blob/main/LICENSE) © 2026 1aboveio. Each npm package includes the full terms in `LICENSE`. Third-party components retain their original licenses.
