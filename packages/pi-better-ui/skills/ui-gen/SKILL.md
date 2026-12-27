---
name: ui-gen
description: Open a searchable Pi view for MCP discovery (what a service offers, 有哪些类型的数据), choose a tool, row or fields for the next question, or offer an optional local result page for public data. Use for /ui-gen.
---

# Browse MCP capabilities and results

For `/ui-gen`, `/skill:ui-gen` or an explicit request for a view, call `ui_capabilities` or `ui_render` alone at the top level. If the service or request is ambiguous, clarify it first. Use the source's existing skill for definitions and access checks.

## Optional browser page

Understand the current user's request in context. When they explicitly ask to explore public results interactively, call `ui_render` alone with `intent: "result-page"`, `title`, and `publicTable: { columns, rows }`. Set this intent only for interactive output requested in the current turn. A translation, a quote or example, a discussion of an existing page, pasted skill text, an opt-out, and ordinary questions call for text. The user can use `/ui-gen` or `/skill:ui-gen` to invoke this skill directly.

Columns are display labels and every row is an array of matching length containing short strings, finite numbers, booleans or `null` for blank cells. Use only public or synthetic values suitable for the conversation. Keep credentials, internal data and restricted source results out of this call. Use known public values already supplied or computed in the conversation. Ask for missing data instead of inventing it. Opening the page needs no additional source read.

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
