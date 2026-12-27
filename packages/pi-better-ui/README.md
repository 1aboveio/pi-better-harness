# pi-better-ui

Compare public results in a filterable local browser page, browse the tools an MCP service advertises, or choose rows and fields from a permitted read in Pi.

## Install and try it

Use Pi 1.0.0 or later. Install the package with `pi install npm:pi-better-ui`. To try the current checkout, run `pi install /absolute/path/to/packages/pi-better-ui`.

### Optional local result page

Try this in interactive Pi with `/ui-gen`, `/skill:ui-gen`, or by entering the same explicit request without a slash command:

```text
Show these public sample readings in a filterable browser table: North 12, South 19, West 15. Which is highest?
```

Pi gives the complete text answer and then shows **Open local result**. Click the link in a terminal that supports OSC 8 hyperlinks. You can keep using the terminal with the page open or closed. Filtering uses the table already delivered to that page. The optional page needs only `ui_render` on your Pi tool allowlist and works in standalone Pi or alongside Harness, with no MCP configuration required. Ordinary questions use the usual text flow.

For natural-language requests, the agent interprets the whole current turn and sends structured page intent with the tool call. Asking to translate an example or explain an existing interface keeps the answer in the terminal. Use either slash entry to load the skill directly.

The link is private to whoever has it on this machine. It expires 15 minutes after publication or when its Pi session is cleared. You can keep different results open or copy the same link into another tab. Each tab starts with its own filter and shows a short ID that also appears in Pi. Reloading starts a fresh tab without extending the result's expiry. Pi delivers the link in the terminal UI outside conversation history and keeps the result in memory. The browser receives public values only. Use the native flow for MCP data and selections.

Type in the filter to preview matching rows. Apply the filter or press Enter to select those rows for Pi. **Clear filter** selects the full public table. Pi's **Result target** status follows the most recent committed change. In the original terminal, use `/ui-ask current What stands out?` to ask about the target shown in the status. General questions go through normally.

- `/ui-ask R1.1 What stands out?` uses that tab for one question.
- `/ui-target R1.1` pins that tab for page-related questions. `/ui-target auto` resumes following browser selections.
- `/ui-compare R1.1 R2.1 How do they differ?` uses both named tabs.

Use the tab IDs shown in your own session. Pi preserves your draft during browser changes and asks you to confirm the intended scope if it changed while drafting or became unavailable. A page-related question receives the public title, column labels, row counts and up to three short rows per requested tab. Pi attaches that sample to the current request, outside the saved conversation.

**Explain visible rows** asks Pi the displayed question about the tab's current filtered rows. Pi answers in the terminal and beside that table. The action needs an idle Pi session and uses the public selection without tools. Changing the selection, reloading, or cancelling the page reply clears that reply from the page. When Pi presents a pending public row question, **Submit answer** completes the same selection that is available in the terminal. Apply filter changes before using either action.

Generated pages can let you select rows in the view and use these same Pi controls. To change a generated view, enter the requested change in **Change this view**, or use `/ui-update R1.1 Show a comparison by year` in Pi with your tab ID. A successful update replaces the view in that tab and carries over rows that still match. **Clear selection** returns to all public rows. To get a new link, explicitly request a new page with `/ui-gen`.

### Native browsing and selection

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

### Controlled local Iris source

A trusted extension can opt into `createIrisSource` from `src/iris-source.ts` and `registerIrisSummaryTool` from `src/iris-tool.ts`. Supply a fixed local CSV path, an authenticator that resolves the live credential to a subject, workspace and `summary` or `sample` permission, and the current authenticated credential for the Pi session. Pi admits `ui_iris_summary` through its normal Codemode tool selection. Its result contains the source ID, version, total and species counts. Keep credentials, paths and authority decisions in trusted code.

For local detail delivery, bind a single authenticated workspace, Pi session and instance/view/selection target with `source.bindTarget(binding, currentAccess, receive)`. The host constructs this binding from its validated route and supplies a fresh access snapshot at each check. After explicit user confirmation, call `select({ species, fields, limit })` with one species, one to three rows and the allowed fields `species`, `sepal_length_cm_rounded`, `petal_length_cm_rounded` and `sample_id`. Measurements are rounded to whole centimeters and sample IDs are random aliases. The reference expires after 60 seconds and belongs to that exact source version, target handle, subject and selection. Keep it in the trusted host.

