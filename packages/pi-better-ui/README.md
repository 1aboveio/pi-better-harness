# pi-better-ui

Browse the tools an MCP service advertises or compare rows from a permitted read in Pi. Confirm a tool or a row and optional fields, then continue typing in the original editor.

## Install and try it

Use Pi 1.0.0 or later. Install the package with `pi install npm:pi-better-ui`. To try the current checkout, run `pi install /absolute/path/to/packages/pi-better-ui`.

Keep the existing business package, skill and MCP configuration. Enable Pi's built-in MCP and Codemode extensions for that source. If you use an explicit tool allowlist, include `codemode`, `ui_capabilities`, `ui_bind`, `ui_render` and the exact permitted MCP tools.

Use `/ui-gen` or `/skill:ui-gen` with your question. These replace `/skill:gen-ui`. For example, with a service named `inventory`:

```text
/ui-gen What types of data does inventory MCP offer?
/ui-gen Show the inventory datasets I can access and let me choose one.
```

The first question opens a searchable list of registered tools and descriptions. The agent can group them by topic. Browsing this list makes no business query. Choosing a tool passes its name to the next question without executing it.

The second question uses the service's normal access checks. If its catalog is empty, denied or unavailable, the agent can show the advertised tools with that status. An empty catalog alone says nothing about permissions. Tool descriptions do not establish access to the underlying data. Without a UI request, simple factual questions can use text.

Type in Search. Enter or Tab moves to the rows. Use the arrows to move and Space to select. Tab and Shift+Tab cycle through Search, rows, sort, details, fields and confirmation. In sort, move between columns and press Enter to toggle direction. Details expands with Enter and scrolls with the arrows. In fields, use arrows to inspect the available IDs and Space to toggle one. Use Ctrl+U in Search to clear it. Enter in **Use selection** submits once. Esc cancels. The extension honors Pi's select movement, confirm, cancel and Tab bindings as alternatives to the displayed defaults.

Each submission puts only the row ID and checked field IDs in the tool result. The user supplies the next question and decides whether to request a query or export. Esc preserves the draft and previous submissions. Print, JSON and RPC return a bounded text preview and let the assistant finish its response. The [optional in-process handoff](PROTOCOL.md) serves compatible local Conversation presenters.

With pi-better-harness 0.85.3 or later installed in the same Pi, opt into the [local web console](https://github.com/1aboveio/pi-better-harness/blob/main/packages/pi-better-harness/README.md#local-conversation-selection) and use **Choose here** in Conversation to take over the pending selection. Pi remains the selection owner. Press **R** in Pi to reclaim it or **Esc** to cancel it. Plain Pi continues to provide the keyboard view without Harness.

## Data and permissions

The snapshot is a copy of one explicitly bound MCP result after Pi's tool-result hooks. The UI does not call the source. Source reads still pass through Pi and the business plugin's authorization. Only the latest valid binding is kept, up to 1 MiB of JSON. Each view can show up to 2,000 rows and 12 columns. Rows are selected by unique strings or safe integers. Views without a stable key are read-only.

Switching sessions or branches, compacting, reloading, changing the known source authority or losing the source tool invalidates the snapshot. Pi may be unable to detect silent server-side revocations or tenant changes. Use the business flow for sources that require a fresh authorization check for every display. Each later operation needs its normal authorization.

Keep credentials and sensitive values out of view definitions, IDs and field options. Use only safe IDs the user can review. The extension keeps raw rows in memory and never recovers them from history or disk. Pi itself may save oversized MCP text to a local temporary file, and an agent can deliberately emit text from a source. This flow cannot guarantee zero writes or prevent an agent from explicitly returning source values. `pi remove` with the same install source followed by a restart removes the extension and skill. Existing selections remain in session history.

## Reproduce with synthetic sources

From the repository root after `npm ci`, run the focused tests and the installed acceptance test on macOS or Linux. Use Python 3.12 or later and set `--pi` to the desired Pi CLI.

```sh
npm test -w pi-better-ui
npm run typecheck -w pi-better-ui
python3 packages/pi-better-ui/test/installed.py --pi "$PWD/node_modules/.bin/pi"
```

The installed test packs the workspace, installs the extracted package through Pi's package manager into an empty profile, and loads the shipped skill. It uses a deterministic provider and two local MCP fixtures. `--evidence /absolute/new/output/path` retains synthetic transcripts, terminal output, call counts and declarations. The optional `live`, `live-capabilities`, `live-catalog-empty`, `live-catalog-denied` and `live-catalog-unavailable` cases exercise the installed skill with an OpenAI Responses-compatible endpoint selected through `OPENAI_BASE_URL`, `OPENAI_API_KEY` and optional `UI_TEST_MODEL`. They send synthetic fixture data only. Run them with a provider authorized for that test.
