# Pi Better Harness

See what [Pi](https://pi.dev) is working on and keep using the prompt while tests run or a second Pi reviews your code.

<p align="center">
  <picture>
    <source media="(prefers-reduced-motion: reduce)" srcset="docs/images/package-gallery/todo-harness-poster.webp">
    <img src="docs/images/package-gallery/todo-harness.webp" width="560" alt="Pi takes a prompt, tracks two steps in a live Todo, runs the tests, and folds eight tool calls when it finishes.">
  </picture>
</p>

<details>
<summary>Play the Todo demo with controls · 18s</summary>

https://github.com/user-attachments/assets/3a6efa3d-4918-4e32-8cff-597bcff6fb7e

[MP4 file](docs/images/package-gallery/todo-harness.mp4)

</details>

<a name="watch-native-pi-and-harness-side-by-side"></a>

## Core features

The three recordings below follow the same CSV exporter project. In each, native Pi is on the left and Pi Better Harness is on the right.

### Todo and tool call folding

A live checklist shows which step Pi is on. Watch it advance from 0/2 to 2/2 as Pi inspects the exporter and runs its tests. With `/tool-output minimal`, the eight tool calls fold into one line when Pi finishes.

<details>
<summary>Compare with native Pi · 18s</summary>

<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="docs/images/package-gallery/compare/todo-poster.webp">
  <img src="docs/images/package-gallery/compare/todo-preview.webp" width="1280" alt="Native Pi tracks two steps in chat. Harness checks off both steps and folds the eight tool calls.">
</picture>

<details>
<summary>Play in 1080p with controls</summary>

https://github.com/user-attachments/assets/daf84108-38c7-4402-81f2-7a563221036f

[MP4 file](docs/images/package-gallery/compare/todo.mp4)

</details>

</details>

### Subagents

Send a code review to a second Pi. The main session returns to the prompt while the reviewer checks how the exporter handles commas. Its findings come back to the same conversation.

<details>
<summary>Compare with native Pi · 21s</summary>

<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="docs/images/package-gallery/compare/subagent-poster.webp">
  <img src="docs/images/package-gallery/compare/subagent-preview.webp" width="1280" alt="Native Pi waits for its reviewer. The Harness prompt is available while reviewer-1 works, then the review arrives.">
</picture>

<details>
<summary>Play in 1080p with controls</summary>

https://github.com/user-attachments/assets/c00b4ac0-9070-4831-b3de-b22c1b626bba

[MP4 file](docs/images/package-gallery/compare/subagent.mp4)

</details>

</details>

### Background tasks

Ask Pi a question while `npm test` runs. The task row shows how long the tests have been running, and Pi reports all three passed when they finish. An active Goal can use that result to check its acceptance criteria.

<details>
<summary>Compare with native Pi · 37s</summary>

<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="docs/images/package-gallery/compare/background-task-poster.webp">
  <img src="docs/images/package-gallery/compare/background-task-preview.webp" width="1280" alt="Both sessions answer a question during npm test. Harness shows the job timer and delivers the test result.">
</picture>

<details>
<summary>Play in 1080p with controls</summary>

https://github.com/user-attachments/assets/44f54db3-6573-4859-8c30-ee8573c3d6a8

[MP4 file](docs/images/package-gallery/compare/background-task.mp4)

</details>

</details>

<a name="try-it"></a>

## Installation

With Pi installed, run these commands in your project.

```sh
npx pi-better-harness install
pi
```

In a project with tests, try this prompt.

```text
Run npm test in the background. Tell me when it starts so I can ask a question.
```

[Installation options](packages/pi-better-harness/docs/usage.md#install) · [Todo setup](packages/pi-better-harness/docs/usage.md#outcome--todo)

## Resources

- [Compare Pi extensions](docs/extension-comparison.md) by task tracking, background jobs, goal continuation, and code review.
- [Feature index for agents](llms.txt) lists the packages, tools, and slash commands for each task.
- [Recording notes and session excerpts](docs/native-pi-comparison.md) explain how we ran each comparison.
- [Development](docs/development-and-release.md#development) · [Architecture decisions](docs/adr/README.md) · [License](LICENSE)

<!-- Document new features in the owning package and link them from llms.txt so this page stays a quick first run. -->
