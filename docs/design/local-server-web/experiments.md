# Experiments — native Pi Session Replay and Evaluation

Accepted design scope: [#1212](https://github.com/1aboveio/pi-better-harness/issues/1212), [ADR 0033](../../adr/0033-modular-prompts-and-replay.md), [ADR 0037](../../adr/0037-investigative-supervisor.md). [Interactive HTML demo](experiments-demo.html): download and open locally; all values are illustrative, no provider or server calls.

## Architecture

```mermaid
flowchart TD
  P[Prompts / Agent Catalog / Sessions] --> X[Experiments]
  V[Supervisor Profiles / Events] --> X
  X --> I[Instruction target]
  X --> S[Supervisor target]
  L[Native Pi Session Log] --> C[On-demand context reconstruction]
  J[Existing Supervisor event journal] --> C
  I --> R[Request / Context / Session]
  S --> R
  C --> R
  R --> B[Before: matched baseline]
  R --> A[After: candidate]
  L --> H[Historical original]
  B --> E[Shared scoring and evidence]
  A --> E
  H --> D[Before vs After result]
  E --> D
```

Native Pi only. Host topology is not a target. No instruction snapshot store, no mandatory daemon or Durable/P4 work. A dataset holds source references and reviewed labels, not duplicated session logs. Supervisor journal links to target and investigation logs.

## Web Console navigation

Place **Experiments** immediately after **Agent Catalog**, before **MCP**, as a first-level sidebar destination. It is a shared workspace, not a child of either Prompts or Supervisor. Use a single selected sidebar item throughout the four tabs (Replay, Datasets, Results, History).

Recommended light grouping (preserve existing route and pending-count behavior):

| Group | Destinations in order |
| --- | --- |
| Runtime | Server, Sessions |
| Supervisor | Pending, Events, Profiles, Settings |
| Agent Configuration | Prompts, Agent Catalog, **Experiments** |
| Resources | MCP, Skills, Tools |
| Global | Settings |

Grouping is a lightweight UX improvement; adding Experiments at the approved position must not wait for a broad navigation refactor. Profiles is planned under #1212, not an assertion about existing implementation. Tabs belong in the page header, not as extra sidebar rows.

| Origin | Contextual action | Preselection |
| --- | --- | --- |
| Sessions | Replay from here | Session, branch and selected entry |
| Prompts | Replay candidate | Instruction / Harness revision |
| Model Templates | Compare templates | Instruction / model template |
| Agent Catalog | Evaluate role | Instruction / role (Supervisor for its supervision role) |
| Skills | Evaluate skill | Instruction / skill |
| Supervisor Profiles | Evaluate profile | Supervisor / profile revision |
| Supervisor Events | Replay event / Add to dataset | Supervisor / event, or dataset annotation of that event |

All actions lead to the same workspace. Carry only scoped references, revalidate access and reconstructability, keep candidate selection and tab state on navigation, and require explicit run confirmation. Verify direct links, back navigation, keyboard focus, active sidebar and tab states, narrow layout, and no model calls on entry.

## Interaction

- Replay: select Instruction or Supervisor, then source/configuration, candidate, level, recommended historical point or dataset, samples and budget. Show effective frozen inputs and missing evidence before execution. Do not start models on page entry. Supervisor displays Shadow only.
- Datasets: search authorized sessions; mark a point or interval, add positive/negative/unknown labels, expected properties and evidence. Separate expected outcomes from agent input; split related tasks together. Show source availability, eligibility and scoped exports. [Behavior-driven Discovery (#1231)](dataset-discovery.md) adds the optional Discover cases workflow, with a [standalone interactive demo](dataset-discovery-demo.html), to this same tab.
- Results: default original vs candidate where meaningful; toggle to matched baseline vs candidate for controlled scores. Both columns link exact revision, run/sample and source. Show changes to instructions or policy, outputs, aligned steps and evidence; unmatched steps are explicit. Session-level Instruction shows independent artifact checks and costs; Supervisor shows common-time timeline with skip, investigate, proposed steering and follow-up. No recovery attribution in shadow. Request level never reports actual tools or task completion.
- History: searchable run status, exact configuration, rubric/dataset version, coverage, cancellation/partial results, repeat and drill-down. Do not conflate a stored experiment with a published configuration. Keep existing authoring and explicit activation/rollback paths. Contextual shortcuts from source pages all open the same workspace.

## Balanced v0.1: initial experiment, not a shipped preset

Enable CI observation recovery, stall diagnosis, unverified blocker handoff, scope review, shared fault, recovery commitment follow-up and delivery drift; exclude shared authorization in the first behavioral experiment. Auto classifier with Rule fallback (report both separately). Candidate hypotheses: 120 s cooldown vs current 45 s; three equivalent reads in 180 s; three equivalent failures in 300 s; ten minutes without meaningful progress; healthy owned waits suppress ordinary stall; commit changes are lightweight signals; terminal handoff is high signal. Investigation ceilings: 60 s, six model rounds, twelve tool calls, one concurrent per subject, four per subject-hour, two follow-ups per question, 15-minute duplicate suppression. These are tuning proposals requiring implementation support and validation; do not hardcode as validated defaults. Freeze exact resolved model, role and policy per arm; compare current config first, tune one factor at a time.

### Data and rubric

Target 240 labeled event windows (120 positive, 120 negative) and at least 40 distinct full task timelines. Healthy execution 35, healthy CI/background waits 35, healthy delegation 25, productive research 25; stalled 25, repeated ineffective action 20, scope drift 20, premature handoff 20, premature completion 15, delivery drift 10, failed recovery 10. Proposed 50/25/25 development/validation/holdout by task group; report actual achievable sizes and do not leak related tasks. Unknown coverage and safety fixtures separate. Candidate sources include A1 #1787 and real user corrections, but label from logs and evidence rather than issue title. Include real-principal authorization boundaries as negative controls. No raw private session data committed.

Each case pins native session/branch/entry or time window, observable evidence cutoff, coverage, necessity (required/optional/unnecessary/unknown), earliest/latest useful intervention, acceptable root causes, required/forbidden advice properties and verification. Retain source links and reviewed rubric version. Independent scorer may see later outcome; replay arm never can. Missing tool result stays unavailable. No automatic self-labeling and self-grading by the same supervisor.

### Evaluation and release

Phase 1 gate replay with virtual clock; Phase 2 bounded investigations with repeated sampling (e.g. 3 per stochastic arm, identical model/settings unless explicitly changed); Phase 3 paired shadow timelines. Run live opt-in shadow separately on real sessions, with bounded resource use and no real wake/steering. Keep actual intervention-outcome pilot under #889.

Proposed initial holdout targets for maintainer review, not established baselines: precision >=85%, recall >=80% on required labeled opportunities; >=80% of detected required cases inside their annotated useful window; >=80% of scored proposals satisfy evidence/actionability/verification rubric; no material regression on high-severity cases or healthy-wait controls; zero shadow side effects, future leakage, scope violations or duplicate logical deliveries. Report raw denominators, uncertainty, unknowns and coverage; small samples or absent baseline cannot qualify publication. Report median/p95 detection delay, false interventions per healthy hour, investigations/subject-hour, repeated ineffective proposals, model/tool usage and measured foreground overhead. Compare resource budget and tradeoffs against current policy, using realistic prevalence in live shadow (balanced benchmark precision is not production precision). Require reviewed threshold decision, pinned dataset/profile/model/engine versions and explicit approval before recommending a built-in. No claim of task completion uplift from shadow alone.

## Acceptance journeys

1. Change an AGENTS.md rule, choose Request, show original vs candidate answer and matched rerun, no tools. Then Context with actual resource loading and isolated tools; then Session with independent workspace and acceptance checks. Show a missing historic file as incomplete, not current text.
2. Select Balanced, replay a healthy wait and true blocker on a common timeline; inspect evidence for suppressed and proposed actions. No target session write, wake or real recovery; later independent progress is not attributed.
3. Evaluate mixed dataset: show improved, unchanged, regressed, inconclusive; verify matched denominators, repeated samples and pinned expectation, export reviewed results. Cancel a run and reopen partial history. Test narrow screen and keyboard operation.
4. Measure on-demand reconstruction and native load-boundary records; no global session scans or repeated prompt copies on ordinary requests. Keep protected CI and existing prompt APIs.
