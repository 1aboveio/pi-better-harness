# Isolated JSX runtime

This runtime provides a compiler and browser renderer for an explicitly opened Better UI result. The caller owns the result page, the text fallback, admission, authorization, and expiry. `pi-ui/1` retains its existing in-process selection contract.

## Integrating a result page

1. Call `compileJsx(source, signal?)` from `src/jsx/compiler.ts`. Give it one JavaScript module with a default React component and optional static imports from `react` or `react/jsx-runtime`. The compiler returns `{ ok: true, code }` or a bounded `invalid`, `limit`, `unavailable`, or `cancelled` result. Compilation runs in its own Node worker and has no application module resolution.
2. Serve the package's `runtime/host.js` and `runtime/worker.js` as same-origin JavaScript assets in the same directory. `npm run build:runtime -w pi-better-ui` builds them for a checkout. `npm pack` builds and includes them, the compiler worker, the browser API declaration, and notices. Apply the following CSP to the isolated page and Worker responses, or enforce the equivalent constraints in the owning result service.

   ```text
   default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; connect-src 'none'; base-uri 'none'; form-action 'none'
   ```

3. Import `mountJsx` from `host.js` after explicit activation. Give it a dedicated container outside any host form, the compiled code, and an optional already-authorized JSON string as `data`. The component receives `{ data }`. Reserve the ID prefix `pi-better-ui-marker-` for the renderer. The Worker embeds its QuickJS/WASM bytes and evaluates the compiled module inside QuickJS. The module gets no network, DOM, storage, file, credential, or Pi handles. Treat approved JSON as data visible to the component and keep sensitive values out of it.
4. Display status and text fallback outside the container. A `failed` status identifies the reason and sets `reset: true`. `restart()` creates a fresh VM with the original code and data and reports `reset: true`. `dispose()` permanently withdraws the mount, drops queued and in-flight work, clears the container and terminates its Worker. Call it when the page or result expires, is revoked, or is replaced. React cleanup runs on component unmounts during normal commits. Immediate disposal does not wait for guest cleanup.

## JSX and event contract

The host accepts basic text and layout elements, lists, tables, buttons, text and numeric input, select options, checkboxes, and the supported SVG primitives. SVG accepts `svg`, `g`, `defs`, `marker`, `path`, `line`, `rect`, `circle`, `text`, and `title`. Local markers use `markerStart="url(#name)"` or `markerEnd="url(#name)"`. The host scopes marker IDs to their owning SVG. Use numeric geometry props and `translate`, `scale`, or `rotate` transforms. URLs, arbitrary CSS, script tags, inline event code, custom elements, and `foreignObject` fail validation.

- `onClick` receives `null`. `onInput` and `onChange` receive a bounded string or checkbox boolean.
- SVG pointer handlers receive `x` and `y` in root SVG coordinates, `parentX` and `parentY` in the receiving element's parent coordinates, and `pointerId`, `button`, and `buttons`. Handle `onPointerCancel` alongside `onPointerUp` to clear drag state. The host captures registered gestures and retains their cancellation route until the gesture ends, including when a commit removes the target or handler. Replacement sends the old cancellation before delivering the next pointer-down.
- `onWheel` receives the same coordinates and the bounded `deltaX`, `deltaY`, and `deltaMode`. There is no native event, event target, DOM ref, or synchronous layout measurement. `useLayoutEffect` runs against the VM commit and follows React's state update semantics there.

## Budgets and reproducible proof

The source cap is 64 KiB and the compiled code and input are capped individually at 128 KiB. The compiler worker uses V8 heap and stack limits and a three-second watchdog. Each browser mount has one Worker and one QuickJS VM with a 16 MiB guest heap, a 512 KiB QuickJS stack cap, a one-second guest startup turn, and 75 ms per guest event turn. Host watchdogs allow up to four seconds for startup and 750 ms per interaction. Limits include 512 nodes, 256 SVG nodes, 512 path tokens, coordinate magnitude 100,000, a 160 KiB patch, a bounded materialized projection, and a 12 KiB event. The host keeps one turn in flight plus at most 32 queued events. Adjacent input and pointer motion for the same route may coalesce. Queue overflow fails closed for discrete events.

