# Native agent catalog (`pi-agent/v1`)

Portable role and named-agent definitions for `pi-better-subagents`. This is the local contract for DEV-23 / GitHub #289. It is not an Agentier importer or a second launch path. The [shared worker catalog](worker-catalog.md) exposes these definitions to skills on Pi and Codex through host-specific planning, without launching workers itself.

Normative behavior is DEV-23 and the accepted ADR `docs/adr/0003-native-agent-catalog-live-inheritance.md`. Field names below are the engineering schema those decisions require.

## Document shape

A definition is Markdown. YAML frontmatter holds the versioned data; the body is instruction text.

```markdown
---
schema: pi-agent/v1
kind: role
id: role.developer
name: Developer
description: Implements a requested change in the existing system.
defaults:
  model: openai/gpt-6.1-sol
  effort: high
  tier: balanced
---
Instruction text.
```

A named agent references exactly one base role:

```markdown
---
schema: pi-agent/v1
kind: agent
id: agent.payments-developer
name: Payments Developer
roleId: role.developer
instructions:
  mode: add
overrides:
  effort: high
---
Look at payment edge cases before editing.
```

`instructions.mode` is `add` (default) or `replace`. `replace` must have nonempty body text and replaces role instruction text only. Model, effort, and tier still inherit unless `overrides` sets them.

## Stable identity

| Field | Rule |
| --- | --- |
| `id` | `role.<slug>` or `agent.<slug>`. Slug is lowercase `[a-z0-9]+` segments separated by `.` or `-`. Max 128 characters. |
| `name` | Display text. Changing it does not change `id`. |
| Filename | Not an id. Discovery reads every `*.md` file in the scope directory, one level deep. |

People type and read a role by its short name: `developer` is `role.developer`. The `role` field of `subagent_spawn` and `subagent_spawn_batch` and the `agents_catalog` inspect id accept it (trimmed, case-insensitive), and `agents_catalog` lists roles by it. The prefixed id is what files, `roleId`, and run metadata store, and it keeps working as input. Named agents keep their full `agent.<slug>` id everywhere.

`kind` must match the id prefix. `roleIds`, `baseRoles`, `inherits`, and a list of roles are rejected. Agentier executable-role memberships are eligibility data, not extra inheritance parents, and are not accepted as additional `roleId`s.

## Portable preferences vs host controls

`defaults` (roles) and `overrides` (agents) accept only:

| Key | Meaning |
| --- | --- |
| `model` | `provider/model`. No `@effort` suffix. |
| `effort` | `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`. |
| `tier` | Catalog-policy label (`balanced`, `efficient`, `frontier`, or another short label). Not a benchmark claim. |
| `skills` | Skill exposure for a launch: a list of absolute `SKILL.md` or skill-directory paths, or `[]` for no skills. Absent keeps user-catalog discovery. |

A missing key inherits. A present key, including `null`, is an explicit value and does not inherit. Removing an override means deleting the key. Writers must not copy effective inherited values back into `overrides`. Agents must not store a `defaults` object; that mapping is kept only so it is not discarded, and it is not promoted into overrides.

