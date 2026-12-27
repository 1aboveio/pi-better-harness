---
name: ui-gen
description: Build optional local interactive answers for explicitly requested calculators or visualizations, or open searchable Pi views for MCP discovery and selection. Use for /ui-gen.
---

# Browse MCP capabilities and results

For `/ui-gen`, `/skill:ui-gen` or an explicit request for a view, call `ui_capabilities` or `ui_render` alone at the top level. If the service or request is ambiguous, clarify it first. Use the source's existing skill for definitions and access checks.

## Local interactive answer

For an explicitly requested interactive answer with public or synthetic inputs, submit `ui_render({ title, jsx })` alone at the top level. Leave native selection parameters out or set them to `null` when required by the provider. No MCP or frontend setup is needed. `jsx` is the source of one standard JavaScript JSX module. It must default-export a React component. The only imports are `react` and `react/jsx-runtime`. For example, this module adjusts a quantity priced at 3 units each.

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

- Use `section`, `div`, `span`, `p`, `strong`, `h2`–`h4`, `ul`, `ol`, `li`, table elements, `button`, `input`, `select`, `option`, `label` and `output`, or compose your own React components. Use stable keys so repeated input keeps focus. Use `onInput` or `onChange` with the string or checkbox boolean directly. `onClick` receives `null`.
- For original graphics, use `svg`, `g`, `defs`, `marker`, `path`, `line`, `rect`, `circle`, `text` and `title`. Derive geometry from the current input. Pass geometry props as JSX numbers (`width={640}`, `height={360}`, `markerWidth={8}`, `x={12}`); `viewBox` is a four-number string. Use `translate`, `scale` or `rotate` transforms, and use `fill`, `stroke`, `strokeWidth` or `opacity` to distinguish states. Local arrows can use `markerEnd="url(#arrow)"` with a declared `marker`.
- Labels can use `aria-label` or `title`. Omit unsupported elements and attributes such as `dl`, `dt`, `dd`, `aria-live`, `role`, `style`, `className`, `pointerEvents`, `strokeDasharray`, and percentage dimensions. Use ordinary text or a list for details.
- Pointer handlers receive `x`, `y` in root SVG coordinates and `parentX`, `parentY` in the receiving element's parent coordinates, plus `pointerId`, `button` and `buttons`. Handle `onPointerUp` and `onPointerCancel` to finish drags. `onWheel` adds `deltaX`, `deltaY` and `deltaMode`. Use React state for every interaction. There is no DOM, native event, arbitrary CSS, network, storage, dynamic import, or tool access.
- An optional `publicTable` holds safe static fallback content. Small tables also reach the component as `data: { columns, rows }`, with rows of display strings. The optional `actions: ["reset"]` adds a host button to restore initial state. Keep credentials, private data, source references and restricted results out of the JSX and fallback.
- To let Pi follow a public selection, declare `select` and render buttons with `data-pi-row={index}`, using the zero-based position in `data.rows`. Use `explain` for the host's directed text reply and `update` for its view-change form. For a pending choice, also provide `publicQuestion` with a public table and declare `answer`. Pi handles these actions after an explicit user gesture.
- When Pi supplies an in-place update request, submit JSX, title and the registered actions for the new view. Omit `publicTable` to reuse the current public rows. `data.selectedRows` on startup is `null` for all rows, or an array of retained row positions. The host chooses the tab from the user's request and applies the new view once it starts. Give the complete terminal answer after the call.
- Give the complete text answer after submitting the module, including conclusions, starting values and formulas as applicable. Pi publishes the optional link after the answer completes. Keep the answer useful if compilation fails or the browser falls back to the static table. Do not reread sources to recover a page. Answer ordinary factual questions in text.

## Optional browser page

For a public comparison, list or calculation the user wants to explore in a browser, use `ui_render` with `title` and `publicTable: { columns, rows }`. Columns are display labels and every row is an array of matching length containing short strings, finite numbers, booleans or `null` for blank cells. Use only public or synthetic values suitable for the conversation. Keep credentials, internal data and restricted source results out of this call. Keep known public values already in the prompt or computed in the turn. Opening the page needs no additional source read.

After the tool call, give the complete answer in the terminal, including the conclusion and key values. Pi offers the optional link after the answer finishes. If the tool refuses or the page is unavailable, still give the complete answer. When the user needs to choose one public row now, add `publicQuestion` with the full question they should answer. Pi presents it in the terminal and the fixed page. Use the native view below for source-backed tools, rows or fields.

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
