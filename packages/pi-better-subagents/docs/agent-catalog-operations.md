# Catalog operations

Commands, the read-only discovery tool, and the Codex importer for `pi-agent/v1`. The native file format and inheritance rules are in `docs/agent-catalog.md`. This unit does not register them in `index.ts`. Lifecycle attaches `createAgentOperations()`.

## Commands

### Shared runtime writes

Production catalog reads and persistent edits use the canonical agent directory's
server. Each edit submits the content revision read by that invocation. If another
client changed the catalog, the server returns `catalog-conflict`; reopen the view
before trying again. A conflict does not overwrite the newer definition or discard
the current session branch's temporary choices. Model/effort still use the existing
`agents/settings.json`; skill changes still use the original Markdown definition.

The server serializes cooperating clients' comparison and atomic writes. A direct
external editor does not participate in this transaction and can race the revision
comparison and rename. This is not a filesystem-wide compare-and-swap guarantee.
Open catalog views subscribe to source revisions. The server shares filesystem
watches and reconciles at most 64 subscribed scopes once per second, including
paths created after subscription. Revoked subscriptions discard project data;
the fixed host revalidates its current context before resubscribing. A disconnected
or missing host requires reopening the view. External changes are
also visible on the next explicit catalog request. An admitted launch or
batch retains its frozen snapshot; later changes affect future admission only,
not an existing attempt, continuation recipe, tools, or sandbox permissions.

The fixed Pi host adapter reads the actual workspace, session, branch, overlay
revision, and `ctx.isProjectTrusted()` decision. It creates an unguessable grant
in the canonical agent directory's private `catalog-host-admission` directory
(0700; records 0600). The server checks the record, secret hash, generation,
exact scope, and live host connection on every request using that grant.
Issuance is not a socket operation or a tool. Session strings and wire trust
booleans cannot issue a grant. The CLI's fixed adapter uses the existing SDK
trust store rather than accepting a project trust argument.

The host revalidates its context before catalog operations and at a bounded
interval while connected. Trust or branch changes invalidate the old grant.
Host shutdown and connection loss revoke it; reconnect requires current host
validation and a new grant. Session-only trust does not update the user's trust
store. Grants remain control metadata, never definition fields, index rows,
protocol logs, or launch recipes. As in the server's existing security model,
a process fully controlling the same UID is outside this boundary.

`/harness-settings agents` is one Pi command. Dialogs use `ctx.ui.select`, `confirm`, `input`, and `editor`. `ctx.hasUI` is false in print and JSON mode. When a choice or confirmation is required there, the command returns `clarification-needed` and writes nothing.

In an interactive TUI, `/harness-settings agents`, `/harness-settings agents list`, and `/harness-settings agents show` open a focused catalog view instead of leaving the listing in a persistent widget. Rows align name, effective model, source, and launch state; narrow terminals retain name and model. The model is the resolved actual model when available, otherwise the requested or inherited preference, or `not resolved`. Type to filter by id, name, description, or base role; use Up/Down and Enter to inspect. The detail view opens **Settings**, with Model, Effort, Skills, launch resolution, and diagnostics. **Instructions** contains the complete effective prompt (role plus agent in add mode, agent text in replace mode); this is not the task-specific launch prompt. **Files** shows definition and saved-config sources plus current session edits. Tab and Shift+Tab cycle between these pages; `p` opens Instructions. Up/Down selects settings or scrolls the current page. Left or Escape returns to Settings, then list, clears the filter, then closes. `/harness-settings agents show <id>` opens that definition directly. Print/JSON callers still receive the complete text and structured result; bare `/harness-settings agents` still returns help outside the custom TUI.

### Model and effort edits

When lifecycle supplies `sessionSettings`, press `e` in detail to edit Model or Effort. Up/Down selects the setting and Enter opens its choices. Model choices follow the session's model scope (`ctx.scopedModels`, the same resolved set `/scoped-models` shows), with a header row naming the source, and type filters the names. A saved value outside the scope stays on the definition and in the detail view but is not offered by the picker; the header says so instead. An empty scope means no restriction in Pi, so the picker falls back to the foreground registry's available models, keeping a current preference that is no longer available labelled `saved`. Effort choices use the existing catalog effort levels. Escape cancels an unselected choice. Only Model, Effort, and Skills are editable; instructions, base role, tier, and execution controls are unchanged. Skills are documented below because they save to the definition rather than to the session.

The scope affects only the picker. Launch and runtime model resolution keep reading the catalog/session preference as before, and the package imposes no global model restriction.

A selected value immediately appends a custom entry to the current session branch. It does not write a catalog file. Reloading the extension or session restores the active branch's edits. Branches share their common ancestor settings but subsequent edits do not cross to siblings. Role edits flow into named agents that inherit that field. Choosing `Inherit` removes the selected definition's own value, including a saved agent override, instead of storing an explicit null preference. For a role with no parent, that removes its default. Later role/file edits remain live.

