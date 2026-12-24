# Interactive answers in standalone Pi and the local Conversation view

**Status** Accepted for [#1335](https://github.com/1aboveio/pi-better-harness/issues/1335). The first release includes both renderers. The [design and acceptance cases](../design/pi-better-ui.md) distinguish terminal experiments from implementation work.

Someone browsing available sources needs a different view from someone comparing the same sources for a specific question. The agent chooses a declarative view from the existing domain skill and MCP result. Adding a provider requires no adapter, display manifest or change to either plugin.

## Pi owns the result and the choice

`pi-better-ui` ships a general UI skill, two tools, a native terminal renderer and a text fallback. It runs without Harness, React or a daemon. Business tools retain their credentials, authorization and execution responsibilities under [ADR 0027](0027-sandbox-tools-and-permissions.md).

1. Inside Codemode, `ui_bind` reserves a session-local reference for one named MCP read. Only the matching successful result after Pi's tool hooks may populate it. Discard the binding if the parent fails or the match is ambiguous. Keep the bounded snapshot in memory and invalidate it on session or branch changes. Never recover rows from history or temporary files.
2. The agent calls `ui_render` alone at the top level with the reference and display fields. Each renderer searches, filters and redraws prepared data locally. Both preserve focus and selection by stable key. Neither can execute callbacks supplied by the data.
3. Each open view accepts at most one explicit submission. Pi checks the current view, source, selected IDs and fields, then returns a compact tool result for the user's next question. Cancel returns no action. Both paths preserve drafts and end the tool batch without requesting another model turn. Neither starts a query or export. Noninteractive clients receive a text fallback so the assistant can finish its response.

Passing rows as nested arguments would expose them to Pi's call records or previews. A nested result also cannot reliably end the outer Codemode turn. Separating the calls costs a model request to open the view but keeps repeated interaction local. Pi itself may still save long MCP output to temporary files.

## The browser can take over one view

Harness supplies shadcn/ui components in the existing local Conversation page. It uses the authenticated local WebSocket connections and the optional `pi-ui/1` protocol. This avoids a second web service and keeps browser dependencies out of the standalone package. The two renderers must agree on the view and selection contract.

Only an explicit request from a compatible local Conversation page can claim the view. Bind the claim to the actual terminal and viewer connections, the view and its current epoch. Two terminals can share a session file. A session ID alone cannot identify the recipient. Send only the permitted projection to the claimant, outside transcript frames. Return the answer to the waiting Pi tool. Ordinary chat `send` would create a new user message.

Revoking a claim or losing the connection invalidates its epoch and returns any unfinished interaction to the terminal. Never automatically resubmit after a lost acknowledgement. Keep the terminal usable when the browser is absent or incompatible. Hosted observation and archived conversations stay read-only under [ADR 0023](0023-unified-server-runtime.md).

Under [ADR 0032](0032-runtime-performance-design.md), target availability notices to compatible subscribers of the affected terminal and deliver the projection once to the claimant. Increasing unrelated sessions from 1 to 16 must add no source reads, history scans, process starts or new view deliveries for a single change.