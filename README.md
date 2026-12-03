# Pi Better Harness

Pi Better Harness adds a live checklist, delegated reviews, and background jobs to the [Pi coding agent](https://pi.dev). An active Goal can pick up a finished job and check its result against your acceptance criteria.

## Watch native Pi and Harness side by side

Each recording starts with the same prompt in native Pi on the left and Pi Better Harness on the right.

### Todo and tool call folding

The checklist advances from 0/2 to 2/2. When Pi finishes, eight tool calls fold into one line. [MP4 · 18s](docs/images/package-gallery/compare/todo.mp4)

https://github.com/user-attachments/assets/daf84108-38c7-4402-81f2-7a563221036f

### Subagents

The main session returns to the prompt while a second Pi reviews the code. Its findings arrive in the same conversation. [MP4 · 21s](docs/images/package-gallery/compare/subagent.mp4)

https://github.com/user-attachments/assets/c00b4ac0-9070-4831-b3de-b22c1b626bba

### Background tasks

Ask Pi a question while tests run. The task row shows elapsed time, and Pi reports the result when the job finishes. [MP4 · 37s](docs/images/package-gallery/compare/background-task.mp4)

https://github.com/user-attachments/assets/44f54db3-6573-4859-8c30-ee8573c3d6a8

[Comparison notes and session excerpts](docs/native-pi-comparison.md)

## Try it

With Pi installed, run this in your terminal.

```sh
npx pi-better-harness install
pi
```

To let Pi update the checklist, turn on **Outcome & Todo hooks** in `/harness-settings`. Then try this in a project with tests.

```text
/goal Make a Todo for verifying this change. Run the tests in the background and check the results.
```

For a project-local install, a single component, or uninstall instructions, see the [installation guide](packages/pi-better-harness/docs/usage.md#install).

## Find a feature

- [Feature index for agents](llms.txt) — find packages, tools, slash commands, and their usage guides by task.
- [Compare Pi extensions](docs/extension-comparison.md) — compare visual task lists, background jobs, goal continuation, and delegated reviews.
- [Development and release](docs/development-and-release.md#development) · [Architecture decisions](docs/adr/README.md) · [License](LICENSE)

<!-- Document new features in the owning package and link them from llms.txt so this page stays a quick first run. -->
