# Request an independent code review in a Pi subagent

Delegate a focused review with `subagent_spawn` when you need a second Pi conversation to inspect code while your foreground session stays available. Give the reviewer the paths and intended behavior it needs. Decide what to change after you inspect its findings.

## Install and scope the reviewer

Install the extension and start Pi in the workspace to review. The [Pi Better Harness bundle](../../packages/pi-better-harness/docs/usage.md#install) already includes Subagents. The reviewer needs access to a configured Pi model.

```sh
pi install npm:pi-better-subagents
```

For an explicit review request, the example works with **Manual** delegation. Set it with `/subagents mode manual` for the current session if you want Pi to delegate only when asked or required by a workflow. `tools: "read"` limits the reviewer to file reads through Pi's tool interface. OS confinement is a separate option in [Subagents sandbox settings](../../packages/pi-better-subagents/docs/usage.md#write-sandbox).

## Try a read-only review

In a scratch directory, create a helper whose implementation omits leading-space handling. Open Pi in that directory.

```sh
printf '%s\n' 'export const trimLabel = (label) => label.trimEnd();' > label.mjs
```

Ask Pi to launch a separate reviewer with `subagent_spawn`. The agent passes these tool arguments in Pi.

```json
{
  "name": "label review",
  "prompt": "Review label.mjs. trimLabel must remove leading and trailing whitespace. Report any mismatch with a line reference and an example input and output. Read the file and leave it unchanged.",
  "tools": "read",
  "callback": true
}
```

1. Save the returned run ID. While the reviewer works, use the foreground to draft test cases without editing `label.mjs`. Keeping the file stable makes it clear which code the reviewer inspected.
2. After the completion notice, ask the foreground to fetch `subagent_result` for that run ID. Check for the expected finding at `label.mjs:1`: `"  report  "` becomes `"  report"`, leaving leading whitespace.
3. Verify the finding independently with `node --input-type=module -e 'import { trimLabel } from "./label.mjs"; console.log(JSON.stringify(trimLabel("  report  ")));'`. A launch ID only confirms the review started. If the worker fails or the answer omits a needed check, treat that check as unverified.

The example is a static review. A reviewer restricted to `read` cannot run a test command. For a review needing executable checks, choose a tool set and sandbox policy appropriate to the workspace. For work that already depends on a fixed revision, give the reviewer that revision and use a separate checkout or keep the reviewed files stable.

See [delegation and result tools](../../packages/pi-better-subagents/docs/usage.md#tools), [tool allowlists](../../packages/pi-better-subagents/docs/usage.md#tool-scoping-allowlist), and [the recorded review comparison](../native-pi-comparison.md#subagent).
