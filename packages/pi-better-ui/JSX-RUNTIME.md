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

The result service admits up to 17 generated tabs plus one staged replacement, for an aggregate reservation of up to 288 MiB of QuickJS heap per session. The 16 publication and 32 tab ceilings also bound retained public payloads and fixed-table rendering. A Worker that stops or is reset releases the engine and mounted projection. Its tab retains the right to restart. See the [result service contract](PROTOCOL.md#fixed-result-page) for the admission and recovery behavior.

Chrome manages renderer processes, the WebAssembly backing store, DOM and shared memory separately. The service controls their inputs and concurrency through the runtime and admission limits. Browser RSS depends on renderer process placement, the public payload, and browser and OS behavior. In the #1383 packed Pi 1.10.0 and Chrome 158 macOS probe, 17 open generated tabs showed about 3.6 GiB sampled Chrome process-tree RSS sum, with about 0.86 MiB in each guest for the small public fixture. The 32-tab fixed-table run showed about 4.1 GiB sampled Chrome RSS sum. Process RSS sums can count shared pages more than once. The measurements support the tested concurrency bounds and describe those workloads only.

### Standalone runtime regression

```sh
npm run build:runtime -w pi-better-ui
UI_CHROME=/path/to/chrome UI_RUNTIME_EVIDENCE=/path/to/evidence \
  node --import tsx packages/pi-better-ui/test/jsx-runtime.browser.mjs
```

The standalone fixture reports Chromium version, patch counts, guest heap samples, and turn latency in `browser.json`. It retains a Playwright trace and captures the first failing state. A text-only commit beside 1 or 100 stable rows serializes and validates one node. Empty turns inspect zero nodes. Mounts and structural edits validate the affected branches, and React may still render components before the runtime collects host changes. Increasing already-mounted unrelated instances from one to sixteen is checked with a single targeted click in each configuration. The target gets one Worker turn and one patch application. The other instances get zero turns, and the click starts or terminates zero Workers. There is no Pi session scan, source read, or compilation in this browser path.
