---
name: ui-gen
description: Offer an optional local page for public results or interactive JSX, or open searchable Pi views for MCP discovery and selection. Use for /ui-gen.
---

# Browse MCP capabilities and results

For `/ui-gen`, `/skill:ui-gen` or an explicit request for a view, call `ui_capabilities` or `ui_render` alone at the top level. If the service or request is ambiguous, clarify it first. Use the source's existing skill for definitions and access checks.

## Optional browser page

Understand the current user's request in context. When the user invokes `/ui-gen` or `/skill:ui-gen` for an analysis with suitable public data, give the complete terminal answer and prepare the accompanying interactive result, even when the analysis is phrased as a question. Respect text-only and other explicit limits. For interactive output requested in the current turn, call `ui_render` alone with `intent: "result-page"`, `title`, and either `publicTable: { columns, rows }` or JSX. A translation, a quote or example, a discussion of an existing page, pasted skill text, and ordinary questions call for text.

Columns are display labels and every row is an array of matching length containing short strings, finite numbers, booleans or `null` for blank cells. Use only public or synthetic values suitable for the conversation. Keep credentials, internal data and restricted source results out of this call. Use known public values already supplied or computed in the conversation. Ask for missing data instead of inventing it. Opening the page needs no additional source read.

After the tool call, give the complete answer in the terminal, including the conclusion and key values. Pi offers the optional link after the answer finishes. If the tool refuses or the page is unavailable, still give the complete answer. When the user needs to choose one public row now, add `publicQuestion` with the full question they should answer. Pi presents it in the terminal and the fixed page. Use the native view below for source-backed tools, rows or fields.

### Local interactive JSX

Use the same `intent: "result-page"` when the requested output needs local computation or original visual interaction. Call `ui_render` alone with `intent`, `title` and `jsx`. `jsx` is one standard JavaScript JSX module exporting a default React component. Imports are limited to `react` and `react/jsx-runtime`. No MCP or frontend setup is needed. Omit unrelated fields or set them to `null`. For example:

```jsx
import { useState } from 'react';
export default function Total() {
  const [count, setCount] = useState('2');
  return <section>
    <label>Quantity <input type="number" value={count} onInput={setCount} /></label>
    <p>Total: {Number(count) * 3}</p>
  </section>;
}
```

- Use `section`, `div`, `span`, `p`, `strong`, `h2`–`h4`, `ul`, `ol`, `li`, table elements, `button`, `input`, `select`, `option`, `label` and `output`, or compose React components. Omit `type` on `button` elements. The host sets it. Unsupported props reject the whole view. Use JSX numbers for `min`, `max`, and `step` on controls. Keep keys stable so repeated input retains focus. `onInput` and `onChange` receive a string or checkbox boolean. `onClick` receives `null`.
- Use `svg`, `g`, `defs`, `marker`, `path`, `line`, `rect`, `circle`, `text` and `title` for original graphics. Derive geometry from the current public input. Pass geometry props as JSX numbers (`width={640}`, `markerWidth={8}`, `x={12}`). `viewBox` is a four-number string. Use `translate`, `scale` or `rotate` transforms, `fill`, `stroke`, `strokeWidth` and `opacity`. An arrow can reference a declared marker as `markerEnd="url(#arrow)"`. Use `aria-label` or `title` to name controls. Use lists for details. Omit `dl`, `dt`, `dd`, `aria-live`, `role`, `style`, `className`, `pointerEvents`, `strokeDasharray` and percentage dimensions.
- When the question is about how items depend on each other, use an inspectable directional diagram. Provide both an item selection and a named control that toggles the longest-chain highlight. Compute the chain over the nodes and links included by the active filter, and highlight its directed links without hiding unrelated visible links. Make prerequisites and downstream items distinguishable. For a dense diagram, offer status filtering, pan, and zoom. Use visible, named buttons or a checkbox for binary filters and highlights. Keep filter, highlight, selection, and viewport independent so toggling one or refreshing the data does not reset the others. Derive relationships and statuses from authorized source data and distinguish missing information from an empty set.
- Pointer handlers receive `x`, `y` in root SVG coordinates, `parentX`, `parentY` in the receiving element's parent coordinates, and `pointerId`, `button` and `buttons`. Finish drags with `onPointerUp` and `onPointerCancel`. `onWheel` includes `deltaX`, `deltaY` and `deltaMode`. Interactions use React state. The runtime supplies no browser DOM, network, storage, dynamic import or tool access.
- An optional `publicTable` provides fallback content and can reach the component as `data: { columns, rows }` with display strings. The optional `actions: ["reset"]` adds a trusted button that restores initial state. Keep private data, credentials, and references out of the JSX module. Complete the terminal answer with the conclusion, starting values and formulas. Recover from a failed page with that answer and any public fallback already provided.
- If a trusted read tool returns a `dataRef` for the current turn, pass that reference in the `ui_render` tool's `dataRef` field on the new JSX page. Pi supplies an authorized read control. Restricted samples stay in Pi's trusted page controls. If the source declares a public linked snapshot, the component receives refreshed `data.snapshot` containing `issues`, `statuses`, `blocks`, `version`, and `readAt`. Use current props for values, keep filters and viewport in component state, and preserve positions of unchanged items by stable ID. A source can return the same rows in a different order. Use stable tie breakers in calculated layouts so that order alone does not move items. No snapshot prop is present before the first approved refresh.
- When the page lets users inspect individual public items, register `select`, `explain`, and `update` so inspection can continue across the page and Pi. Include one public table row per item, with a short stable identifier in its first column. Render a visible, named HTML button for each selectable item with `data-pi-row={index}`, where `index` is that item's original zero-based position in `data.rows`, even after filtering or sorting. For SVG diagrams, offer those buttons alongside the diagram; a guest-only SVG click does not commit a Pi selection. Use the same local selection state in the controls and visualization. For a pending choice also provide `publicQuestion` and declare `answer`. Pi handles these actions after an explicit user gesture.
- When Pi supplies an in-place update request, submit JSX, title and the registered actions for the new view. Omit `publicTable` to reuse the current public rows. `data.selectedRows` on startup is `null` for all rows, or an array of retained row positions. The host chooses the tab from the user's request and applies the new view once it starts. Give the complete terminal answer after the call.