Model, effort, and tier choose which model runs. `skills` is the one launch value
here that changes what the child can see: `[]` becomes `--no-skills`, and paths
become `--no-skills --skill <path>…`. It is reproduced exactly like model and
effort, and it grants nothing — a list narrows prompt exposure and cannot add a
tool, an extension, or a permission. See
[skill exposure](usage.md#skill-exposure) for the launch-level precedence, which
puts an explicit `skills` option above the catalog.

These preferences do not grant tools, sandbox behavior, extension loading, or nested delegation. Launch keeps the existing subagent controls. A role name or a prompt that says "read-only" is not enforcement.

Host execution keys (`sandbox`, `sandbox_mode`, `tools`, `permissions`, `mcp`, `mcpServers`, `extensions`, `network`, `filesystem`, and the other names in `HOST_EXECUTION_CONTROL_KEYS`) are preserved. A required restriction blocks launch until it is removed. `honored: true` in the file is not proof that Pi enforced it. Optional restrictions (`required: false`) are warnings. Cosmetic `metadata` and unknown non-execution fields are preserved and do not block launch.

Credential-like keys (`token`, `apiKey`, `password`, `connectionString`, and similar) are redacted, not stored, and block launch.

## Sources

For external consumers, the repo-root `agent-catalog.yaml` publishes the shared
definitions through a [Git subscription contract](catalog-subscription.md).
This publication mechanism does not change local source precedence below.

Markdown definition precedence is project, then personal, then bundled. The higher source replaces the whole definition. Omitted agent fields inherit from the effective role, not from the shadowed agent.

Model and effort choices saved through `/harness-settings agents` live separately in the catalog's `settings.json` (`version: 1`, with a `defaults` map keyed by role/agent id). They override only those fields, without shadowing the Markdown prompt. Branch edits win over saved preferences; trusted project preferences win over user preferences. User preferences do not override project-owned definitions. Existing Markdown overrides stay whole definitions until explicitly archived through **Reset to bundled** in Instructions. See [catalog operations](agent-catalog-operations.md#model-and-effort-edits).

Skill exposure is a definition value, not a `settings.json` preference. `/harness-settings agents` edits `defaults.skills` or `overrides.skills` through the normal definition save path: user and trusted project definitions are updated in place, and editing a bundled definition writes a personal whole-definition override with the bundled prompt unchanged. See [skill exposure edits](agent-catalog-operations.md#skill-exposure-edits).

| Scope | Path |
| --- | --- |
| Project | `<cwd>/<CONFIG_DIR_NAME>/agents/roles/*.md` and `.../agents/agents/*.md`. `CONFIG_DIR_NAME` defaults to `.pi`. Pass Pi's export from the host. |
| Personal | `$PI_CODING_AGENT_DIR/agents/roles/*.md` and `.../agents/agents/*.md`. Default root is `~/.pi/agent`. |
| Bundled | `roles/role.*.md` in this package. Immutable. |

Project files are read and written only when the host sets `projectTrusted` from `ctx.isProjectTrusted()`. Otherwise the project catalog is reported as suppressed and personal/bundled definitions are used. Create/save defaults to the personal root. `scope: "project"` is explicit. Writes are atomic (temp file, fsync, rename) and refuse symlink escapes inside the catalog root.

Same-scope duplicate ids produce a diagnostic and no filesystem-order winner. That duplicate blocks lower sources for the same id. An invalid higher-priority file that still has a readable id also blocks that id. A broken file that has no id does not hide valid siblings. `.codex/agents` is not scanned.

Role references use the same precedence. A missing or unusable role leaves the agent listed and not launchable.

## Snapshots

`loadCatalog` / `refreshCatalog` read the disk every time and return a new frozen snapshot. `digest` / `revision` is a sha256 of the canonical entries, unused sources, saved preferences and their sources, and snapshot diagnostics. `loadedAt` is not part of the digest. Callers must reuse one snapshot for every job in a batch. Later file edits do not mutate a snapshot already taken. `/harness-settings agents reload` is an inspection operation owned by the operations unit; it is not required for the next `loadCatalog` to see edits.

File diagnostics for an id live on that catalog entry. `snapshot.diagnostics` carries directory, trust, duplicate, and no-id failures. `resolveSelection`, `listCatalog`, and `inspectCatalog` are the launchability view; `schemaLaunchable` does not yet know whether an agent's role exists.

Model availability, same-tier fallback, and nearest-effort adjustment are not decided here. Saved agent effort overrides are marked `explicit: true` so a later resolver can fail them when unsupported, while role defaults stay non-explicit.

## Set up missing models

Open **Agents → Initialize agent models** in `/harness-settings` or run
`/harness-settings agents init`. Review the proposed model and effort for each
role, then confirm once to save them. Cancelling leaves the settings unchanged.

Setup uses the first available configured tier candidate allowed by the
tier policy and session scope. Otherwise it minimizes the total change in
reasoning levels across the group, preferring the current model and then its
provider on ties. Remaining ties use picker order.

The interactive TUI offers this command once per personal agent directory when Pi cannot find a
bundled model in its available models. If none are available, connect a provider
with `/login` first. Detection uses the local registry and makes no inference calls.

For manual setup, press F2 in the agent list or run `/harness-settings agents init custom`.
Choose a model for each affected group (Frontier, Balanced, Efficient and
Writing), or use the current model for all groups when it is available in the
session scope. Writing groups the Writer role without changing its tier.
Review the model and effort for each role before confirming. Skip leaves
preferences unchanged. You can reopen setup at any time.

Setup skips roles whose models are available, custom definitions, named agents
and roles with saved or session preferences. It saves the remaining choices
together in `$PI_CODING_AGENT_DIR/agents/settings.json`. Roles keep inheriting
their default effort when supported. Otherwise setup saves the nearest supported
effort, including `off` for models without reasoning. Edit a single role in the
agent list to change an existing choice.

## Approved bundled roles

| Role | Stored id | Name | Model | Effort | Tier |
| --- | --- | --- | --- | --- | --- |
| `researcher` | `role.researcher` | Researcher | `openai/gpt-6.3-astra` | high | frontier |
| `explorer` | `role.explorer` | Explorer | `openai/gpt-6-luna` | medium | efficient |
| `product-manager` | `role.product-manager` | Product Manager | `openai/gpt-6.1-sol` | medium | balanced |
| `developer` | `role.developer` | Developer | `openai/gpt-6.1-sol` | high | balanced |
| `reviewer` | `role.reviewer` | Reviewer | `openai/gpt-6.3-astra` | medium | frontier |
| `architect` | `role.architect` | Architect | `openai/gpt-6.3-astra` | high | frontier |
| `ux-designer` | `role.ux-designer` | UX Designer | `openai/gpt-6.3-astra` | high | frontier |
| `supervisor` | `role.supervisor` | Supervisor | `openai/gpt-6.3-astra` | high | frontier |
| `writer` | `role.writer` | Writer | `openai/gpt-6.1-terra` | medium | unset |
| `user-proxy` | `role.user-proxy` | User Proxy | `openai/gpt-6.3-astra` | low | frontier |
| `suggestion-reviewer` | `role.suggestion-reviewer` | Suggestion Reviewer | `openai/gpt-6-luna` | low | efficient |

User Proxy answers eligible pending questions within the user's delegated authority.
Suggestion Reviewer judges whether an optional follow-up fits the user's explicit
intent and preferences. Both roles are visible and editable in the Agent Catalog,
with the usual precedence for definitions and model preferences. They are reserved
for dedicated tool-free calls. Worker launches are blocked for these roles and for
any named agent that uses one as its base role.

Bundled worker descriptions are routing boundaries for coordinator mode. Researcher owns
external and documentary evidence; Explorer maps repository code paths; Product
Manager owns user-visible requirements. Architect owns technical boundaries.
UX Designer designs or critiques how people navigate and complete tasks.
Developer owns implementation and focused tests; Reviewer owns independent change
review; Writer owns drafting, editing, and polishing written content. Writer has
no configured fallback tier. Each worker role's instruction body names excluded work and the neighboring role
that owns it. Project and personal definitions may replace these bundled roles, so
coordinators inspect the current effective descriptions rather than assuming this
table is unchanged.

The product table's short model names are the model ids. The provider prefix is `openai`, matching explicit `provider/model` ids already used at launch. No cross-provider substitute is implied. Tier candidate lists are not invented here.

## Parser

The `yaml` package parses full YAML 1.2 with the core schema, unique keys, and merge keys enabled. Anchors and aliases are valid. They are limited to 50 alias expansions, 2,000 nodes, and depth 32, with a 512 KiB file cap. Custom executable tags are not loaded. Duplicate keys are errors. The serializer writes canonical YAML and does not preserve comments or anchor syntax; it does preserve values, explicit nulls, restrictions, provenance, and unknown fields.

## Internal API

Other units import these modules directly. `index.ts` is not wired in this slice.

- `catalog-schema.ts` — `parseDefinition`, `serializeDefinition`, `setAgentOverride`, `removeAgentOverride`, `updateAgentOverrides`.
- `catalog-store.ts` — `loadCatalog`, `refreshCatalog`, `createDefinition`, `saveDefinition`.
- `catalog-resolver.ts` — `resolveSelection`, `listCatalog`, `inspectCatalog`, `resolveUserProxyRole`, `resolveSuggestionReviewerRole`.

`resolveSelection({ agentId, roleId })` rejects both selectors with `ambiguous-selector` and does not pick a winner. `inspectCatalog` reports identity, role, winning source, shadowed sources, inherited versus overridden fields, launchability, restrictions, and that the catalog grants no capabilities.

## DEV-39 mapping and limitations

DEV-39 owns Agentier adaptation, migration, remote model policy, credentials, and TaskRun gates. This package does not import Agentier, write a database, or accept remote credentials. The local file keeps the distinctions a future AgentSpec has to preserve:

| Local field | What Agentier must not flatten later |
| --- | --- |
| `id` | Stable identity, distinct from `name`, filename, and run id. |
| `roleId` | Exactly one live base role. Membership lists are not parents. |
| `instructions.mode` + body | `add` appends; `replace` swaps instruction text only. |
| Missing override vs `overrides.<field>` | Absence inherits the current role. Presence, including null, is explicit. Deleting the key removes the override. An explicit `skills: null` on an agent suppresses the role's skill list, so the launch falls back to the config default and then discovery. |
| Role `defaults` | Live source for the next resolution. Not copied onto the agent at save time. |
| `provenance` | Import origin of an independent copy. Not a subscription to the external file. |
| `executionRestrictions` | Required restrictions stay visible and blocking until a real host control exists. |

Limitations, so this schema is not over-claimed:

- Agentier is not claimed to accept this Markdown, Codex TOML, or `agents/openai.yaml`.
- Codex import, confirmation, and re-import preview belong to the operations unit. Those directories are not auto-discovered.
- Role inheritance is not a Codex field. Codex model/effort precedence differs from DEV-23; invocation and workflow choices win on Pi.
- No remote authorization, model policy, or TaskRun behavior is decided by a local fallback.
- The catalog does not enforce sandbox, tool, MCP, or permission settings and does not add presets.
- Launch snapshots, navigator labels, and batch admission persist through the existing `spawnSubagentRun` path. Real-Pi instruction proof is recorded in `docs/agent-catalog-acceptance.md`, not by a scripted tool response.
## Scoped Supervisor tools

Role definitions can set a versioned `toolAllowlist` for Supervisor investigations. Named agents inherit the restriction from their base role. For example:

```yaml
toolAllowlist:
  version: 1
  tools: [supervisor_read_session, supervisor_read_file]
```

Omitting the field uses the Supervisor defaults. An empty `tools: []` exposes no tools. The Supervisor runtime intersects the selection with its available read providers, the subject's grants, and the active Subagent Sandbox permissions. The accepted launch records the role selection and the actual tools. Each read checks the subject again at dispatch. Supported names are `supervisor_read_session`, `supervisor_read_file`, `supervisor_read_git`, `supervisor_read_ci`, and `supervisor_read_mcp`.

Use `pi-agent-catalog inspect <id>` to inspect a role or its inheriting agent. Unknown names and versions block launch. A definition with this restriction requires a host that can enforce it during a scoped investigation. Existing definitions without the field keep their ordinary launch behavior.
