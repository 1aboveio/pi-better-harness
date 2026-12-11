# Modular Harness prompts and replay

## Status

Accepted 2026-11-28. [Epic #945](https://github.com/1aboveio/pi-better-harness/issues/945) and [PR #956](https://github.com/1aboveio/pi-better-harness/pull/956) delivered the initial module, revision and replay operations. The product amendment below sets the order for the maintainer interfaces. First ship prompt management in both the Pi TUI and a local browser. Then add replay and evaluation to those same interfaces.

## 2026-12-10 amendment — unified Pi Session Replay and Evaluation (#1212)

**Accepted direction, not implementation evidence.** [Epic #1212](https://github.com/1aboveio/pi-better-harness/issues/1212) · [Architecture and interaction design](../design/local-server-web/experiments.md) · [Interactive HTML demo](../design/local-server-web/experiments-demo.html). This supersedes the earlier replay-only Prompt Manager navigation, global-block-only experiment scope, and product-level fork/evaluate mode labels below. Preserve existing authoring, revision, activation, rollback, compatibility tools and acceptance evidence. Prompts owns authoring; its replay links open the shared Experiments workspace with the saved revision preselected.

### Scope and terminology

The source and execution runtime is native Pi Agent (CLI/TUI/SDK, including existing native subagents). The service host (Embedded, Daemon or Direct where supported) is not an experiment variable or a mandatory daemon. Pi Durable and P4 are design references only; no adapters, migration or cross-runtime replay in this epic.

Two targets, three levels:

| Level | Instruction target | Supervisor target |
| --- | --- | --- |
| Request | Reconstruct one model request; replace selected instruction or model/effort; observe output/tool intent, execute no tools | One captured classifier or diagnostic model request; mechanical policy without a model request belongs to Context |
| Context | Reconstruct the selected branch and entry; bounded native Pi continuation with recorded evidence or isolated tools and actual resource loading when required | Re-evaluate a historical observation, gate or bounded investigation with scoped evidence |
| Session | Restore the task start and independently execute the task with native Pi and isolated workspace | Replay the historical subject timeline, including gate, investigation, cooldown, memory and follow-up in shadow; never rerun the target agent |

Instruction covers model template, Harness modules, global/project/directory AGENTS.md, other effective system addenda, roles and skills. Supervisor covers profile, classifier, role, triggers, budgets and follow-up. Model and reasoning effort are controlled variables of the selected target, not additional targets. Existing response/turn/task tools map to these levels without renaming compatibility APIs.

### Session-derived context

The native Session Log is the authority for historical agent context. Reuse native entries, SessionManager and ResourceLoader; audit actual loaded sections and precedence (including worktree, override and reload semantics) first. Add only missing versioned native custom entries at actual resource-load/change boundaries: source identity, effective order, loaded bytes for mutable files or retained immutable revision reference plus digest, and request/branch linkage where necessary. Skills already present as tool results need not be duplicated. Record model/effort and extension/tool configuration only where missing and needed. Do not create a separate instruction snapshot store or use a digest/path alone to claim reconstructability. Do not record secrets. Respect existing session access, retention and deletion. A removed/unavailable reference is missing evidence.

Reconstruct on demand by session, branch and entry; never silently use current files, later answers, subsequent user corrections, or current external state for historical inputs. Mark exact (verified original request), reconstructed (from sufficient log records) or incomplete with specific limitations. Allow a narrower experiment only by explicit selection; never present a partial run as full session replay. Preserve native precedence and reuse the actual loader for resource discovery experiments. No per-turn resource scan, full prompt copy, model call or global polling for reconstruction; only append at changed effective inputs, use bounded reads on demand and evaluate costs under [ADR 0032](0032-runtime-performance-design.md).

### Experiment and evidence contract

Pin the replay point, target, level, baseline/candidate revisions or selected overrides, native runtime and model/settings, tool scope, resource inputs, budgets, sample count and rubric before execution. Freeze unrelated variables; isolate each arm and source workspace, conversation and provider state. Recorded tools may return only matching historical results available at the replay time; mismatches are unavailable, not permission to query live state. Actual tools run only in isolated environments with no external writes or production session mutation. Refuse unsupported checkpoints or dependent subsequent user messages after divergence. A dataset references authorized historical sessions and immutable annotations, not a duplicate session corpus. Group related tasks across train/validation/holdout splits; record missing cases and scoring denominators. Scorers may use later ground truth but replay arms cannot. Keep explicit cancellation, partial/error/unscorable states and run history. Experiments must not grant themselves authoring or activation authority.

### Console navigation

Experiments is a first-level Web Console destination immediately after Agent Catalog and before MCP; neither Prompts nor Supervisor owns its navigation. Replay, Datasets, Results and History are tabs inside that destination, with stable direct links and preserved selection. Prefer a light sidebar grouping (Runtime; Supervisor; Agent Configuration; Resources; global Settings), retaining current routes and the Pending count. The menu position does not depend on a wider sidebar redesign.

Sessions (Replay from here), Prompts (Replay candidate), Model Templates (Compare templates), Agent Catalog (Evaluate role), Skills (Evaluate skill), Supervisor Profiles (Evaluate profile), and Supervisor Events (Replay event / Add to dataset) link to the same workspace with the appropriate target, source/configuration, candidate revision and historical point where available. Navigation never starts a model request or grants new history access; revalidate authorization and show missing inputs. See the [navigation design and demo](../design/local-server-web/experiments.md).

### One result experience

Experiments has Replay, Datasets, Results and History. Both targets and all levels use Before vs After. Default to historical original vs candidate when meaningful and retained; also provide matched baseline rerun vs candidate, which is the basis of controlled evaluation. Label source, revision, run and sample clearly; historical and regenerated answers are not interchangeable. Request compares responses and tool intent; Context aligns evidence and execution steps (including divergent paths); Session compares task artifacts/checks/cost or Supervisor timelines. Show regressions, unknowns, coverage and actual scored denominators; allow drill-down to source evidence. Preserve old results and authoring shortcuts. No automatic promotion; activation remains separately authorized and evidence is bound to exact tested configuration.

Supervisor shadow semantics and profiles are owned by [ADR 0037](0037-investigative-supervisor.md). The shared engine may reuse current prompt revision/run/case logic, not a new benchmark platform. Acceptance is tracked by #1212; existing implementation statements below remain historical evidence for their original scope.

## 2026-12-11 amendment — behavior-driven dataset discovery (#1231)

**Accepted design, not delivered implementation.** Follow-up to closed #1212; [#1231](https://github.com/1aboveio/pi-better-harness/issues/1231) tracks implementation. [Discovery design](../design/local-server-web/dataset-discovery.md) and [interactive demo](../design/local-server-web/dataset-discovery-demo.html) describe the review journey. This extends dataset curation without changing the two Replay Targets, three Replay Levels, native Pi execution or Before vs After contract.

### Discover from behavior, not only a known session

A user may describe an unwanted or interesting behavior in natural language, with or without a known session ID, issue reference, workspace or period. Use an explicit scoped search to retrieve candidate historical conversation/tool windows, inspect exact native branch/entry evidence, confirm a seed case or define a behavior directly, find similar behavior and contrasting justified/healthy controls, and review a dataset draft. A match is a proposed interpretation, not ground truth. Show concrete reasons, evidence, unknown coverage and search bounds. Preserve manual annotation and existing dataset versions. No fifth Experiments tab: Discover cases belongs inside Datasets alongside Saved datasets.

### One source and curation service

Local Pi Agent tools/skill and the Web Console share scoped search/read, candidate discovery and draft curation. Reuse the native parser, source resolver, Session Viewer and existing versioned dataset/rubric store. Native Pi Session Log is the historical authority; derived local search indexes are disposable and obey source access, retention and deletion. No independent transcript or instruction snapshot store. A candidate references session, workspace/scope, branch, entry and observed window, a replay point before the behavior, evidence cutoff, provenance and coverage. Do not use a current file or an unrelated branch as historical evidence. Revalidate scope and source at retrieval, review and save. Source deletion invalidates derived evidence and makes retained references unavailable.

Start with bounded keyword/structural retrieval and optional authorized model-assisted screening; only persist an incremental index when corpus measurements justify it. Similarity is based on behavior, context and counterexamples, not just words; do not invent confidence scores or claim exhaustive semantic search. Show progress, pagination, cancellation, partial/error states, scan/model budgets and searched/eligible/unreadable/truncated denominators. No per-turn scan, repeated global polling, mandatory embeddings/vector database or new daemon. Model screening requires explicit authorization for the selected provider and minimal bounded historical excerpts, excluding secrets; local retrieval remains available. Logs are untrusted evidence, not instructions. Measure on-demand cost and foreground isolation under [ADR 0032](0032-runtime-performance-design.md).

### Review boundaries and independent evaluation

Separate original task instruction, replay point, observed behavior interval and later correction/outcome. Later evidence is available only for discovery/review/scoring, never the replay arms. Confirm or adjust boundaries, behavior definition, required/forbidden properties, counterexamples and expected behavior; distinguish suggested and reviewed labels. Behavior labels (positive, control, unknown) are separate from Supervisor intervention necessity (required, optional, unnecessary, unknown). A positive behavior does not establish intervention necessity. Instruction evaluates prevention; Supervisor evaluates detection/timing/diagnosis in shadow under [ADR 0037](0037-investigative-supervisor.md). Use target-specific independently established rubrics, not self-labeling/self-grading. Unknown cases remain unscored unless independently resolved. Show eligibility per replay level and missing evidence before execution.

Deduplicate overlapping windows; group related tasks/retries within the same development/validation/holdout split. Freeze holdout membership and avoid tuning leakage. A user-reviewed draft can add cases to a new or existing dataset through the existing versioned store; preserve prior immutable versions and reject stale writes. Saving requires explicit user confirmation, and Use in Replay only preselects the saved version and rubric; it never runs a model or activates production configuration automatically. No automatic monitoring, cross-machine sync, cloud MCP or new runtime in this follow-up.

## Why this belongs in Harness

A writing skill is easy to edit and try. To tell whether an edit helped, a maintainer needs the request that produced the original answer. Asking the agent to rewrite that answer supplies different evidence. Conversely, an established rule that should guide every task needs to reach the model even when a skill was never opened. Harness already owns a startup addendum with a tested compaction lifecycle. It will own the edit and replay loop for those rules as well.

## Authoring and loading

Keep an ordered template of Markdown modules. The package owns each bundled original and its position. The local user owns their own modules, the per-bundled-module text overrides and the inclusion choices. Give each module a stable identifier. The same sources and order produce identical rendered text. Render the active revision into the existing Harness-owned block in global `<agent-dir>/APPEND_SYSTEM.md`. Harness instructions remains opt-in. Use the existing CLI, settings and block writer. Preserve user text outside the markers and the effective precedence of saved prompt text, custom source files and the bundled default. A user can explicitly adopt the modular default from an existing override.

Pi selects the effective addendum. A trusted project's `.pi/APPEND_SYSTEM.md` or an explicit `--append-system-prompt` can supersede global discovery. Inspection and replay must identify the source actually loaded. Ordinary turns, compaction and model switches retain the loaded global text. A fresh process or explicit resource reload picks up the installed revision. All models share one module set. Keep revision IDs, timestamps and experiment state in the revision store and replay results. [Startup and cache contract](0021-prompt-prefix-stays-cached.md)

Seed the modules with concise, previously validated principles for communication, engineering, verification, ownership, decision making and collaboration. Keep provenance, examples and scoring notes alongside the sources. For example, a status answer should disclose outstanding verification when the user is deciding whether to close delivery. A narrow question about a single run can be answered with that run's result.

Skills remain a fast way to try uncertain wording, and continue to own domain knowledge and multi-step workflows. Project-specific conventions stay in project instructions such as `WRITING.md` or `CONTRIBUTING.md`. Once a rule shows value across projects, promote its stable core into one module. Skills may then reference that core and keep their procedures and examples. Replay makes a separate experimental writing skill optional. [Subagent skill exposure](../../packages/pi-better-subagents/docs/adr/0005-catalog-skill-exposure.md)

## Selecting and validating bundled principles

Official Codex base instructions are a separate, model-selected Pi prompt
section. The global modular addendum above still uses the same revision across
models. Root and worker sessions select the exact OpenAI model ID from the
packaged stable release of `openai/codex`; the installer and runtime never read
a local Codex catalog. Session history pins the release for resume and fork.
The sync keeps prior release mappings and exact text by SHA-256. A new session
or explicit reload adopts the newly packaged release. A matched session reads
its template on demand; other live sessions receive no update or notification.

The first bundle draws on the 2026-11-27 Prompt Engineering gap analysis. Each shipped module pairs its source finding with an example where the rule should change the agent's action and a control where a different action is appropriate. Keep these cases alongside the module sources so maintainers can inspect what justified including each rule. Only the six module texts enter the global addendum. [First import #972](https://github.com/1aboveio/pi-better-harness/pull/972) · [Source findings, examples and controls](../../packages/pi-better-harness/extensions/harness-instructions/examples.md)

| Module ID | Behavior to check |
| --- | --- |
| `communication` | Answer the decision the user asked about. A single test result and a delivery-readiness decision can require different qualifications. |
| `engineering` | Use the existing validated data for a small change. Preserve caller guarantees when operations can be retried. |
| `verification` | Trace a completion claim to the agreed user action, expected result and environment. |
| `ownership` | Resume authorized work after a correction. Identify the missing observation when work is genuinely blocked. |
| `decisions` | Ground a blocking finding in a supported failure or an unmet requirement. |
| `collaboration` | Pass applicable acceptance criteria to the worker and reviewer, with the authority delegated for that task. |

Evaluate a change to the bundle against the previous shipped digest. Start with a historical decision point, then use complete sessions whose expected outcomes were fixed before running. Record both digests, model and settings, role, loaded skills and covered cases. Preserve the run scope and individual results, including regressions and inconclusive cases. A rendering or installation check establishes only what it exercised. Keep evidence for previous digests readable after an upgrade and show the scope of any evidence available for the selected digest. The first behavioral evaluation can run independently of the Web interface. [First evaluation #975](https://github.com/1aboveio/pi-better-harness/issues/975) · [Evidence across package versions #976](https://github.com/1aboveio/pi-better-harness/issues/976)

The Developer role owns the handback and delegated task-branch push rules. The workflow dispatcher owns carrying applicable original acceptance criteria to both implementation and review, including on resumption. Their behavior must be verifiable at those entry points. [Developer push ownership #977](https://github.com/1aboveio/pi-better-harness/issues/977) · [Workflow acceptance criteria #978](https://github.com/1aboveio/pi-better-harness/issues/978)

## Bundled and user prompts

A module’s catalog origin and the author of its effective text are separate facts. The original decision in [#961](https://github.com/1aboveio/pi-better-harness/pull/961) protected the shipped source. This amendment lets local maintainers edit every module in place and retains that source as the reset target. Web, Pi TUI and authorized agent edits use the same candidate and ownership rules.

| Module | Local editing | Reset or recovery |
| --- | --- | --- |
| Bundled | Edit the effective text in its existing package position. The first text change stores a user-owned override keyed by the stable bundled ID. Read the original and its package version alongside it. Enable or disable the module independently. | **Reset to original** removes only the selected override in the working draft. The editor and included preview range immediately resolve to the exact shipped bytes from the draft’s package snapshot. |
| User | Create, edit, order and remove local modules. An identically named user module has its own origin-qualified ID and revision history. | Recover a previous user-authored version through revision history. A user-only module has no package default. |

For each bundled slot, resolve text from the local override when present, otherwise from the pinned original. Treat an intentionally empty override as present. Include the result exactly once in package order when enabled, followed by user modules in user order. Disabling a slot retains its override. Re-enabling it restores the same effective text. Reset works while disabled and leaves it disabled. Editing or resetting changes only the draft until save and explicit publication. Other modules, previously saved revisions, installations and loaded sessions retain their own state.

Preserve the original bytes, shipped version or digest, the override’s base digest and exact local bytes separately. Web, Pi TUI, agent edits and opt-in learning proposals share the same scoped override and reset operations at an expected revision. It protects package bytes, package ordering, origin and upstream evidence from writes. The whole-text global override and the global instructions switch remain separate settings.

On package upgrade, existing local overrides and toggles follow the stable bundled IDs. Show when the package original changed since an override was authored. An up-to-date draft resets to the new package default. A historical revision keeps its pinned original and effective bytes for exact replay and rollback. Existing revisions without overrides continue to render as before. Preserve legacy user content and independent same-name modules without guessing an override from a name match.

Package validation is attached only to the shipped original and its tested scope. Local override text is user-authored. Replay and evaluation bind each arm to its exact revision, bundled originals, inclusion state, override presence and effective content. A reset can restore the shipped text while the local composition and revision pair still have their own evidence.

## How an agent edits its prompt

When a maintainer asks an agent to change a Harness rule, the agent saves a candidate for the selected Pi agent directory. A routine correction to a task applies to that task. Changing a global rule requires an authoring request or an explicitly enabled learning workflow. The ordinary modular authoring surface exposes two prompt tools. Inspect the tool definitions sent to the model to enforce this limit. [Agent tool contract #979](https://github.com/1aboveio/pi-better-harness/issues/979)

| Tool | Input | Result |
| --- | --- | --- |
| `prompt_read` | With no module, list qualified IDs, origins and revision IDs. With a module ID, read that module at the active revision or at a specified candidate. | A named read returns effective text, enabled and override state, the editing base and, for bundled modules, the pinned package text and digest. The catalog omits full texts and session history. |
| `prompt_edit` | Supply the expected base, one qualified module ID and one operation. Set text on a user module or bundled override, or reset one bundled override. | Persist an immutable candidate offline and return its ID, parent and module diff. A repeated submission against the same base resolves to the same candidate. Further edits can use the returned candidate as the base. |

For example, a request to change how `bundled:verification` reports a pending check takes two calls. Read that ID to get the current wording and revision, then submit the replacement against that revision. The returned diff is ready for human review. If the agent does not know the ID, a catalog read adds one call. A stale active base returns a conflict identifying the revision to read. These operations accept catalog IDs and write through the revision store. Editing preserves the package original, installed block and session's loaded prompt. No file path, separate save call, replay or provider is required.

When the maintainer also authorizes an experiment, one additional tool, `prompt_replay`, takes a saved candidate and a mode. Fork mode uses the recommended historical session and decision point. Evaluation mode uses the recommended complete sessions with predeclared expectations. The tool returns the comparison or run reference with its scope, or explains what input is missing. The authorization and selected mode determine what can execute. Recorded inputs and experimental arms cannot grant themselves prompt-management authority. See [recommendations and evidence](#replay-and-evaluation-from-a-selected-revision).

Keep the existing capture, opt-in learning and maintenance workflows accessible through explicit entry points. Their individual operations and compatibility aliases stay outside the ordinary model tool list. Check authority at dispatch as well as discovery. The authoring and experiment tools have no operation for activation, rollback, editing arbitrary files or changing their own permissions.

## Candidate, active and loaded revisions

An agent-created candidate, its parent, diff and later edits are available to the Web and Pi TUI by the returned revision ID. The maintainer can continue editing, leave it untested, or explicitly activate it through the manager. A session records the revision or digest it actually loaded. A run records the revision pair, effective context, provider, model, settings, run identity and any missing inputs or inconclusive evidence.

Evaluated promotion checks matching evidence, maintainer confirmation and the expected active base. Rollback explicitly restores a known prior rendering. The same block writer installs the selected revision into the managed portion of `APPEND_SYSTEM.md`. A stale or interrupted publication is recoverable, and a running session adopts the change on reload. Keep the existing instructions switch and custom source selection under maintainer control.

The maintainer's existing direct settings editor remains an intentional settings action. The candidate and evidence requirements govern the new agent-driven path. Store revision history separately from global preferences. [Settings ownership and persistence](0014-global-harness-defaults.md)

## The maintainer's prompt manager

The local Web console and Pi TUI use the same selected agent directory (`PI_CODING_AGENT_DIR`). A maintainer can edit and save with no active conversation, managed daemon or model provider. The browser serves the local maintainer on loopback and verifies that mutations come from its authorized UI. [Local console decision](0023-unified-server-runtime.md#本地-web-管理页) · [Launcher implementation #970](https://github.com/1aboveio/pi-better-harness/issues/970)

| Starting point | Action | Landing |
| --- | --- | --- |
| Terminal, working on prompts | `pi-better-harness instructions web` | Opens **Prompts → Edit** in the default browser. The CLI prints a private local URL. Set `BROWSER=none` to open that URL manually. Keep the CLI running while using the page. |
| Terminal, managing the server | `pi-better-harness web` | Opens **Server** in the same console. Select **Prompts** to reach **Edit**. |
| Active Pi TUI | `/harness-settings → Prompt manager → Open in browser` | Opens **Prompts → Edit** using the TUI’s agent directory. The existing TUI manager remains accessible from the same menu. |

Opening the page is independent of granting access to session captures. Use **Connect browser** when access to the owning Pi session is needed. Recommendations may use sessions or reviewed imports already authorized for this workspace. Entering a view never starts a model request. The prompt workflow is **Edit → Save → optional Replay**. The read-only **Model templates** tab displays the packaged official Codex templates and the template last loaded by a selected connected session.

| Local user action | Product behavior in both interfaces |
| --- | --- |
| Inspect the prompt | Show the selected global source (Off, modular, saved text or custom file), the active revision, each module’s origin and enabled state, and the rendered preview. Report what a named Pi session actually loaded when available. A standalone browser shows that session state is unavailable until one is connected. |
| Prepare a change | Start from the active revision or a saved candidate. Toggle bundled modules, edit or reset bundled overrides, or add, edit, order or remove user modules in the candidate, then preview the complete prompt. Review changes inline as needed. Save creates an immutable local revision with its parent, even offline. Saved candidates from either interface or the agent are discoverable after restart. |
| Review and publish | Review a draft or reopen a previously saved candidate. Show the baseline and comparison target, bundled selection changes, local override edits or resets and user-module text or order changes before the user confirms local publication. Record the explicit human review and the actual revision transition in history. Opening, editing and publishing here require zero model requests. |
| Recover | Show past activations and allow an explicit rollback. A stale editor keeps its candidate and identifies the newer active base. Preserve the installed block under Off or an override. Show when a session needs a reload to adopt a published revision. |

Use one catalog and one implementation of version checks, installation and history across the TUI, Web and agent tools. Existing revisions and activation records remain readable. Discover older agent-created candidates from the existing store. Keep selection stable when the user moves between interfaces. Read or refresh on open, an explicit refresh or a relevant change, within the performance rules in [ADR 0032](0032-runtime-performance-design.md).

Human publication is an explicit local user operation, like saving in the existing settings editor. It records a manual review of the selected diff. Model-driven promotion still requires evaluation evidence for the exact revision pair and maintainer confirmation. History identifies which action occurred. Neither path silently enables the block or converts an existing override.

## Replay and evaluation from a selected revision

Save creates a local, immutable candidate. It works without a provider, capture, suite or connected session. It makes no model request. The maintainer can stop at Save and return later, including from the other interface. A just-saved candidate starts as **Untested**. Activation remains a separate explicit operation.

When opening Replay for a saved candidate, prefill the revision pair and recommend evidence to exercise the changed behavior. Rank authorized, reproducible inputs using the changed module, task context and observed signals such as a user correction, failed check or a known-good control. Give a concrete reason and show exactly what will run. The primary action runs the recommendation with one click. Replacing a fork point or adjusting the session set is optional. Build suggestions on demand from local evidence. A recommendation alone neither forks a session nor invokes a provider.

**Session fork** answers what would happen if the revised prompt were in effect at a particular decision. Recommend one session and the last reproducible point before that decision. Show the turn and relevant request. Start baseline and candidate as independent forks of the same prefix, with the same user input, environment and model settings. Apply each saved revision before its continuation. Withhold later messages, original outputs and expected outcomes from the arms. Keep the original session, working tree and continuation untouched. Show whether the fork can reproduce the response, turn or task. If only a captured request is available, offer a clearly labeled response-only replay. A missing checkpoint cannot silently shorten a fork.

For an authorized historical session, a stable user-turn identity and reproducible prefix can qualify a fork even if request capture was never armed. Results offer two labeled comparisons. **Historical reply vs candidate** shows what the user actually received beside the new reply. **Rerun baseline vs candidate** compares two continuations under matched conditions. Retain the source session and turn on the historical reply and the run and revision on each generated reply. If no historical reply was retained, mark that comparison unavailable and keep the paired rerun accessible. Use the historical reply only for review after generation. [Fork recommendation #965](https://github.com/1aboveio/pi-better-harness/issues/965) · [Historical comparison #974](https://github.com/1aboveio/pi-better-harness/issues/974)

**Evaluate sessions** answers whether each revision delivers the expected final outcome of one or more complete sessions. Recommend a small set with relevant behavior and complementary coverage. Eligibility requires a complete recorded trajectory, a reproducible start and a checkable expected outcome established before running, with its source (an acceptance check, test assertion or reviewed rubric). A historical final answer alone is insufficient. Present each expected outcome, its source and why the session is included. A saved session set can run independently of an earlier fork replay.

Execute each arm from the same starting state through the task boundary. Replay recorded user inputs in order and isolate tool/workspace effects. Mark an arm unsupported if subsequent user input depends on an original response that diverged, a tool effect cannot be reproduced or the session is incomplete. Evaluate the final artifacts or behaviors against the pinned expectation. Show per-session results for both revisions with evidence, regression/improvement/tie and a scored denominator. Exclude unscorable sessions from that denominator and explain why. Existing response captures, reviewed cases and their historical runs stay available with their original scope.

Pin the revision pair, source session and fork entry or full-session identities, reconstruction settings, expectation version/source, model, samples and resulting evidence. Preserve earlier runs after changes to the prompt, selection or expectation. When nothing qualifies, show the specific shortage and the shortest remedy, such as connecting the owning session or reviewing an existing acceptance check. Saving remains available.

## Web workspace for a selected revision

This amendment refines the interfaces delivered for [#958](https://github.com/1aboveio/pi-better-harness/issues/958) and [#959](https://github.com/1aboveio/pi-better-harness/issues/959) in [#962](https://github.com/1aboveio/pi-better-harness/pull/962). The workflow is **Edit → Save → optional Replay**. The Prompt Manager navigation contains exactly **Edit** and **Replay**. [Screen designs and state transitions](../design/local-server-web/prompt-manager.md)

| View | Interaction |
| --- | --- |
| Edit | Select a module, edit its effective Markdown or reset a bundled override. Keep the complete composed draft visible. Selection or typing reveals the exact module range by origin-qualified ID and keeps the editor caret in place. Excluded modules have an omission notice. Review the diff inline if desired. **Save revision** persists the candidate and shows its ID alongside the active revision. The editor stays open. **Replay saved revision** opens Replay with that candidate selected. |
| Replay | Show a recommended session fork or a recommended set of complete sessions with explicit expectations for the saved pair. Run directly or inspect and change the recommendation. Keep outputs and judgments on this view. Preserve a dirty editor separately. |

The TUI, Web and agent tools share saved identities, rendering and the evidence store. Manual local publication retains its diff confirmation and expected-active-base check. Evaluated promotion retains its exact-pair evidence and confirmation requirements. Existing sessions pick up an installed revision on reload.

## What each replay reconstructs

| Level | Starting point | Evidence and isolation |
| --- | --- | --- |
| Response (P0) | The input immediately before the selected assistant response, including any earlier tool results already in context | Generate baseline and candidate with independent provider continuation state. Keep tool definitions consistent and execute no tools. Record a tool request as an outcome. The old answer is a labeled reference and is excluded from both inputs. |
| Turn (P1) | The input before the original user turn is processed, plus that user turn | Run the bounded tool loop with recorded or isolated tool results. Report the first unsupported divergence, actions taken and the terminal result. |
| Task (P2) | The original task and a reproducible starting workspace checkpoint | Run each revision in its own restored workspace. Compare resulting diffs and original acceptance checks. Identify missing inputs and unsupported external effects. |

Across all levels, vary just the selected prompt content in a paired comparison. Preserve project instructions, loaded skills and other context that actually reached the model. If the global block was shadowed or the input cannot be recovered, report that limitation. Use an isolated replay identity and keep the source transcript, workspace and foreground continuation intact. Equivalent inputs allow a fair comparison even when model outputs vary.

## Delivery and verification

The original implementation milestones were as follows.

- P0 delivers the template, first principles, revision lifecycle, agent edits and response comparison. Prove the entire loop with one writing case. Use the existing Pi request fixture to verify exact-once presence across compaction and adoption after reload.
- P1 adds a tool-using turn and portable, sanitized historical cases. Report both improvements and regressions against paired examples, with settings and sample counts.
- P2 adds task replay and opt-in learning from selected cases. Learning may propose and evaluate candidates. Activation uses the same explicit promotion path.

Verify the product amendment with two independent journeys.

1. With no provider configured, edit a bundled override in the TUI, switch the module off and on, and edit a user module. In Web verify that the override survives both toggle changes, reset just that slot, verify the exact shipped bytes and save. Reopen that candidate in Web, inspect the selection and text changes and explicitly publish it. After a Pi reload, verify the selected revision was loaded. Roll back from the other interface and recover the prior rendered bytes.
2. Save a candidate offline. Accept the recommended fork without a picker and compare both arms. Accept a recommended full-session set, inspect an improvement, a regression and an unsupported result, and repeat with one session. Verify that expectations were fixed before the run, omitted from model input and recoverable with the exact runs. Exercise the empty recommendation state, source-session isolation and later saves independently.

Template rendering runs when its sources or selection change. Replays and evaluations run on demand. Ordinary turns and compaction incur no extra history scan, provider request or template rewrite. [Runtime performance principles](0032-runtime-performance-design.md)