Ctrl+S saves the selected definition's model and effort edits to `agents/settings.json` in user scope, or the corresponding trusted project catalog. It never copies or rewrites a Markdown definition, so changing a bundled role's model does not freeze its prompt or its untouched defaults. Existing saved preferences for other definitions are preserved. Writes validate the config and use a lock plus atomic replacement; malformed config is not overwritten. Both successful and failed saves leave branch edits intact.

The dedicated config has this shape:

```json
{
  "version": 1,
  "defaults": {
    "role.developer": { "model": "openai/gpt-6.1-sol", "effort": "high" }
  }
}
```

Saved fields override definition defaults one field at a time; branch edits override saved fields. A record with `bundled: true` takes model/effort defaults from the current bundled definition before applying any explicit fields in that record. Trusted project config wins over user config. User config does not override a project-owned Markdown definition. The detail view labels saved fields as `user config` or `project config`.

### Skill exposure edits

The **Skills** row shows the effective mode and where it comes from: `override`
(the named agent's own `overrides.skills`), `role default` / `inherited`
(the base role's `defaults.skills`), `global` (the subagent config's
`defaultSkills`), or `discovery`. An explicit `skills: null` on an agent is shown
as `inherit (role list suppressed)` and the origin names the fall-through, for
example `override → global`.

Enter on Skills offers three choices:

- **Inherit** deletes the definition's own key. A named agent then uses its base
  role's list; a role falls through to the global default and then discovery.
  Removing an override therefore restores inheritance instead of storing a null.
- **No skill catalog** writes `skills: []`, which becomes `--no-skills`.
- **Selected skills…** opens the shared searchable checkbox picker with skill
  names and descriptions. Space toggles a skill, Enter applies, and Escape
  cancels. Filtering preserves checked items. Saved paths missing from discovery
  remain available as unavailable rows. Add skill path accepts an absolute
  `SKILL.md` or skill-directory path, including commas and spaces. Failed saves
  keep the draft for retry. Applying zero checked explicitly selects No skill
  catalog (`[]`); it never means discovery. Definitions require absolute paths
  because a catalog file has no workspace of its own.

Unlike model and effort, the skill value is not a `settings.json` preference: it
is a launch value the definition carries. Selecting a choice rewrites that
definition through the catalog's existing save path, keeping the prompt,
description, restrictions, and sibling preferences unchanged. A personal or
trusted project definition is updated in place. A bundled definition is
immutable, so the same save creates or updates a personal whole-definition
override with the bundled content unchanged except for `skills`; the message
says `Personal definition saved` and names the path. The **Instructions** tab's
Reset to bundled archives that personal definition. The **Settings** reset only
follows bundled model and effort, so it does not remove a skill value stored in a
personal definition.

Inspection and the launch path share the resolution: an inherited role list, an
agent override including `[]`, the global `defaultSkills` value, and discovery
stay distinct. Launch-level `skills` still wins over all of them. `/subagents`
owns the global default and any current-session choice above this row; the
catalog view reports the definition layer and that saved default, not the other
surface's session choice.

Both Settings and Instructions offer **Reset to bundled**, with independent effects:

- **Settings:** follows the current bundled model and effort, clears that id's current-session choices, and leaves its Markdown prompt unchanged. A user definition records `{ "bundled": true }` instead of copied default values; the UI shows `bundled`, and later bundle updates apply automatically. An explicit model/effort choice can override one field while the other keeps following the bundle. Project-owned definitions and active project config are excluded.
- **Instructions:** archives a user Markdown override in a hidden `.backup` file beside the original and reveals the bundled role prompt. Its model/effort choices move to the config where needed, and session choices remain unchanged. An already-bundled prompt needs no change. Project definitions are excluded.

Click the action once, or select it in Settings and press Enter. In Instructions, Enter activates the reset when scrolled to the top. The action requires a valid bundled fallback and refuses stale selections, duplicates, and symlink redirects. Other definitions stay unchanged. Saving model and effort remains **Ctrl+S** only; there is no Save button or selectable save row. Skill choices save when selected and have no save row of their own. Existing overrides remain intact until explicitly reset.

New launches and `agents_catalog` discovery use the same session overlay. Explicit per-run model/effort choices still win, a batch retains one immutable snapshot, and active/completed runs do not change. Role effort remains an inherited default with the existing nearest-supported adjustment; named-agent effort remains explicit and blocks when unsupported. The lifecycle wiring required to enable this surface is in [agent-catalog-lifecycle.md](./agent-catalog-lifecycle.md#session-settings-integration).

| Invocation | Effect |
| --- | --- |
| `/harness-settings agents list` | Fresh read of project, personal, and bundled definitions. One bad file does not hide the others. |
| `/harness-settings agents show <id>` or `/harness-settings agents inspect <id>` | Identity, role, winning source, shadowed files, inherited versus explicit fields, validation, restrictions, and launchability. |
| `/harness-settings agents create` | Named agent. Personal storage unless `--scope project`. Stores `roleId`, instruction mode, and only the overrides that were set. |
| `/harness-settings agents reload` | Inspection refresh. The next launch reads files again without this command. |
| `/harness-settings agents import-codex <file.toml>` | Explicit import of one Codex TOML file. Does not scan `.codex/agents`. |

`--scope project` is refused when `ctx.isProjectTrusted()` is false. `--scope user` and the default are the personal catalog under `$PI_CODING_AGENT_DIR/agents` (`~/.pi/agent` when unset).

Create and import ask for a missing role, name, or path only when `hasUI` is true. Two `--role` values ask the user to choose one role or split the work. The result never has two base roles. Split does not write a multi-parent agent and does not launch.

## Inspection and launchability

`definitionValid` means the file parsed. `catalogLaunchable` means the catalog resolver found no blocking role, shadow, or execution-restriction diagnostic. Neither field means a child can start.

`launchable` stays `unknown` until lifecycle injects a `LaunchEnricher` from the model resolver. That enricher supplies availability, requested and actual model, requested and actual effort, and its launch decision. If the catalog already blocks the id, enrichment cannot flip it to launchable. This module does not call the model registry and does not implement fallback.

Effective capabilities stay the existing spawn controls: tool selection, extension loading, sandbox and workspace, and nested delegation. `grantedByCatalog` is false. No tool preset or permission is added. Skill exposure is the exception the launcher reproduces from a definition (`skills`, shown as `skills: value=… mode=…`), and it only narrows which skills the child can see. A prompt that says read-only is not enforcement.

## Codex import

The parser is `smol-toml`. Required fields are `name`, `description`, and `developer_instructions`. Optional supported fields are `model` and `model_reasoning_effort`.

`agents/openai.yaml` is skill metadata. It is rejected and not stored.

Import suggests one base role and requires confirmation. Instruction mode is `replace`: the Codex instructions replace role instructions and are not appended. Model and effort inherit unless the user explicitly saves the supported Codex values as overrides. A bare model id is not given a provider prefix. Missing inherited values are not copied into `overrides`.

The native file is a new copy. `provenance.format` is `codex-toml` and `provenance.sourceRef` identifies the source file. Editing the TOML later does not change the copy.

Importing the same stable id again shows the actual previous and next values, including lost local instruction lines, role, and instruction mode. The user must confirm. The write replaces the definition and keeps the id. It does not merge.

### Precedence difference

Codex applies the agent file's model and `model_reasoning_effort` ahead of the conversation default. Pi does not. Structured invocation parameters, then applicable task or workflow instructions, override named-agent overrides and role defaults. The importer records that difference. It does not resolve or launch a model.

### Execution settings

`sandbox_mode`, MCP servers, skills configuration, and other host execution keys are preserved on the native definition with `honored: false`. They block launch. The importer does not claim they are active. In particular, `sandbox_mode = "read-only"` is not enforced by the catalog or by the existing subagent sandbox. Cosmetic keys are warnings. Other definitions stay usable.

## Discovery tool

`agents_catalog` accepts `list` and `inspect` only. It uses the same inspection view as `/harness-settings agents show`. It has no write path. Launch remains `subagent_spawn` or the batch tool, with at most one `agent` or `role` selector. Those selectors are lifecycle's wiring, not this tool.

A list line names a role by its short name (`role developer "Developer" …`), the form the `role` field takes; the inspect header, `identity.id`, and the structured `id` keep the stored id `role.developer`. Named agents show their full `agent.<slug>` id in both. Each list line and the inspect header end with the definition's default model and effort when one is set, such as `default openai/gpt-6.1-sol@high`: a role's own default, or a named agent's override or inherited role default. The structured view carries the same value as `defaults: { model, effort, label }`, or `null` when neither is set. A spawn that omits `model` and `thinking` uses it. When a catalog launch's model or effort differs from it, the launch line (and each batch job line) adds a note such as `model openai/gpt-6-astra@high (role developer default openai/gpt-6.1-sol@high)`; a named agent's note reads `agent default …`. Only the fields the definition sets are compared. The note names the cause: a fallback from an unavailable default reads `(role developer default openai/gpt-6.1-sol@high unavailable; foreground fallback)` (or `same-tier` / `configured-default`), and an effort the model cannot run adds `effort capped at <level> by the model`.

## Lifecycle attachment

```ts
import { CONFIG_DIR_NAME } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { createAgentOperations } from "./agent-operations.ts";

const operations = createAgentOperations({
  projectConfigDirName: CONFIG_DIR_NAME,
  enrich: (input) => resolveLaunchEnrichment(input),
});
operations.registerCommands(pi);
pi.registerTool(operations.createDiscoveryTool(Type));
```

Before a spawn whose context names two roles, call `operations.resolveRoleAssignment`. `clarification-needed` means no child and no write. Two jobs with different single roles are already resolved. `launched` and `wrote` from that helper are always false.
