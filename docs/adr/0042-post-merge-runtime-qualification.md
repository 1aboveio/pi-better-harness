# Qualifying a merged commit for release

**Status** — Accepted design direction, 2027-01-01. [Epic #1425](https://github.com/1aboveio/pi-better-harness/issues/1425) tracks implementation. Until rollout, a green tag certifies the required PR checks only.

## Why the green tag needs stronger evidence

A resumed session can turn one policy update into an event loop. One active worker can also cause every unrelated Pi process to repeat an inspection. Both paths can return the right result in small tests. The [installed runtime measurements](../evidence/1161/README.md) include a 32-Pi Embedded comparison where idle CPU fell while mixed-load CPU rose. A release decision needs evidence from both windows.

[ADR 0032](0032-runtime-performance-design.md) defines how much repeated work is justified. We will check that property at real entry points even when nobody knows the next failure mode. Today [release-green.yml](../../.github/workflows/release-green.yml) verifies required PR checks after merge and writes a tag. [publish.yml](../../.github/workflows/publish.yml) accepts a successful run for that commit. Under this decision a green tag also certifies a bounded stability run against the exact merged tree. Publishing a package remains an explicit maintainer action.

## Where each check runs

| Stage | Required evidence | Time target |
| --- | --- | --- |
| Pull request | Keep existing required checks. Add a small, deterministic runtime suite to the required `ci` aggregate. | At most two additional minutes on the critical path |
| Automatic or manual qualification | Verify the merged PR and required results. Install the candidate from the exact merge SHA on `main`. Run bounded workloads in parallel with offline providers. | 10–15 minutes per selected SHA, excluding queue time |
| Manual publication | Verify the selected SHA's qualification, the package, pinned dependencies and the final archive. Publish the verified bytes, then check registry provenance. | A few minutes for the normal path |

These are engineering targets to measure. Exceeding a time target calls for investigation. Missing a required result or reaching a job timeout blocks qualification. Keep the existing platform-specific release obligations and ordinary PR coverage. Avoid repeating the full PR matrix on every merge.

Use standard GitHub-hosted runners for the added checks, with Linux as the reference environment. Use isolated temporary registries and scripted model responses. Keep the real Pi processes, workers, event bus, storage and delivery paths. No paid runner, self-hosted runner, live model call, nightly schedule or soak test is part of this phase.

## What the suite must prove

### Bound work and preserve results

Discover runtime entry points from the repository's package, extension and worker inventories. Require a lifecycle fixture or a reviewed, scoped explanation for every uncovered entry point. Run the common checks independently of package path filters. If selection fails or a path is unknown, run the checks. Only a verified documentation-only diff may skip this PR workload. In every other case, the `ci` aggregate requires both a successful job and a complete report. Preserve [existing targeted budgets](../../scripts/performance/README.md).

For each workload, warm the runtime, measure idle work, trigger a known change, verify the intended outcome and measure recovery. Count work caused by that change separately from legitimate idle costs. A silent worker that drops a notification must fail even if it uses no CPU.

| Change one variable | Observe |
| --- | --- |
| Add unrelated sessions or historical records while one worker completes | Count scans, probes, writes and deliveries caused by the completion. In the [Background subscription test](../../packages/pi-better-server/test/background-notification-reads.test.ts), both 1 and 16 unrelated sessions require one task lookup, one owner snapshot and no unrelated notifications. Measure periodic legacy inventory checks separately. |
| Crash after delivery but before the receipt persists | A retry may repeat the notification under the same event ID. It must not restart the task, consume a wait or create another completion. A durable receipt suppresses replay. |
| Double equally active workers or pending grants | Check work per useful result and total work. Detect repeated full scans and feedback even when every individual operation is fast. |
| Repeat a policy snapshot, then restrict access and restore it | Replays settle without fresh request loops. A genuine restriction still revokes affected pending grants, even if immediately reversed. |
| Create, park, resume, cancel, reload and dispose | Check attempt ownership, observable completion, reclaimed slots and convergence to a measured idle range. Unaffected sessions can still make progress. |

Use fixed seeds on PRs and a larger reproducible sample after merge. Generate legal state transitions and vary delivery timing, duplicate notifications, owner failure and restart. Advance a test clock for deadlines and backoff. Save a failing seed and replayable operation trace. Bound wall time with a separate watchdog outside the tested event loop. Measure the full process tree, including CPU time, memory, process starts, file descriptors, I/O and response latency. Terminate and reap the isolated workload on a hard limit, with diagnostic evidence. Verify the detector against bounded faulty fixtures such as a busy worker, a retained listener, duplicate fan-out and a missing receipt.

### Qualify the installed runtime

Choose representative cases for Embedded, Managed (Daemon) and Direct from the [runtime support table](../runtime-startup-profile.md#server-consumers). Assert the documented refusal or fallback for unsupported operations. Exercise idle, active, burst, mixed and recovery windows. Vary sessions through 1, 4, 8 and 16, with a 32-session case where measured capacity permits. Vary history through 0, 1,000 and 10,000 records. Use larger logical fan-out fixtures for deterministic operation counts. Declare required cases in advance. Record the actual process count separately from simulated sessions. A required case that runs out of memory fails.

Compare each candidate with the previous compatible published version on the same runner using the same workload and fresh state. Pin and record the reference version, dependency set and workload revision. Use repeatable operation counts for hard assertions. Calibrate noisy resource budgets with paired samples, absolute tolerances and fixed ceilings. Small denominators must not turn noise into a regression. Retain a fixed reference and compact per-SHA summaries to expose gradual drift. A missing required comparison blocks green. A new package or incompatible baseline needs an explicit reviewed bootstrap rule. Budget changes require measured evidence and review.

### Bound Subagent work in production

Keep the [per-parent admission contract](../../packages/pi-better-subagents/docs/adr/0007-subagent-lifecycle.md) and use [existing shared reservations](../../packages/operation-coordinator/src/shared-subagent-launch.ts) where available. The default parent limit of six and the shared path's 32 slots across Background and Subagents cover different scopes. Neither alone bounds the rate of short-lived launches. Record which paths participate in shared coordination under [ADR 0036](0036-process-local-runtime-hosts.md).

Carry the root delegation identity across supported nesting, retries and continuations. Limit depth, concurrent work, total starts and retries per tree. Count failed starts toward the launch budget. Bound launch rate, bursts and queue size across parents that share a coordinator. Reserve atomically before starting work. Preserve batch admission semantics, fair progress between parents and capacity for cancel, status and cleanup.

A parked attempt releases its execution slot while its durable wait retains its owner and original deadline. A continuation must reacquire capacity. Stagger simultaneous wakeups and fence stale writers. Before retrying an uncertain launch or reclaiming its slot, reconcile durable receipts with process identity. A timeout alone cannot establish that a worker exited.

Test this separately with competing real parents, concurrent single and batch requests, mixed Background work, fast failures, mass resumption, cancellation and a crashed owner. Preserve sandbox policy and supported delegation boundaries. Never enable nested delegation or a weaker execution mode to make a test pass. Follow [ADR 0020](0020-observed-waits-retain-an-owner.md) and [ADR 0029](0029-notification-delivery.md) for wait recovery and receipt handling.

## Scheduling and publishing

**Amendment, 2027-01-02.** At the [ADR 0044](0044-npm-next-promotion.md) cutover, step 5 keeps using exact npm pins. Step 6 publishes verified bytes under `next`. After a maintainer trial, a separate manual dispatch moves `latest` through OIDC and completes the Git tags and releases. Only the final protected write job of each operation receives npm authority. The publication time target above covers automation. All qualification, digest, provenance and retry checks remain in force.

1. Use one automatic concurrency group for pushes to `main` with `cancel-in-progress: false`. Keep the active run and only the newest pending SHA. If B and then C arrive while A runs, C replaces B and runs after A. B remains unqualified. A maintainer can submit B's full SHA through a protected manual entry point outside that group.
2. For either trigger, verify that the selected SHA is the merge commit of a PR into `main` and that its required checks passed. Pin checkout, workload and reports to that SHA even when the dispatch ref differs. Run qualification in read-only jobs with their own timeouts, separate from the current five-minute marking job. Give these jobs no publish credentials.
3. Compare job conclusions and reports against the required policy revision and suite manifest. Verify the full SHA, workload revision, package versions and digests of the candidate and its dependencies. Each required case must succeed and report measurements within budget. A skip, cancellation, timeout, missing report or mismatch blocks the tag. Only the final marking job may create `green/<full-sha>`. Never move an existing tag.
4. At publication, check both the tag target and the matching automatic or approved manual qualification under the required policy. The current `push` success lookup cannot verify a manual qualification. Reject legacy workflow success and reruns without matching evidence. If a report is missing or expired, requalify the same SHA. Enable the new marking and publication rules together and test recovery of the last eligible release.
5. Exercise locally packed dependencies together after merge. Follow the [package release order](../development-and-release.md#release-checklist) when the pinned Server or SSH package must first become available on npm. Compare the resolved dependencies and final archive with the qualified inputs by digest. Requalify affected cases if packaging or runtime inputs change. For a Harness documentation-only repack, prove runtime equivalence and verify the new archive digest.
6. Grant npm publishing authority only to the final job in the protected `npm-publish` environment. Publish the verified tarball without repacking. If the version is already visible on retry, skip the upload. In both cases, verify the registry archive digest and provenance against the verified tarball and selected SHA before creating the package tag and GitHub release.

## Acceptance evidence

Use a dry run to show that A qualifies, C fails without invalidating A, and B can qualify independently when dispatched from another ref. Test each rejection separately. Publication must stop if a required job was skipped, a report is missing, a digest differs or only a legacy workflow succeeded. Simulate an interrupted publish and verify that the retry checks the visible version without uploading again. Do not publish a test version.

Replay a generated failure and demonstrate overload recovery without repeating an external operation. Report the added PR time, post-merge time and observed resource limits. Document how to reproduce a failure and select the last qualified build.
