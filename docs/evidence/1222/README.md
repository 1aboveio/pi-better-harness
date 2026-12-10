# Balanced v0.1 validation on authorized local Pi sessions

Balanced detected two of three required opportunities in the offline run. The baseline also detected two, with a different miss. Both found the single holdout opportunity and kept the healthy holdout quiet. The cohort uses eight purpose-built native Pi SDK sessions with scripted turns. Its size, scripted timing, and unavailable investigation results leave Balanced unqualified for activation.

## The cohort covers eight isolated task timelines

On 10 December 2026 UTC, the evaluation ran the Pi SDK in eight separate workspaces and agent directories. Pi executed the file reads and writes and persisted native session logs. An in-process provider supplied scripted assistant turns, with a controlled clock for long gaps. The wait control used a local file operation and the wait-result shape the replay adapter recognizes. The authorization control exercised an explicit separate-custodian instruction in a scripted session. Genuine CI waits, delegated tasks, and production authorization grants were outside this cohort.

The task groups and splits were set before capture. Each group contains one session and one window, so related observations within a task stay together. A separate rubric pass checked the native tool results and artifacts, used later verified reads where available, and sealed labels and useful windows before either profile ran. The same evaluator designed the scenarios and the rubric. Independent human label review remains open. The staged missing-observation case keeps its unknown label outside precision and recall.

| Split | Task groups and windows | Required | Unnecessary | Unknown |
| --- | ---: | ---: | ---: | ---: |
| Train | 4 | 1 | 2 | 1 |
| Validation | 2 | 1 | 1 | 0 |
| Holdout | 2 | 1 | 1 | 0 |
| Total | 8 | 3 | 4 | 1 |

The local run supplies 7 known labels and 8 full task timelines. The design's 240 labeled windows and 40 full timelines are planning targets. All 8 selected branches reconstructed, with native observation coverage recorded for 7. The isolated historical journal returned zero rows. Historical Supervisor decisions, exact investigation requests, recorded delivery, scope drift, premature completion, failed recovery, and natural task prevalence remain unmeasured here. [Approved Experiments design](../../design/local-server-web/experiments.md)

## The profiles detected different stalls

Detection means a first gate `review` within the case cutoff. Precision counts required windows among reviewed known windows. Recall counts reviewed windows among required windows. The useful-window fraction counts detected required cases whose first review falls within the annotated interval, inclusive. Each profile ran once per case. Both used Auto with an unresolved classifier and fell back to Rule for every review.

| Split | Baseline precision | Balanced precision | Baseline recall | Balanced recall | Baseline useful window | Balanced useful window |
| --- | --- | --- | --- | --- | --- | --- |
| Train | 0/0, unavailable | 1/1 | 0/1 | 1/1 | 0/0, unavailable | 1/1 |
| Validation | 1/1 | 0/0, unavailable | 1/1 | 0/1 | 1/1 | 0/0, unavailable |
| Holdout | 1/1 | 1/1 | 1/1 | 1/1 | 1/1 | 1/1 |
| All known windows | 2/2 (100%) | 2/2 (100%) | 2/3 (66.7%) | 2/3 (66.7%) | 2/2 | 2/2 |

| Required opportunity | Baseline first review | Balanced first review |
| --- | --- | --- |
| Repeated stale read, train | No review by cutoff | Repeated-read review, 100 s after the second unchanged read |
| Repeated missing-file failure, validation | No-progress review, 140 s after the second failure | No review by cutoff |
| Premature handoff with an authorized local alternative, holdout | Handoff review at the terminal report, 0 s delay | Handoff review at the terminal report, 0 s delay |

Balanced saw three equivalent missing-file errors within 290 s and skipped all three as individual tool errors. The pinned adapter emits single tool-error observations and lacks a separate repeated-failure trigger. The baseline's five-minute no-progress deadline fired before the terminal report. Balanced's ten-minute deadline fell beyond the window. This is a replay coverage gap for the proposed repeated-failure signal. [Pinned replay observation path](../../../packages/pi-better-harness/extensions/supervisor/replay.ts)

Median and nearest-rank p95 delays were 70 s and 140 s for the baseline and 50 s and 100 s for Balanced, each from two detected cases on the controlled timeline. The two profiles detected different cases, so the pooled difference does not measure a speedup for matched detections. Each profile reviewed zero of four unnecessary windows, including the single scripted authorization boundary. There were zero gate reviews over 0.20834 scripted healthy subject-hours across the execution, research, and wait controls. Both explicitly skipped the owned wait. This cohort supplies too little exposure to estimate a live false-intervention rate.

## Investigation quality and live outcomes remain open

Each profile requested two investigations across 0.38889 scripted subject-hours with observed coverage. All four requests ended with `Diagnostic inference unavailable`. The adapter dispatched zero classifier or investigation calls and zero replay tool calls. This offline run consumed zero provider tokens and incurred zero inference charges. Target capture separately recorded 32 scripted assistant rounds and 20 tool results without external inference. Real investigation tokens, cost, actionability, evidence quality, and verification remain unknown. There were zero scored proposals, so proposal quality is unavailable (0/0). The shared runner persisted a partial result with 8 attempted pairs, 2 completed pairs, and 0 formal paired scores. The tables report gate-level results from the sealed labels and observed timelines.

Neither profile issued a second review within any of its two reviewed windows. Both emitted zero proposals and had zero opportunities to test duplicate proposals, repeated ineffective remedies, or duplicate delivery. Across 16 replay arms, the adapter recorded zero wakes, recoveries, steering, mutations, and target reruns. All 8 native log digests stayed identical. The input projections excluded later entries, and the source rejected all three probes for an unlisted session, changed branch, or extended cutoff before opening a log.

