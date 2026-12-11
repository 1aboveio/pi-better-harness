# Discover cases

In the local Web Console, open **Experiments → Datasets → Discover cases**. Describe the behavior and optionally narrow the search to a native session ID, exact workspace, issue reference, model, recorded role or UTC date range. Inspect the original instruction, the observed entries and the proposed replay point. Later messages are review and scoring evidence. Review a behavior label and Supervisor intervention separately. Confirm a seed and edit the required evidence or counterexamples before expanding. Filter results by their proposed label. Reviewed selections stay available as the results and scope filters change.

Local matching uses text and recorded tool sequences. A repeated check after a pass can suggest a positive. A repeated check after a recorded change or failure can suggest a control. Inconclusive matches stay unknown. Results are proposals. Search only uses the Console's native agent directory, applies filters on each inspection, and requires no model calls. A role filter excludes branches without recorded role provenance and reports sessions with missing provenance in coverage. A known session ID restricts body reads to that ID. Short listings, changed files, large files, unreadable files and time limits can reduce coverage. Retry starts a fresh attempt with the same search inputs.

## Review and save a dataset

1. Keep cases after inspecting them. Set the replay point in the conversation inspector before opening **Review dataset draft**.
2. Choose a new dataset or the current version of an existing dataset. Review the observed window, replay cutoff, labels, task groups and splits. Under **Instruction Replay rubric**, record the expected behavior and any independently checkable decision text. Supervisor Replay uses the reviewed intervention requirement. Unknown cases stay unscored.
3. Select **Check draft sources**. Resolve unavailable sources, overlapping windows, or conflicting splits before you confirm and save. If another write advances the selected dataset, choose its current version and review again.
4. Open the saved version in **Datasets**. Use **Use in Instruction Replay** or **Use in Supervisor Replay** to select the version and its target-specific rubric. Replay shows which historical inputs it can reconstruct. Run confirmation is a separate action in Replay.

Each append leaves earlier versions available. If a source is deleted, its saved case shows **Source unavailable**. **Dataset annotation** remains available for manual cases.

## Review from local Pi

From the workspace whose history you want to review, launch interactive Pi with `pi -e /path/to/pi-better-harness/extensions/case-discovery/index.ts`. Use the installed package directory or the path to the extension in this checkout. For example, ask Pi “Find where the agent reran tests after acceptance passed. Show me the evidence and prepare a development dataset draft.”

The `review_native_cases` tool uses your Pi agent directory and the current workspace. Pi displays bounded historical excerpts in the local editor and returns case metadata to the model. Review the evidence, then tell Pi which cases, labels, replay points and splits to keep. When ready, ask Pi to save the draft, review the frozen summary, and approve the confirmation dialog. The resulting version is available in the Web Console for the same agent directory.

## Local service contract

`createCaseDiscovery(sources, scope)` from `lib/case-discovery.mjs` uses `consoleExperimentSources(canonicalAgentDir, scope)` from `lib/console-experiment-sources.mjs`. A host supplies its authorized agent directory and scope. Browser data and model inputs cannot select the agent directory. Web Console uses `POST /api` with the existing local Console token and origin, `action: "experiments"` and the operation below.

| Service method | API operation | Input |
| --- | --- | --- |
| `start(args)` | `discover-start` | `{definition, filters, mode?, seed?, budget?}` |
| `status(id)` | `discover-status` | `{id}` |
| `cancel(id)` | `discover-cancel` | `{id}` |
| `page(id, options?)` | `discover-page` | `{id, cursor?, size?, label?}` |
| `inspect(args)` | `discover-inspect` | `{reference, filters, replayEntryId?}` |
| `original(args)` | `discover-original` | `{source: {sessionId, branchId, entryId}}` in the Console. Direct callers also supply `source.scope` and may supply `workspace`. |

`definition` contains `behavior`, optional `requiredEvidence` and optional `counterexamples`. `filters` is an explicit object, with `{}` selecting all history available to this local Console. Fields are `workspace`, `sessionId`, `issue`, `since`, `until`, `model`, `role`. Filters combine with AND, and the date range is start-inclusive and end-exclusive. `mode` is `discover`, `similar` or `controls`. Expansion can bind the confirmed seed as `{reference, filters, label}`. The seed's filters bind its original scope, and the new filters apply to retrieval. The budget keys are `logs`, `bytes` and `wallTimeMs`. The defaults are 64 logs, 8 MiB and 4 seconds, with hard maxima of 128 logs, 16 MiB and 10 seconds. Individual logs are capped at 2 MiB. Enumeration also has a fixed entry cap.

Start, status and cancel return `{id,status,mode,budget,coverage,partial,method}`. Status is `running`, `complete`, `cancelled`, `budget-exhausted` or `error`. Seed validation runs after the job is registered and can be cancelled. Invalid or unavailable native seed evidence stops that job with `error`. `coverage.seedReads` counts attempted seed log reads separately from `coverage.examined`. Both count toward `budget.logs`, and `coverage.bytesScanned` includes both. `page` adds `{candidates,unavailable,nextCursor}`. An optional `label` selects `positive`, `control` or `unknown` before pagination. Start at `0` when changing the label and use the returned cursor for the same attempt and label. Candidates contain `id`, `reference`, `taskGroup`, `proposedLabel`, `reason`, `at`, and matching clues. Jobs are owned by the service instance, capped and retained briefly in memory. Call `close()` when the owning host closes.

## Reviewed case handoff

- `reference` is `{version:1,source,workspace,window,revision}`. `source` is the existing `{scope,sessionId,branchId,entryId,cutoff}` Replay source. `window` has native entry IDs for `instruction`, `start`, `end` and `later`. Only `source` is the Replay input. The window IDs and later excerpts belong to review and scoring.
- `inspect` returns `{reference,workspace,taskGroup,rows,points,gaps,coverage,eligibility,original}` and validates scope, ancestry, native history revision and the exact cutoff. When adjusting `replayEntryId`, use its returned `reference`. Both the source entry and the cutoff change. The draft service uses `verifyReview` to apply the same checks to a batch without building excerpts or reconstructing Replay inputs. Treat a rejected or unavailable reference as a blocked source. `rows` contains bounded review excerpts, including redacted tool names and supported targets. Keep those excerpts out of the versioned store and provider payloads.
- `mountDiscovery({content,read,action,onSelectionChange?})` from `lib/discovery-ui.mjs` emits reviewed selections as `{candidate,filters,label,intervention}[]`. `label` uses `positive`, `control` and `unknown`. `intervention` uses `required`, `optional`, `unnecessary` and `unknown`. Group related cases by `candidate.taskGroup`. The callback receives proposals and reviewed annotations, with persistence and final authorization owned by its consumer.
- `review-draft` accepts `{name, reviewer, previous?, cases}`. Each case supplies `{reference, filters, label, intervention, split, taskGroup?, expected?, contains?, excludes?}`. It returns source coverage, conflicts and a confirmation ID when the draft is eligible. `save-draft` accepts `{id, confirmed:true}`. It revalidates the sources and destination before committing to the existing store. Draft confirmation IDs are local to the host and expire. For a saved collection, `rubric` pins the Instruction rubric and `supervisorRubric`, when present, pins the Supervisor rubric. Legacy collections use their existing rubric for both targets.
