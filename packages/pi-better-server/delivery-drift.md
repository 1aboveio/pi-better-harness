# Supervisor delivery-drift evidence

Enable **Review repeated merge-queue failures** under Supervisor settings. The daemon captures the trusted `watch_delivery` caller's canonical workspace, session, branch anchor, tracked repository and PR, active Outcome entry and settings revision before launching the installed read-only watcher. The capture travels with the operation's result-supervision grant. Generic Background commands, tool-output text, and direct CLI watches cannot establish this capture.

The result supervisor checks the runner's launch identity and complete stdout at terminal publication. It reads at most 64 KiB once for the captured watch and retains up to eight failures for the owner and tracked PR in a private daemon file. A different branch, Outcome, settings revision or PR head clears the comparison when proved. The Scenario writes evidence, advice and verification to the existing SQLite review journal. Equivalent evidence coalesces there, including across daemon restarts. Launching a new watch withholds the previous evidence from confirmation while its disposition is unknown. An exact replay preserves the current review and event. A legacy replay that matches the tracked head and final batch PR requires a fresh provider observation of the same admission and tested batch head after the watch ends. Unreadable or running observations create no review. Unrelated sessions add no intake work, queries, or scheduled polls.

## Independently verified progress

In the owning Pi session, run `/supervisor-verify-delivery owner/repo#PR full-head-SHA https://verification-permalink` after independently checking evidence of progress. The command displays the exact candidate and current Outcome criterion and asks the operator to verify the link supports both. It requires a prior qualified observation for that head and the original native owner and branch. The private progress record is bound to that owner, settings revision, Outcome entry and criterion, PR, and full head. Agent tool results and legacy progress with no candidate binding cannot establish an advance.

The daemon reads this record when it evaluates a qualified dequeue and when it revalidates a review for confirmation or handoff. Dequeues at or before the recorded advance no longer count toward a review. A newer advance makes the existing review stale, and two later qualified failures can produce a new review when the failure evidence changes.

Only a new journal entry can invoke the configured `role.supervisor`. The daemon passes the two attempts and the Outcome criterion to Pi's model runtime without tools. It accepts only a proposed check whose selected job IDs and comparison match those observations. The entry starts with a labeled deterministic fallback, which remains available if the model is unavailable, times out, or returns invalid advice. The daemon runs at most four reviews concurrently and gives each a 30-second deadline. Valid model advice replaces the fallback while the review is unopened and unrated. Either draft requires operator confirmation before delivery.

## Upstream watcher contract

The source owner is [`1aboveio/ai`, `skills/cicd-pipeline/mergify/scripts/watch-pr-delivery-core.mjs`](https://github.com/1aboveio/ai/blob/535d8269/skills/cicd-pipeline/mergify/scripts/watch-pr-delivery-core.mjs). The installed watcher in `@1aboveio/skills` 0.50.37 has `session` and `enteredMs` inside `dequeueInfoFromComments`. Its terminal stdout omits them, the selected status-comment URL, and the exact final batch head. `deliveryHealth.lastReadable`, `ciProfile`, stderr and an uncorrelated failed batch cannot establish a current provider exit. Legacy verdicts still resolve their normal wait and generate zero Supervisor reviews.

The upstream watcher must add the following `supervisorEvidence` object to the existing terminal stdout document. It should emit the object only for a readable `DEQUEUED` / `checks-failed` verdict with the PR still open and readable queue membership absent. The existing `pr` and `batchPr` objects must describe the same readable PR and exact final batch. This extension is additive to the watcher contract.

| Field | Required evidence |
| --- | --- |
| `version`, `source` | `1`, `mergify-current-provider-exit`. The watcher has matched a structured, provider-authored exit to an observed admission. |
| `admissionId` | Stable provider admission identity across independent watchers and internal retries. Prefer a deterministic encoding of the provider session and exact entry timestamp. Allowed characters are ASCII letters, digits, `_`, `-` and `:`. A watch ID, batch PR number, or label cannot establish admission identity. |
| `initialHeadSha`, `headSha` | Equal full 40-character lowercase GitHub SHAs. Bind the admission to the head observed on a readable active poll and verify that exact head again at the exit. Suppress the object if the PR head changed during the watch. |
| `queuedAtMs`, `dequeuedAtMs`, `observedAtMs` | Positive epoch milliseconds. Use provider entry and exit times and the watcher's actual exit-sample clock, in chronological order. The daemon verifies the Outcome predates entry and the exit was seen within this runner execution. |
| `commentUrl` | Permalink to the correlated provider-authored status comment on the original PR. |
| `finalBatch` | `{number, headSha, failedJobs}` from the exact linked synthetic PR at exit. `headSha` is the full tested commit OID. `failedJobs` is a bounded subset of 1 to 8 reported failing jobs with `{name, url}` from that batch, with names at most 160 characters and exact same-repository GitHub Actions job permalinks. A cached profile or a fallback from another admission cannot establish these facts. |

## Confirmation and recipient handoff

`currentDeliveryDriftRevision(root, review, proof)` in `src/runtime/delivery-drift-intake.ts` compares the stored review with the current PR, branch and Outcome. The daemon's verifier calls the read-only `observe-supervisor-delivery.mjs` sibling of the configured watcher. It checks the exact current PR head, lifecycle, queue membership, latest admission and tested batch head. See the [watcher change](https://github.com/1aboveio/ai/pull/2264) for the release dependency.

Pass the two revisions returned by the helper to the review store's confirmation and delivery APIs. Unequal revisions indicate supersession. `undefined` means current evidence is unavailable and cannot authorize a send. Deferred handoff can retry using a fresh check. The durable Outcome revision is the branch's active Outcome entry ID. The evidence revision is `delivery-drift-v1:<pr head>:<sha256(settings revision, classifier notification key)>`. The classifier key binds branch, workspace, session, Outcome, PR/head, latest tested SHA and the reported failed-job names. A repeat admission alone leaves this revision unchanged.

An authenticated Console request can confirm the draft, confirm edited text, or dismiss the review. Confirmation and queuing use the same SQLite transaction. The daemon sends the delivery ID to the recorded session. When that session reaches an eligible boundary, it reconciles the ID against its transcript and claims any first handoff. The review shows delivered only after the recipient finds the exact persisted message and returns its entry ID.

Regenerate runtime mirrors with `node scripts/sync-runtime-domain.mjs` from the repository root.
