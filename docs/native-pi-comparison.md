# Native Pi vs. Pi Better Harness

Each side-by-side comparison shows native Pi on the left and Pi Better Harness on the right. Both received the same prompt and worked on copies of the same CSV exporter.

<a name="todo"></a><a name="tool-call-folding"></a>

## Todo and tool call folding

> Inspect the CSV exporter and run its tests now. Track both steps as you work.

| Native Pi | Pi Better Harness |
| --- | --- |
| Pi tracked the two steps in numbered chat messages. The file reads and `npm test` output stayed in separate blocks above the final answer. | The checklist advanced from 0/2 to 1/2 to 2/2. The eight calls folded into one `▸ 8 tool calls` row when Pi finished. The completed checklist stayed visible. |

[<img src="images/package-gallery/compare/todo-preview.png" width="600" alt="A live Todo marks the exporter tests as active.">](../README.md#todo-and-tool-call-folding)

[▶ Watch Todo and tool call folding (18s)](../README.md#todo-and-tool-call-folding) · [MP4](images/package-gallery/compare/todo.mp4)

[Walk through a Goal with acceptance criteria](guides/finish-coding-tasks-with-acceptance-criteria.md).

## Subagent

> Ask a second Pi to review how the CSV exporter handles commas.

| Native Pi | Pi Better Harness |
| --- | --- |
| Pi launched a second Pi with `pi -p` and read-only tools. The foreground shell waited 11.7 seconds for the child to print its review. The parent then summarized the findings. | `subagent_spawn` launched `reviewer-1`. The navigator showed the parent idle while the reviewer worked. When the review finished, the parent received a completion notice and used `subagent_result` to read the findings. |

Both reviewers found that the helper quotes fields containing commas. The native child did a static review. The Harness reviewer also ran the three existing tests and five extra checks. The Harness parent’s first lookup failed, then succeeded when it retried with the worker ID.

[<img src="images/package-gallery/compare/subagent-preview.png" width="600" alt="The main session is idle while reviewer-1 works.">](../README.md#subagents)

[▶ Watch the subagent comparison (21s)](../README.md#subagents) · [MP4](images/package-gallery/compare/subagent.mp4)

[Try a read-only review in a subagent](guides/request-an-independent-code-review.md).

## Background task

> Start npm test in the background. Tell me when it starts so I can ask a question.

We asked **“Which command is running?”** while the tests were running. Both sessions answered before their test process exited.

| Native Pi | Pi Better Harness |
| --- | --- |
| Pi detached `npm test` with `nohup`, returned its PID and saved its output to a file. For the follow-up, Pi checked the PID with `ps` and identified the command. We then asked it to read the test result from the log. | `bg_task_spawn` started `npm test`. The task row showed its status and elapsed time while Pi answered. On completion, the parent received a notice, checked the status and log, and reported all three tests passed. |

The middle of the comparison plays at **2×** on both sides. The Harness counter held at 28s while the foreground was idle, then showed 36s when the job finished. That change is visible in the terminal capture.

[<img src="images/package-gallery/compare/background-task-preview.png" width="600" alt="The npm test process is running in the task navigator.">](../README.md#background-tasks)

[▶ Watch the background task comparison (37s)](../README.md#background-tasks) · [MP4](images/package-gallery/compare/background-task.mp4)

[Run a background test and inspect its result](guides/run-builds-and-tests-in-the-background.md).

## How we recorded it

All six interactive sessions used Pi 1.7.0 and the same parent model, `openai/gpt-6.2-sol`. Each model chose its own tools. Native Pi ran with extension discovery, MCP, skills, and project instructions disabled. The Harness sessions used the compact tool display from Pi Better Harness 0.63.4 and loaded the component for each task as needed. For the delegated review, the native child inherited the parent’s model and the Harness reviewer role selected `openai/gpt-6-astra`.

The three 1080p60 comparisons replay the captured terminal screens in Pi’s built-in dark theme, including Pi’s own `Working` spinner. We shortened waits to line up the actions. In the background scenario, each of the three test cases waited 12 seconds so there was time to ask a question.

[Read excerpts from all six sessions](images/package-gallery/compare/session-excerpts.txt) · [Native Pi CLI](https://github.com/earendil-works/pi/blob/fb0fe823539f6d04850f6e34748c01f01f212e1f/packages/coding-agent/README.md) · [Todo setup](../packages/pi-better-harness/docs/usage.md#goal--todo) · [Tool output settings](../packages/pi-better-harness/README.md#minimal-tool-output) · [Subagent tools](../packages/pi-better-subagents/docs/usage.md#tools) · [Background completion](../packages/pi-better-background-tasks/docs/usage.md#completion-callbacks)

## CSV release check

The homepage follows one prompt in Pi 1.7.0 with Harness 0.65.2. The Todo checklist tracks a CSV quoting review and a test run. In **Tree** view, the background `npm test` appears under `main`, alongside a separate row for the reviewer. All three tests pass, and the reviewer finds a missing case for fields containing line breaks.

Around 0:11, the task tree shows the reviewer and the background test running together. Playback speeds up during the waits and slows for the final report. To use the same layout, open `/harness-settings` and choose **Display → Navigator layout → Tree**.

https://github.com/user-attachments/assets/471dac81-d94e-4088-8738-e98c2dd5d682

[Download the 1080p MP4 · 31s](images/package-gallery/csv-release-check.mp4)

## Standalone Todo demo

This earlier demo shows the Harness side of the Todo comparison at 1.5× speed.

https://github.com/user-attachments/assets/3fa7f73e-262c-4e1e-95af-4fb507dbae96

[MP4 · 12s](images/package-gallery/todo-harness.mp4)