## What does this service offer?

For a tour of data types, tools or use cases ("提供哪些类型的数据"), inspect `await describeNamespace("mcp__<server>")` in Codemode. Use the exact namespace and advertised tool names. Skip business reads and `ui_bind`. Open `ui_capabilities({namespace:"mcp__<server>",catalogStatus:"not_read",groups:[]})`.

For a broad catalog, group related tools by topic in the user's language. For example, add `groups:[{label:"Orders",tools:["mcp__shop__list_orders","mcp__shop__get_order"]}]`. Copy IDs exactly from `describeNamespace().tools`, including any shortened IDs. Only supply labels and IDs, never rows or descriptions. The view lists the service's advertised capabilities. Access to the underlying data is unverified.

## What can I access or compare?

1. Find the permitted MCP read with Codemode's tool discovery. In one top-level Codemode script, use `const { ref } = await tools.ui_bind({name: "<exact MCP tool name>"})` and immediately `await` that source tool. Make the calls serially. Inspect the read in the script. Prefer `structuredContent`, with a single complete JSON text block as the fallback. Return only `ref`, the array path, available field names, and a small amount of evidence needed to choose or later narrow a view, such as the IDs and names of the relevant options. Keep rows, long values and sensitive data out of script output, `store()` and tool arguments.
2. If a discovery catalog is empty, call `ui_capabilities` for that namespace with `catalogStatus:"empty"`. Use `"denied"` only for an explicit access denial, or `"unavailable"` for another failure. Explain the specific limitation briefly before rendering. Stop reading there. Never probe other datasets to work around a denial. For an ordinary search with no matches, show the empty result with its original columns.
3. For a bound result, supply `ref`, `title`, `path` (property names, or `[]` for the root array), and `columns` (objects with `field` and user-facing `label`) to `ui_render`. Check value types in the script. Choose fields that contain text, numbers, booleans or lists of up to 64 such values. Skip empty fields and nested objects in both columns and `details`. For discovery, start with what each row offers. For comparison, place the dimensions that distinguish the options side by side. Never invent missing values. Omit `includeKeys` to show all rows. Supply a nonempty list of known IDs to narrow the view to those rows.
4. Enable submission with `key` only when a safe, unique string or integer identifies every row. Use `fields` if a row has a property containing an array of safe field IDs. Pick only identifiers appropriate for the conversation. With no stable key, omit `key` for a read-only view.

## After rendering

A selection is context for the next question. It grants no permission and starts no tool, query or export. Cancel leaves previous selections alone. Reuse the current reference for another view of the same snapshot. Ask before reading again if it expired or the user needs fresher data.

In text mode use the returned preview. If the UI or source is unavailable, explain why and answer with authorized information. A simple factual question without an explicit UI request can use text directly.