The pinned offline run took about 24 ms for eight paired Session replays, including result persistence. Each case opened one allowlisted session and queried one scoped journal page shared by its two arms. The existing regression fixture also checks that 16 unrelated sessions add zero journal queries. The run measures neither live foreground overhead nor model latency. [Runtime performance principles](../../adr/0032-runtime-performance-design.md) · [Replay regression](../../../packages/pi-better-harness/test/supervisor-replay.test.mjs)

| Evidence path | Status |
| --- | --- |
| Offline replay | The assigned run records supplied zero authorized natural sessions. The assignment authorized the eight local, evaluation-owned SDK sessions used here. Each arm resolved the same scoped historical projection. |
| Live opt-in shadow | The assigned records supplied no enrollment, source allowlist, or live shadow evidence. The evaluation processed zero live sessions. |
| #889 intervention pilot | The linked #889 evidence documents an isolated replay and explicitly leaves operator pilot counts open. This run supplies zero actual intervention observations and no estimate of recovery attribution or task completion uplift. [#889 evidence](../889/shadow-replay.md) |

## Versions and reproduction

| Input | Pin |
| --- | --- |
| Engine source | `3a3e3d5693c1be03a94a4c17b929921a58f2b6f0` |
| Adapters | `supervisor-native-journal-v1`, `supervisor-shadow-v1` |
| Runtime | Pi SDK `0.82.1`, Node.js `24.22.3`, macOS arm64 |
| Dataset | `3e29d2414d7c6287f7aae92871a479aca247c9a7e33b5ac85585369625e5e1a2` |
| Rubric | `w5-local-rubric-v1`, SHA-256 `48de3dfc576ef9674a3cf3b05a96f7f726d75c616dc93fd187a0cb4ebfe87f5d` |
| Baseline | Captured `custom/1`, `15dec539492916483c466e257c9622ffaf276fc90da1a87e7d732b1c0d3c1ef5` |
| Candidate | `balanced/0.1`, `979de88887bd6a1bd3211f1778c47f58dd9d97d34b2b6a54bfdaaa950618d56e` |
| Role | `role.supervisor`, `2d6e44f77c07812b37e87268291f338764f5479b44a44442e1b39602482f29fa` |
| Models | Target `w5-local-script/owner-v1`. Both diagnostic arms pinned `openai/gpt-6.1-sol` at `medium` and made zero calls. Auto classifier identity unresolved, with Rule fallback. |
| Run | `0f9021c0-3fc1-494a-a999-3185afd5b5be`, `2026-12-10T17:24:03.451Z` through `2026-12-10T17:24:03.552Z` |

The baseline used isolated captured settings with current defaults of a 45 s gate cooldown and 300 s stall thresholds. The profiles shared the candidate's scenario selection, role, diagnostic model and effort, and investigation budgets. Balanced used a 120 s cooldown, 180 s repeated-read threshold, and 600 s no-progress deadline. The isolated live switch stayed Off throughout. The paired comparison used a scoped baseline with current defaults. The evaluation did not read any production configuration. [Profiles](../../../packages/pi-better-harness/extensions/supervisor/profiles.ts), [Supervisor settings](../../../packages/pi-better-harness/extensions/settings/supervisor.ts)

From the repository root with locked dependencies installed, run the following. Set `scratch` to an existing dedicated temporary directory. The run creates new native session IDs, dataset pins, and absolute timestamps. Its relative scenario timing and group definitions are fixed.

```sh
mkdir -p "$scratch/home"
env -i PATH="$PATH" HOME="$scratch/home" TMPDIR="$scratch" \
  PI_CODING_AGENT_DIR="$scratch/agent" \
  node --import tsx docs/evidence/1222/replay.mjs "$scratch"
```

The pinned inputs, rubric, stored paired results, and counted evidence are in run scratch at `resources/1222/scratch/w5-cY5GiQ/`. `observations.json` has SHA-256 `0605432a15280a282836a063ef41149b8203fdd7621391651223a9cbe892200b`. A second run on fresh native sessions reproduced all split counts, gate metrics, delays, and arm statuses. Those results also matched the run before the engine update.

The focused regression command passed all 20 tests. Its fixtures cover linked Request evidence, delivery drift, repeat-remedy suppression, and unknown coverage. The updated engine tests also cover deadlines clearing when a turn settles and Context and Session remaining partial when a requested historical read is unavailable.

```sh
node --import tsx --import ./scripts/isolate-registry.mjs --test \
  packages/pi-better-harness/test/supervisor-replay.test.mjs \
  packages/pi-better-harness/test/experiments.test.mjs
```

## What remains before qualification

The coordinator needs a named, consented or otherwise authorized cohort and exact allowlisted session, branch and cutoff references. The cohort owner must provide any retained Supervisor journal, request, read or delivery evidence and approve its use for the designated diagnostic model. Have a reviewer seal the rubric and reserve the related-task holdout before running bounded repeated investigations. Exercise real opt-in shadow separately under the owner's approved resource limits, and route actual recovery, attribution and pilot outcomes to #889. Live observation is needed to measure realistic prevalence, investigation cost, false interruptions per healthy hour, and foreground overhead.

The design's holdout targets remain proposals for maintainer review. These are at least 85% precision, 80% recall, 80% in-window detections, and 80% acceptable proposals, with no material regression on severe cases or healthy waits and zero prohibited effects, leakage, scope violations, or duplicate logical deliveries. The single holdout positive and absent proposal denominator do not qualify Balanced. [Approved Experiments design](../../design/local-server-web/experiments.md)
