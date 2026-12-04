<h1 align="center"><picture><source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/1aboveio/pi-better-harness/main/docs/images/brand/logo-on-charcoal.webp"><img src="https://raw.githubusercontent.com/1aboveio/pi-better-harness/main/docs/images/brand/logo.png" alt="" width="34" height="34" align="absmiddle"></picture> Pi Better Harness</h1>

<p align="center">Track each step in <a href="https://pi.dev">Pi</a> and keep using the prompt while tests run or a second Pi reviews your code.</p>

<p align="center">
  <a href="https://github.com/1aboveio/pi-better-harness#features">Features</a> ·
  <strong><a href="https://github.com/1aboveio/pi-better-harness#installation">Install</a></strong> ·
  <a href="https://github.com/1aboveio/pi-better-harness/blob/main/docs/extension-comparison.md" title="Compare Pi extensions">Compare</a> ·
  <a href="https://github.com/1aboveio/pi-better-harness/blob/main/llms.txt" title="Feature index for agents">For agents</a>
</p>

<p align="center">
  <a href="https://github.com/1aboveio/pi-better-harness/blob/main/docs/native-pi-comparison.md#csv-release-check">
    <picture>
      <source media="(prefers-reduced-motion: reduce)" srcset="https://raw.githubusercontent.com/1aboveio/pi-better-harness/main/docs/images/package-gallery/csv-release-check-poster.webp">
      <img src="https://raw.githubusercontent.com/1aboveio/pi-better-harness/main/docs/images/package-gallery/csv-release-check.webp" width="1000" alt="Watch Pi track two todos. Tree view shows npm test under the main agent while a subagent reviews CSV quoting.">
    </picture>
  </a>
</p>

<a name="watch-native-pi-and-harness-side-by-side"></a><a name="core-features"></a>

## Features

Each recording uses the same CSV exporter project. **Native Pi** is on the left and **Pi Better Harness** is on the right.

### Todo and tool call folding

Watch the checklist go from **0/2 to 2/2** as Pi inspects the exporter and runs its tests. When Pi finishes, Harness folds the eight tool calls into one line by default.

https://github.com/user-attachments/assets/daf84108-38c7-4402-81f2-7a563221036f

[Todo setup](https://github.com/1aboveio/pi-better-harness/blob/main/packages/pi-better-harness/docs/usage.md#goal--todo) · [Tool output settings](https://github.com/1aboveio/pi-better-harness/blob/main/packages/pi-better-harness/README.md#minimal-tool-output) · [MP4 · 18s](https://github.com/1aboveio/pi-better-harness/blob/main/docs/images/package-gallery/compare/todo.mp4)

### Subagents

Ask a second Pi to review how the exporter handles commas. **The main prompt is ready** while the reviewer works. Its findings come back to the same conversation.

https://github.com/user-attachments/assets/c00b4ac0-9070-4831-b3de-b22c1b626bba

[Subagent tools](https://github.com/1aboveio/pi-better-harness/blob/main/packages/pi-better-subagents/docs/usage.md#tools) · [MP4 · 21s](https://github.com/1aboveio/pi-better-harness/blob/main/docs/images/package-gallery/compare/subagent.mp4)

### Background tasks

Ask Pi a question while `npm test` runs. The task row shows elapsed time, and **Pi reports the result** when all three tests pass. An active Goal can check that result against its acceptance criteria.

https://github.com/user-attachments/assets/44f54db3-6573-4859-8c30-ee8573c3d6a8

[Background task tools](https://github.com/1aboveio/pi-better-harness/blob/main/packages/pi-better-background-tasks/docs/usage.md#tools) · [Completion callbacks](https://github.com/1aboveio/pi-better-harness/blob/main/packages/pi-better-background-tasks/docs/usage.md#completion-callbacks) · [MP4 · 37s](https://github.com/1aboveio/pi-better-harness/blob/main/docs/images/package-gallery/compare/background-task.mp4)

<a name="try-it"></a><a name="install-the-whole-harness"></a>

## Installation

With Pi installed, run these commands in your project.

```sh
npx pi-better-harness install
pi
```

In a project with tests, try this prompt.

> Run npm test in the background. Tell me when it starts so I can ask a question.

[More installation options](https://github.com/1aboveio/pi-better-harness/blob/main/packages/pi-better-harness/docs/usage.md#install) · [Settings](https://github.com/1aboveio/pi-better-harness/blob/main/packages/pi-better-harness/README.md#harness-settings) · [Platform support](https://github.com/1aboveio/pi-better-harness/blob/main/packages/pi-better-harness/README.md#compatibility)

## Resources

- **Compare** · [Pi extensions](https://github.com/1aboveio/pi-better-harness/blob/main/docs/extension-comparison.md) · [Recording notes and session excerpts](https://github.com/1aboveio/pi-better-harness/blob/main/docs/native-pi-comparison.md)
- **For agents** · [Tools and slash commands by package](https://github.com/1aboveio/pi-better-harness/blob/main/llms.txt)
- **Development** · [Build and release](https://github.com/1aboveio/pi-better-harness/blob/main/docs/development-and-release.md#development) · [Architecture decisions](https://github.com/1aboveio/pi-better-harness/blob/main/docs/adr/README.md) · [License](https://github.com/1aboveio/pi-better-harness/blob/main/LICENSE)

<!-- Document new features in the owning package and link them from llms.txt so this page stays a quick first run. -->