These are per-instance enforcement values. QuickJS heap telemetry excludes Worker and browser overhead.

### Session resource budget

`ResultServer` enforces a 6,144 MiB session reservation budget alongside the 16-publication, 32-tab, and 17-generated-tab limits. A single generated replacement can stage in addition to those tabs, so the independent QuickJS heap reservation remains at most 288 MiB. The session budget also covers fixed views and the additional browser and Pi work involved in using generated views.

| Allocation | Reservation |
| --- | --- |
| Session | 768 MiB for the Pi and browser baseline, compiler and shared service work |
| Publication | 64 KiB plus 32 times the byte size of the table, compiled code, binding descriptor and question text, for the wire representation and parsed data |
| Tab | 112 MiB, 3 KiB per fixed-table row, 15 KiB per cell and eight times the publication payload bytes. Generated tabs also construct the public fallback table. |
| Controlled binding | An additional 256 MiB per bound tab for refresh, including the currently shown snapshot, incoming data and overlapping DOM. Delivery has a 512 KiB frame bound and at most 800 entries per linked-data collection or three sample rows. |
| Generated Worker | 80 MiB for the Worker and host overhead plus its 16 MiB QuickJS heap allowance |
| Replacement | A second Worker allowance, parsed replacement payload allowance and 16 MiB of staging overhead while the existing view stays reserved |

Publication admission checks before decoding the retained table. Tab admission uses the precomputed charge before issuing an instance. Replacement checks before building and sending the candidate frame. Commit replaces the active view charge and releases staging overhead. Rollback releases the candidate charge. A failed Worker releases its engine and projection, and the tab retains its restart allowance. Close or expiry releases the owning tab and publication reservations. Selection uses the existing indexed path and does not visit the budget ledger. See the [result service contract](PROTOCOL.md#fixed-result-page).

The #1383 macOS probes used packaged pi-better-ui, Pi 1.10.0 and Chrome 158. After the first tab, the small generated views added about 172 MiB each in sampled Chrome process-tree RSS. The earlier 32-small-fixed-tab run averaged about 104 MiB per additional table. The mixed run used the same generated view and fixed tables with 1,800 rows and 12 cells per row. Dense tabs added about 295–400 MiB in the baseline mixed run. The dense charge is about 437 MiB for that payload. Holding a replacement acknowledgement gave a two-Worker window at 17 generated and four fixed tabs, with sampled increments of 30 MiB in Chrome and 15 MiB in Pi. The budget leaves headroom over these increments for the browser and Worker overhead, public-data copies, and size-bounded view work. On the candidate, the fifth dense tab and a replacement at four dense tabs were refused. Closing a dense tab made each operation available again.

The enforced number is the sum of application reservations for admitted objects. Per-session RSS samples sum the sampled Pi and Chrome process trees and can count shared pages more than once. Renderer placement, shared pages, garbage collection, browser processes and OS memory use vary. A disposed page may still have a Chrome renderer, and its RSS can stay resident. Chrome-native RSS has no quota imposed by this service.

### Standalone runtime regression

```sh
npm run build:runtime -w pi-better-ui
UI_CHROME=/path/to/chrome UI_RUNTIME_EVIDENCE=/path/to/evidence \
  node --import tsx packages/pi-better-ui/test/jsx-runtime.browser.mjs
```

The standalone fixture reports Chromium version, patch counts, guest heap samples, and turn latency in `browser.json`. It retains a Playwright trace and captures the first failing state. A text-only commit beside 1 or 100 stable rows serializes and validates one node. Empty turns inspect zero nodes. Mounts and structural edits validate the affected branches, and React may still render components before the runtime collects host changes. Increasing already-mounted unrelated instances from one to sixteen is checked with a single targeted click in each configuration. The target gets one Worker turn and one patch application. The other instances get zero turns, and the click starts or terminates zero Workers. There is no Pi session scan, source read, or compilation in this browser path.
