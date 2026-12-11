# Discover cases

In the local Web Console, open **Experiments → Datasets → Discover cases**. Describe the behavior and optionally narrow the search to a native session ID, exact workspace, issue reference, model, recorded role or UTC date range. Inspect the original instruction, the observed entries and the proposed replay point. Later messages are review and scoring evidence. Review a behavior label and Supervisor intervention separately. Confirm a seed and edit the required evidence or counterexamples before expanding. Filter results by their proposed label. Reviewed selections stay available as the results and scope filters change. The discovery view does not write a dataset version.

Local matching uses text and recorded tool sequences. A repeated check after a pass can suggest a positive. A repeated check after a recorded change or failure can suggest a control. Inconclusive matches stay unknown. Results are proposals. Search only uses the Console's native agent directory, applies filters on each inspection, and requires no model calls. A role filter excludes branches without recorded role provenance and reports sessions with missing provenance in coverage. A known session ID restricts body reads to that ID. Short listings, changed files, large files, unreadable files and time limits can reduce coverage. Retry starts a fresh attempt with the same search inputs.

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
- `inspect` returns `{reference,workspace,rows,points,gaps,eligibility,original}` and validates scope, ancestry, native history revision and the cutoff again. When adjusting `replayEntryId`, use its returned `reference`; the source entry and cutoff both change. Call `inspect` again when committing reviewed references. Treat a rejected or unavailable reference as a blocked source. `rows` contains bounded review excerpts, including redacted tool names and supported targets. Keep those excerpts out of the versioned store and provider payloads.
- `mountDiscovery({content,read,action,onSelectionChange?})` from `lib/discovery-ui.mjs` emits reviewed selections as `{candidate,filters,label,intervention}[]`. `label` uses `positive`, `control` and `unknown`. `intervention` uses `required`, `optional`, `unnecessary` and `unknown`. Group related cases by `candidate.taskGroup`. The callback receives proposals and reviewed annotations, with persistence and final authorization owned by its consumer.
