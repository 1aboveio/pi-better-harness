# Pi Better Harness

Give [Pi](https://pi.dev) a live checklist and keep coding while it reviews a change or runs your tests. The results come back to the same conversation.

[Quick start](#try-it) · [Compare Pi extensions](docs/extension-comparison.md) · [Feature index for agents](llms.txt)

## Watch native Pi and Harness side by side

Each preview shows the Harness controls. Open the full recording to see the same prompt in native Pi on the left and Harness on the right.

### Todo and tool call folding

Native Pi lists the two steps in chat. Harness checks them off as they finish, then folds eight tool calls into a single line.

<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="docs/images/package-gallery/compare/todo-preview.png">
  <img src="docs/images/package-gallery/compare/todo-preview.gif" width="720" alt="The Todo advances from 0/2 to 2/2 as Pi inspects the CSV exporter and runs its tests.">
</picture>

<details>
<summary>Watch the full Todo comparison · 18s</summary>

https://github.com/user-attachments/assets/daf84108-38c7-4402-81f2-7a563221036f

[MP4 file](docs/images/package-gallery/compare/todo.mp4)

</details>

### Subagents

The native session waits for a second Pi to finish a code review. With Harness, the prompt is ready while `reviewer-1` works. Its findings arrive in the same chat.

<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="docs/images/package-gallery/compare/subagent-preview.png">
  <img src="docs/images/package-gallery/compare/subagent-preview.gif" width="720" alt="The main session is idle while reviewer-1 works, then the reviewer is marked complete.">
</picture>

<details>
<summary>Watch the full subagent comparison · 21s</summary>

https://github.com/user-attachments/assets/c00b4ac0-9070-4831-b3de-b22c1b626bba

[MP4 file](docs/images/package-gallery/compare/subagent.mp4)

</details>

### Background tasks

Both sessions answer a question while `npm test` runs. Harness also shows the job’s elapsed time and reports that all three tests passed without a follow-up prompt.

<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="docs/images/package-gallery/compare/background-task-preview.png">
  <img src="docs/images/package-gallery/compare/background-task-preview.gif" width="720" alt="The npm test background job stays running as its elapsed time ticks up from zero.">
</picture>

<details>
<summary>Watch the full background task comparison · 37s</summary>

https://github.com/user-attachments/assets/44f54db3-6573-4859-8c30-ee8573c3d6a8

[MP4 file](docs/images/package-gallery/compare/background-task.mp4)

</details>

[Recording setup and session excerpts](docs/native-pi-comparison.md)

## Try it

With Pi installed, run these commands in your terminal.

```sh
npx pi-better-harness install
pi
```

Enable **Outcome & Todo hooks** in `/harness-settings` so Pi can update the checklist. In a project with tests, give it a Goal that can check the results when the job finishes.

```text
/goal Check this change. Track the steps in a Todo, run the tests in the background, and report any failures.
```

[Installation options](packages/pi-better-harness/docs/usage.md#install) · [Development](docs/development-and-release.md#development) · [Architecture decisions](docs/adr/README.md) · [License](LICENSE)

<!-- Document new features in the owning package and link them from llms.txt so this page stays a quick first run. -->
