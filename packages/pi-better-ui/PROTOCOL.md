# pi-ui/1 in-process contract

This interface connects the waiting native Pi tool to an optional presenter running in the **same Pi instance**. The presenter owns browser and terminal authentication, routing, compatible subscriptions and transport for this interface.

The optional read-only result page uses a singleton top-level `ui_render` call with `intent: "result-page"`, `title`, and `publicTable`. The current agent supplies the structured intent only when the current user explicitly requests interactive output. The host binds the admitted call to the current user message and session and validates the public table separately. Missing intent, stale or superseded calls, and interrupted turns cannot publish. Natural-language interpretation grants no data or tool authority. Both slash entries load the real skill, and use the same call contract.

The page publishes after the final text answer. It does not use the waiting handle or expose bound MCP content. The loopback service checks a bearer header on each data request. Pi keeps the rendered notice credential-free and adds the link fragment credential only on the terminal write. The fixed assets accept no business operations. Session cleanup and `pi-ui/1:invalidate` revoke the published links. Each publication expires independently after 15 minutes.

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
