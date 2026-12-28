# pi-ui/1 in-process contract

This interface connects the waiting native Pi tool to an optional presenter running in the **same Pi instance**. The presenter owns browser and terminal authentication, routing, compatible subscriptions and transport for this interface.

The optional result page uses a singleton top-level `ui_render` call with `intent: "result-page"`, `title`, and `publicTable`. The current agent supplies the structured intent only when the current user explicitly requests interactive output. The host binds the admitted call to the current user message and session and validates the public table separately. Missing intent, stale or superseded calls, and interrupted turns cannot publish. Natural-language interpretation grants no data or tool authority. Both slash entries load the real skill and use the same call contract.

The optional page publishes after the final text answer. A call with `publicQuestion` displays the full question in Pi and offers the link while the original task is waiting for a selection. Session cleanup and `pi-ui/1:invalidate` revoke all optional result links. See the [fixed result page contract](#fixed-result-page) for credentials and per-result and per-tab lifecycles.

Generated pages use the same current-turn `intent: "result-page"` on an admitted `ui_render` call, with `title` and `jsx` and optional `publicTable` or `actions: ["reset"]`. The compiler runs after admission. Pi rechecks that admission after compilation, then publishes only after the complete text answer. Each authenticated tab starts an isolated Worker after the ready event. The public table can supply data and a local fallback. Generated views expose local interactions only. See [the isolated runtime contract](JSX-RUNTIME.md).

## Discovery and teardown

Subscribe to `pi-ui/1:register` and `pi-ui/1:unregister` on `pi.events`, then emit `pi-ui/1:discover` with `undefined`. The extension also announces on interactive `session_start`. Every announcement for a session has the same `{ version: "pi-ui/1", handle }` identity. Deduplicate by handle. Retire it when the matching `unregister` arrives. Ignore other versions. The events carry only the version and interface handle.

## Handle

All calls are synchronous. A route is a private nonempty string of up to 128 characters that the presenter creates when a validated, subscribed local connection explicitly requests the view. Associate the route with the actual viewer connection and terminal instance. Do not accept it from the browser or expose it in browser messages.

```ts
type Key = string | number;
type Availability = { version: "pi-ui/1"; view: string; status: "available" | "claimed" } | null;
type Refusal = { ok: false; reason: string };
type Ok = { ok: true };
type Present = {
  version: "pi-ui/1";
  view: string;
  epoch: string;
  title: string;
  source: string;
  readAt: string;
  columns: { field: string; label: string }[];
  details: string[];
  selectable: boolean;
  rows: { key?: Key; cells: string[]; details: string[]; fields: string[] }[];
  initial: {
    query: string;
    focused?: Key;
    selected?: Key;
    fields: string[];
    sort?: { column: number; descending: boolean };
    expanded?: Key;
  };
};
type Answer =
  | { view: string; epoch: string; action: "cancel" }
  | { view: string; epoch: string; action: "continue"; ids: [Key]; fields: string[] };
interface Handle {
  current(): Availability;
  subscribe(listener: (value: Availability) => void): () => void;
  claim(view: string, route: string): (Ok & { present: Present }) | Refusal;
  answer(route: string, input: Answer): Ok | Refusal;
  release(view: string, epoch: string, route: string): boolean;
}
```

- `current()` returns the immediate availability. `subscribe` reports transitions and returns an idempotent unsubscribe. It sends no initial value. `null` withdraws the view. Announcements and subscriptions contain no rows, user search text, or draft. Notifications can fire synchronously during a handle call.
- `claim` atomically claims the given available view and returns the authorized projection once. Send it only to the requesting connection. Cells and detail values align by index with `columns` and `details`. The optional row key preserves its JSON type. The fields array contains the available field IDs for that row. Apply the initial state in the presenter and keep later edits local. Render these strings as text. The projection is already narrowed by `includeKeys` and has no reference or tool arguments.
- `answer` validates the active route, view, epoch, snapshot authority, exact action fields, typed ID and allowed field IDs. The presenter enables confirmation only when the current selection is visible. A successful result closes the Pi view before returning. Its tool result becomes selection context for the next question. A refusal leaves the view available to correct when the claim is still current. Stale or repeated answers are refused. Send and interpret the receipt on the original route, even though availability may have withdrawn synchronously. A lost receipt must not trigger a resend.
- `release` is for disconnect, navigation or failed presentation. It revokes only the matching claim, restores native interaction and discards unsubmitted browser changes. Terminal R reclaims the view and Esc closes it while the browser owns it. A new claim always receives a new epoch.
- Pi limits the UTF-8 JSON projection to 512 KiB. Browser transport must check the size of its complete framed message and release on oversize or send failure. Validate incoming answer frames against 16 KiB before forwarding. Pi also bounds the resulting selection.

Trusted authority adapters may emit `pi-ui/1:invalidate` with `undefined` on a known permission, account or scope change. It drops pending and ready snapshots and cancels any active view. This event is local to the Pi instance and must never be exposed as a browser operation. The instance also clears state on Pi session, tree and compaction lifecycle events.

## Fixed result page

One session owns a lazy `127.0.0.1` listener. A publication has its own snapshot and private link, valid for 15 minutes from publication. The terminal write attaches the link credential to the URL fragment. Opening the link posts that credential as a bearer to `/result/<resultId>/instances`. A successful response starts a fresh tab with an independent instance ID, credential, and versions, plus the public table and remaining publication lifetime. A copy or refresh starts another tab without extending that deadline. `R1` identifies a result and `R1.2` identifies one tab in Pi and in the browser. Result numbers advance across listener replacement in the same Pi session. These labels carry no authority.

The tab credential authorizes the instance's HTTP selection and close routes. It also authenticates the loopback WebSocket upgrade for `/result/<resultId>/instances/<instanceId>/events` via the second subprotocol offer `tab.<credential>`. The server accepts the exact local Host and browser Origin and selects only `pi-result-v1`. The socket is server-to-browser and emits `ready` and `selection` frames with the instance's versions. A selection is committed by posting the current view, selection and connection versions plus the sorted positions of visible rows. `null` means the full public table. Raw filter input stays in the document. Equivalent selections produce no event. The browser keeps one mutation in flight and can replace its unsent selection with the latest one.

An in-process observer can subscribe to `pi-ui/result:selection` for committed `{ target, label, rows }` from the owning extension. The target carries `resultId`, `instanceId`, `viewVersion`, `selectionVersion` and `connectionVersion`. Keep it with the owning `ResultServer` when capturing work. `currentTarget(target)` rechecks the publication and exact live tab versions before delivery. The result contains row positions in that public view. Source authorization remains the responsibility of the trusted source adapter. Opening, reconnecting and focusing a page emit no selection event. A transport reconnect within the 15-second grace period restores the filter for the committed selection and advances the connection version so old work stays invalid. Edits that did not commit are discarded on reconnect. A graceful close or reload releases only the old instance. Unopened or disconnected instances expire after their grace period.

Trusted in-process sources can emit `pi-ui/result:invalidate` with exactly `{ resultId }` to revoke a known publication, or omit the scope when it cannot be established. Unscoped or malformed invalidation clears all optional publications and pending work. Revoked tabs lose their credentials and receive a close on their own connection. Session, tree and compaction cleanup withdraw the session's results. The listener closes when the last publication is removed.

Each session can retain 16 publications and 32 tab instances. Of those instances, at most 17 can reserve a Worker for generated views. A 6,144 MiB session reservation budget also accounts for retained payloads, fixed tables, bound data, Workers and replacement overlap. An authenticated open beyond a limit returns `429` with `{ limit: "tabs" | "workers" | "memory" }`. The browser shows how to recover before reloading. Pi displays the publication-limit or memory notice when a new link cannot be published. Existing results and tabs remain available. Fixed tables and compile fallbacks consume tab and memory reservations. A failed interactive mount stops its Worker and retains the tab's reservation so it can retry. Close, lease expiry and publication withdrawal release the reservation. See the [session resource budget](JSX-RUNTIME.md#session-resource-budget).

The fixed host previews filter edits locally and posts on Apply, Enter or Clear. The `ready` frame includes the committed public row positions (`null` for all rows) so the page can match the restored filter to the committed selection after reconnecting. The owning extension updates its terminal target directly from a committed selection. It marks a disconnected target unavailable and can restore the same tracked selection on reconnect when its tab, view and selection versions match. Reconnecting never changes which tab the terminal follows. The short label is only an index for explicit terminal selection. `targetForLabel(label)` resolves the current live tab, and `publicSummary(target)` checks the exact versions and publication authority before projecting a bounded sample of public rows.

The original TUI captures each selected target and its summary on an explicit `/ui-ask` or `/ui-compare` submission. `/ui-ask current` uses the target shown in the terminal status. Its context hook attaches the summary to the corresponding user message in the provider request and leaves the saved message alone. If the agent also calls `ui_result_context` with `mode: "inspect"` after `/ui-ask`, it receives the same captured selection once. The explicit question grants read-only inspection. `selectionAuthorized(target)` rechecks publication authority and the original tab, view and connection before each disclosure. Selection edits after submission leave the captured rows intact. If authority for any requested tab is lost, the hook supplies an unavailable notice in place of the captured summaries. The fixed path uses public tables only. A restricted source must provide its own authorized projection before any summary can include its values.

### Fixed actions and directed returns

The trusted page sends an authenticated JSON `POST` to the instance's `/action` route on explicit submission. Each request includes the complete `ResultTarget`, `component: "table"`, a positive `requestId` increasing within that connection, and the registered `action`. `explain` and `cancel` take no additional fields. `answer` takes exactly `questionId` and an integer `row` from the current visible public projection. Sorting the table preserves row positions in the projection. The server checks live authority, address, versions and action shape before dispatch. Busy refusal consumes the request number and leaves page controls usable. Clients never replay a request.

`explain` asks the question shown on the page using the committed public rows. Pi runs one turn with a private correlation ID, a bounded model input containing the question and public selection, and an empty tool loadout. The Text return is plain text beside the originating table. The return frame is `kind: "action"` with the complete address, component, request ID, and `status: "text" | "failed" | "timeout"`. Only `text` frames have a `text` field. The server rechecks target authority and all versions at delivery, and the page matches the exact pending request. Cancelling or timing out discards the page reply while Pi retains execution ownership until settlement. Ordinary turns send no return frame. Future Data and UI actions can use the same trusted request address and `currentTarget` delivery check.

`ui_render` can include `publicQuestion` alongside `intent: "result-page"`, `title`, and `publicTable` when a user needs to choose one public row now. Pi displays the full question before offering the link. This invocation waits on the same interaction that owns terminal selection and `pi-ui/1` handoff. The fixed tab receives the outstanding question ID and text in its `ready` frame. A successful submission completes that interaction once and resumes the original task with the row position as the selection ID. Terminal ownership, legacy claim and cancellation all use the same completion state. A duplicate tab observes that the question has closed when it tries to submit. A scoped browser revocation still allows the pending question to be handled in Pi if its native authority remains live.

### Controlled Data binding

An installed trusted extension explicitly publishes an authenticated result using `publishControlledResult(pi, ctx, result)` from `src/result-data.ts`. Pi checks the workspace and session of the prepared result. It sends `controlled: true` and, for a detail-capable publication, a `binding` descriptor with exactly one action and its displayed read scope. Bootstrap carries the authorized summary table and omits restricted rows. Copies start with empty bindings. The host supplies live authority checks and emits `pi-ui/result:invalidate` when it learns of a permission, account, or workspace change.

The trusted table submits `sample` or `refresh` to the existing `table` action address. Neither action accepts additional parameters. A tab credential permits an action submission for its address. The active, authenticated source grant and an explicit confirmation in Pi authorize the read. Data actions occupy one slot in the session and bypass the model and general tool dispatch. A change to the committed selection, tab disconnect, expiry, or withdrawal cancels in-flight delivery. Reconnects do not restore delivered rows or retry reads.

The server delivers `kind: "data"` with the original address and either `data` or an enumerated `failure`. `ResultData` in `src/result-data.ts` is the typed, read-only payload for trusted consumers. An Iris sample carries its source/version, timestamp, sample limit, fields, units, and projected rows. It is explicitly marked `sample`. A linked snapshot carries one source version, `complete`, its observation timestamp, and issues, statuses, and directed blocking edges linked by stable IDs. Decimal estimates are strings in hours and absent estimates are `null`. Live authority is checked before and after every page and again at delivery. Each query must attest completion on its last page, and all pages must share a version. Missing references, conflicting duplicates, repeated cursors, or partial reads produce a failure frame without a snapshot.

The fixed table applies a successful Data frame to the original tab and binding in one update. Filters, scroll, and surviving selection and expanded rows carry over when the next snapshot is complete. A failed read marks an already displayed authorized snapshot with its prior version and timestamp. Loss of authority discards the displayed data and withdraws the affected publication. This contract exposes no browser source credentials, download or export route, or mutation operation.

A trusted tool can also call `bindResultData(pi, ctx, result)` and return the opaque `dataRef` beside its public summary. A new JSX publication admits that reference only in the same session, workspace and user turn. It rechecks the grant before and after compilation, again at publication, and through normal read and delivery checks. The reference is never part of guest props or browser credentials. Text, Data, and UI controls share one request counter per connection.

For a plain terminal turn, Pi captures the followed or pinned tab at submission when its selection is unambiguous. The current Agent may call `ui_result_context` alone with `mode: "inspect"` for a contextual question or `mode: "update"` for an in-place change. The tool releases one bounded public summary after rechecking authority. Update also fixes the target of one subsequent admitted `ui_render`. Ordinary messages receive no injected selection summary. A single generated selection displays the first public cell alongside its tab label in the TUI.

Restricted Data on a generated page stays in the trusted Data panel. A trusted `refresh` binding can explicitly declare `publicView: "linked-issues"` for snapshots suitable for public disclosure. Only this declared type reaches JSX as `data.snapshot`. The host applies it through the current Worker's bounded update path so React selection, filter, and layout state can survive. The separate trusted panel retains the source and snapshot version. Tab copies start without a refreshed snapshot, disconnect clears it, and revocation disposes the view.

### Generated selections and replacement

Generated JSX may declare `select`, `explain`, `answer`, `update`, and `reset`. With `select`, a real click on a rendered button with a numeric `data-pi-row` selects that zero-based row of the public table. The trusted host also supplies Clear selection. Worker rendering and effects do not send actions or select rows. Explain, Submit answer and Update view are host controls for their declared actions. Submit answer additionally requires `publicQuestion` and a live pending question. Update view sends a plain instruction of up to 512 characters. Browser updates can call only `ui_render`, once, and receive the bounded public summary of the originating selection.

`/ui-update R1.1 <instruction>` captures the named tab in the original terminal. Both entries bind the replacement to exact view, selection and connection versions before compilation. `ui_render` supplies title, JSX, optional public table and registered actions. The host publishes after the terminal text, sends `prepare-ui` only to the target and starts a candidate Worker in a detached container. An authenticated `POST` to the instance's `/replacement` with `{updateId, ready}` acknowledges the candidate. The server checks the outstanding candidate, current authority and all captured versions before committing and returning a `commit-ui` frame. At commit the browser disposes the old Worker before attaching the candidate. Failed, superseded, disconnected or revoked candidates are discarded. The server retains at most one outstanding candidate per session and expires it after ten seconds. Updating an interactive tab can use this staging slot at capacity. Updating a fixed tab also reserves a regular Worker slot while staging. If the regular slots are full, the existing view stays active and Pi prompts the user to close an interactive tab. A browser request receives the matching `action` frame with `status: "capacity"`.

The replacement also needs room for the new Worker and payload while the old view remains active. If the session memory budget is full, Pi prompts the user to close a tab. A browser request receives the matching `action` frame with `status: "memory"`. Compatible selections carry over by unique public row values and matching column labels, or by existing row positions when reusing the same table. The new module receives `data.selectedRows` at startup. Missing or ambiguous rows, changed columns and removal of selection support clear the selection and show a notice. A replacement updates only instance state. Opening the original link starts the original view and a fresh selection.