Call `await handle.read(ref, signal)` to stage the projection privately, then `handle.deliver(ref, signal)` at the point of synchronous delivery to the receiver registered for that target. A successful delivery consumes the reference. Call `handle.revoke()` on disconnect, replacement, session end or a known authority change to close that target and discard staged data. Use a fresh binding when a target or its authority is established again. Consumers keep the synchronous receiver on the authorized local route and must discard already delivered data when their route loses authority. The adapter has one in-flight read and one expiring reference per binding. It exposes no detail tool or browser endpoint.

To reproduce the authenticated run, use Python 3.12 or later and the public `iris.csv` at seaborn-data commit `71e2436a092d714350de0fc409ca8a8714e7e78f`. Use the source URL below or an identical local copy. SHA-256 is `9cc1c345c71bcc9b486b74cbf6063fa66f4bb5e0f603a4b3c3471ec2e5e8e355`. The installed test creates two fresh in-memory test credentials for the same isolated workspace, assigns sample access to A and summary access to B, and uses an independent CSV reader to check 150 records with 50 of each species. Temporary profiles, sessions and local model transport are cleaned up at exit. Delete any CSV copy you made when finished. An optional `--evidence` directory retains redacted decisions and counts for these cases. [Pinned Iris CSV](https://raw.githubusercontent.com/mwaskom/seaborn-data/71e2436a092d714350de0fc409ca8a8714e7e78f/iris.csv)

```sh
UI_IRIS_CSV=/absolute/path/to/iris.csv python3 packages/pi-better-ui/test/installed.py \
  --pi "$PWD/node_modules/.bin/pi" iris-admission iris-denied iris
```

The default installed suite runs `iris-admission` and `iris-denied` without a CSV. The opt-in `iris` case uses the pinned file and observes Pi's serialized model requests on a loopback test endpoint.

For a fixed browser table, use `irisResult(source, ctx.cwd, sessionId, currentCredential)` from `src/iris-result.ts` in an explicit trusted Pi command. Display the returned summary in Pi and publish the prepared result with `publishControlledResult`. A summary-only account gets the totals. A sample-authorized account can request the displayed virginica scope of three rows and three fields. The request requires confirmation in Pi and goes back to the initiating tab. Live grants and checkout-scoped credentials stay in the source adapter.

`linkedResult(source, sessionId)` from `src/linked-result.ts` prepares a fixed page for a trusted read-only issue adapter. The adapter supplies the registered authority, a live grant with its revision, and bounded paginated queries for issues, statuses, and blocking links. The page reads only after **Refresh data** and confirmation in Pi. Review the frame shape and revocation requirements before connecting another consumer. [Controlled Data binding](PROTOCOL.md#controlled-data-binding)

For the real CSV browser journey, set `UI_IRIS_CSV` to the pinned file and run `packages/pi-better-harness/test/interactive-selection.browser.py` with `--case result-data-iris`, a fresh `--evidence` directory and the local Chromium executable. The default browser suite exercises `result-data-graph` using a scoped local issue fixture.

## Reproduce with synthetic sources

From the repository root after `npm ci`, run the focused tests and the installed acceptance test on macOS or Linux. Use Python 3.12 or later and set `--pi` to the desired Pi CLI.

```sh
npm test -w pi-better-ui
npm run typecheck -w pi-better-ui
python3 packages/pi-better-ui/test/installed.py --pi "$PWD/node_modules/.bin/pi"
```

The installed test packs the workspace, installs the extracted package through Pi's package manager into an empty profile, and loads the shipped skill. It uses a deterministic provider and two local MCP fixtures. `--evidence /absolute/new/output/path` retains synthetic transcripts, terminal output, call counts and declarations. The optional `live`, `live-capabilities`, `live-catalog-empty`, `live-catalog-denied` and `live-catalog-unavailable` cases exercise the installed skill with an OpenAI Responses-compatible endpoint selected through `OPENAI_BASE_URL`, `OPENAI_API_KEY` and optional `UI_TEST_MODEL`. They send synthetic fixture data only. Run them with a provider authorized for that test.
