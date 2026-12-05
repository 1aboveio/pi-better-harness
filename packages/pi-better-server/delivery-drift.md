# Supervisor delivery-drift evidence

Enable **Review repeated merge-queue failures** under Supervisor settings. The daemon captures the trusted `watch_delivery` caller's canonical workspace, session, branch anchor, tracked repository and PR, active Outcome entry and settings revision before launching the installed read-only watcher. The capture travels with the operation's result-supervision grant. Generic Background commands, tool-output text, and direct CLI watches cannot establish this capture.

The result supervisor checks the runner's launch identity and complete stdout at terminal publication. It reads at most 64 KiB once for the captured watch and retains up to eight failures for the owner and tracked PR in a private daemon file. A different branch, Outcome, settings revision or PR head clears the comparison when proved. The Scenario writes evidence, advice and verification to the existing SQLite review journal. Equivalent evidence coalesces there, including across daemon restarts. A daemon-owned verifier can report a newer advance against the exact bound Outcome through `recordDeliveryDriftAdvance`. Launching a new watch withholds the previous evidence from confirmation while its disposition is unknown. Unreadable or running observations create no review. Unrelated sessions add no intake work, queries, or scheduled polls.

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

`currentDeliveryDriftRevision(root, review, proof)` in `src/runtime/delivery-drift-intake.ts` is the daemon-only check for both confirmation and before handoff. Supply a `TrustedDeliveryCandidateCheck` from a fresh read-only provider check and the exact live recipient context. Reuse the stored owner branch anchor only if the current branch contains it. Obtain the current active Outcome entry ID independently, using the same entry convention as launch. The provider check must give the exact full current PR head, readable lifecycle and membership state, observation time, and the latest correlated admission ID and tested batch head. This repo supplies no provider query for that proof. The browser and the stored review cannot supply it.

Pass the two revisions returned by the helper to the review store's confirmation and delivery APIs. Unequal revisions indicate supersession. `undefined` means current evidence is unavailable and cannot authorize a send. Deferred handoff can retry using a fresh check. The durable Outcome revision is the branch's active Outcome entry ID. The evidence revision is `delivery-drift-v1:<pr head>:<sha256(settings revision, classifier notification key)>`. The classifier key binds branch, workspace, session, Outcome, PR/head, latest tested SHA and the reported failed-job names. A repeat admission alone leaves this revision unchanged.

Intake requires no `server.ts` hook. The existing `RuntimeResultSupervision` already publishes these results. The Console and recipient should call the revision helper above from their own authorization points, after obtaining the trusted proof.

Regenerate runtime mirrors with `node scripts/sync-runtime-domain.mjs` from the repository root.
