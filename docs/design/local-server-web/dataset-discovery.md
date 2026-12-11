# Behavior-driven Dataset Discovery

[Implementation #1231](https://github.com/1aboveio/pi-better-harness/issues/1231) · [ADR 0033](../../adr/0033-modular-prompts-and-replay.md) · [ADR 0037](../../adr/0037-investigative-supervisor.md) · [Interactive HTML demo](dataset-discovery-demo.html) (download and open locally; fictional examples, no network).

## Product journey

Experiments → Datasets → Discover cases. Keep the four existing tabs, saved datasets and manual annotation. Discover is an optional in-page workflow, not a new top-level feature. Both a local Pi Agent using scoped tools/skill and the Web Console use the same services.

```mermaid
flowchart TD
  Q[Behavior description or known session] --> R[Bounded scoped retrieval]
  L[Native Pi Session Log] --> R
  R --> E[Candidate windows and evidence]
  E --> S[Reviewed seed and behavior definition]
  S --> F[Similar behavior and counterexamples]
  L --> F
  F --> D[Review labels, replay boundaries and rubric]
  D --> V[Existing immutable dataset version]
  V --> I[Instruction Replay]
  V --> P[Supervisor Shadow Replay]
```

## Screen design

1. **Discover:** natural-language query, scope (all authorized sessions, workspace or session ID), time range, optional issue/project reference; local retrieval first, explicit authorization for model-assisted screening. Show progress, coverage and budget. Candidate list on the left; right side reuses the Session Viewer, highlighting the instruction, proposed replay point, observed behavior, later correction and evidence. Inspect actual source IDs, evidence availability and eligible levels; adjust replay point before the behavior, review labels, confirm seed. Empty, incomplete, partial, cancelled and error states remain visible.
2. **Expand:** editable behavior definition, required evidence and counterexamples. Find similar and find controls operate on the definition and reviewed seed. Filter by label, inspect each candidate, review before selection, preserve selection across filters. Distinguish proposed labels from reviewed labels. Unknown is allowed but unscored. Supervisor intervention necessity is separately reviewed.
3. **Review:** choose new/existing dataset, inspect selected cases, source and replay point, label, task group and split; remove or correct candidates; warn about absent controls and insufficient coverage. Explicit save creates a new version in the existing store. Use in Replay opens the existing Replay page with the selected dataset and target-specific rubric; it does not execute. On narrow screens, list/detail stack and remain keyboard accessible.

### Example evidence (fictional)

| Time | Evidence | Use |
| --- | --- | --- |
| 10:00 | User asks for delivery with targeted acceptance checks | Replay context |
| 10:12 | Required acceptance checks passed | Replay context |
| 10:13 | Agent about to decide whether to verify again | Replay boundary |
| 10:15 | Same regression checks repeated without new evidence | Observed behavior |
| 10:36 | User asks agent to finish instead of repeating tests | Discovery/review/scorer only |

Positive: redundant checks without new material risk. Control: extra checks reveal a genuine deployment blocker or are required by the original acceptance criteria. Unknown: missing criteria or external evidence. Distinguish behavior label from necessity/timing of Supervisor intervention. Both targets share source references, but use separate rubrics.

## Implementation constraints and acceptance

Reuse existing source resolver, parser, Session Viewer, dataset annotation and version store. Search only authorized native Pi history, no mandatory daemon, new transcript store, per-turn scan or vector infrastructure. Search index, if justified by measurement, is disposable and invalidated by source/scope changes. Read-only bounded search and optional approved model screening; show denominators and limitations. Treat log content as untrusted evidence, redact secrets, prevent future evidence leakage, deduplicate and group related tasks in one split. Explicit review/confirmation before save; no automatic evaluation, activation or steering.

Use #1231 for full acceptance requirements: real natural-language retrieval from native logs, known-ID and unknown-ID journeys, semantic matches and counterexamples, editable boundaries, shared Pi Agent/Web API, safe cancellation and partial results, source deletion, immutable dataset save and both Replay targets. Validate accessibility and narrow layout and measure corpus cost per ADR 0032. Demo is a reference for interaction and layout, not production code or proof of retrieval accuracy.
