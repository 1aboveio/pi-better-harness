---
name: interactive-results
description: Open a searchable Pi view when the user wants to browse or compare an MCP result, inspect options, or carry a row and fields into the next question. Use with ui_bind and ui_render.
---

# Interactive results

Use the source's existing skill for domain definitions, access and read tools. A short factual question usually needs only a text answer. If Codemode, the source, or the UI tools are unavailable, answer through the normal authorized text flow.

1. Find the permitted MCP read with Codemode's tool discovery. In one top-level Codemode script, use `const { ref } = await tools.ui_bind({name: "<exact MCP tool name>"})` and immediately `await` that source tool. Make the calls serially. Inspect the read in the script. Prefer `structuredContent`, with a single complete JSON text block as the fallback. Return only `ref`, the array path, available field names, and a small amount of evidence needed to choose or later narrow a view, such as the IDs and names of the relevant options. Keep rows, long values and sensitive data out of script output, `store()` and tool arguments.
2. Call `ui_render` alone at the top level. Supply `ref`, `title`, `path` (property names, or `[]` for the root array), and `columns` (objects with `field` and user-facing `label`). Choose columns for this question. For discovery, start with what each row offers. For comparison, place the dimensions that distinguish the options side by side. Use the source's own descriptions, units, time basis and stated capabilities. Leave missing facts unknown. Optionally add `details` for supporting properties. Omit `includeKeys` to show all rows. Supply a nonempty list of known IDs to narrow the view to those rows.
3. Enable submission with `key` only when a safe, unique string or integer identifies every row. Use `fields` if a row has a property containing an array of safe field IDs. Pick only identifiers appropriate for the conversation. With no stable key, omit `key` for a read-only view. In text mode, use the returned summary to answer and ask for the user's preference.
4. A submitted selection is context for the next user question. It grants no permission and starts no query or export. Cancel leaves the previous selection alone. Reuse the same reference with a different declaration if the next question fits the same snapshot. When a reference is unavailable or the user needs fresher data, ask before reading again and use the source's normal checks.
