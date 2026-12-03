# Pi Better Harness

Give [Pi](https://pi.dev) a live checklist and keep coding while it reviews a change or runs your tests. The results come back to the same conversation.

[Quick start](#try-it) · [Compare Pi extensions](docs/extension-comparison.md) · [Feature index for agents](llms.txt)

## Watch native Pi and Harness side by side

Each preview plays the same recording as the 1080p player below it, from prompt to result. Native Pi is on the left and Harness is on the right.

### Todo and tool call folding

Native Pi lists the two steps in chat. Harness checks them off as they finish, then folds eight tool calls into a single line.

<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="docs/images/package-gallery/compare/todo-poster.webp">
  <img src="docs/images/package-gallery/compare/todo-preview.webp" width="1280" alt="Native Pi tracks two steps in chat. Harness checks off both steps and folds the eight tool calls.">
</picture>

<details>
<summary>Play the Todo comparison in 1080p · 18s</summary>

https://github.com/user-attachments/assets/daf84108-38c7-4402-81f2-7a563221036f

[MP4 file](docs/images/package-gallery/compare/todo.mp4)

</details>

### Subagents

The native session waits for a second Pi to finish a code review. With Harness, the prompt is ready while `reviewer-1` works. Its findings arrive in the same chat.

<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="docs/images/package-gallery/compare/subagent-poster.webp">
  <img src="docs/images/package-gallery/compare/subagent-preview.webp" width="1280" alt="Native Pi waits for its reviewer. The Harness prompt is available while reviewer-1 works, then the review arrives.">
</picture>

<details>
<summary>Play the subagent comparison in 1080p · 21s</summary>

https://github.com/user-attachments/assets/c00b4ac0-9070-4831-b3de-b22c1b626bba

[MP4 file](docs/images/package-gallery/compare/subagent.mp4)

</details>

### Background tasks

Both sessions answer a question while `npm test` runs. Harness also shows the job’s elapsed time and reports that all three tests passed without a follow-up prompt.

<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="docs/images/package-gallery/compare/background-task-poster.webp">
  <img src="docs/images/package-gallery/compare/background-task-preview.webp" width="1280" alt="Both sessions answer a question during npm test. Harness shows the job timer and delivers the test result.">
</picture>

<details>
<summary>Play the background task comparison in 1080p · 37s</summary>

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
