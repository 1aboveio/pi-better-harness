# Qualifying a merged commit for release

**Status** — Accepted design direction, 2027-01-01. Rollout requires the workflow and runtime changes below. This record alone does not qualify a build.

## Why the green tag needs stronger evidence

A resumed session can turn one policy update into an event loop. One active worker can also cause every unrelated Pi process to repeat an inspection. Both paths can return the right result in small tests. The [installed runtime measurements](../evidence/1161/README.md) include a 32-Pi Embedded comparison where idle CPU fell while mixed-load CPU rose. A release decision needs evidence from both windows.

[ADR 0032](0032-runtime-performance-design.md) defines how much repeated work is justified. We will check that property at real entry points even when nobody knows the next failure mode. Today [release-green.yml](../../.github/workflows/release-green.yml) verifies required PR checks after merge and writes a tag. [publish.yml](../../.github/workflows/publish.yml) accepts a successful run for that commit. Under this decision a green tag also certifies a bounded stability run against the exact merged tree. Publishing a package remains an explicit maintainer action.

## Where each check runs

| Stage | Required evidence | Time target |
| --- | --- | --- |
| Pull request | Keep existing required checks. Add a small, deterministic runtime suite to the required `ci` aggregate. | At most two additional minutes on the critical path |
| Push to `main` | Verify the merged PR and required results. Qualify the actual merge SHA with installed candidates, offline providers and parallel, bounded workloads. Only the final successful job may write `green/<full-sha>`. | 10–15 minutes per selected SHA, excluding queue time |
| Manual publication | Verify the selected SHA's qualification, the package, pinned dependencies and the final archive. Publish the verified bytes, then check registry provenance. | A few minutes for the normal path |

These are engineering targets to measure. Exceeding a time target calls for investigation. Missing a required result or reaching a job timeout blocks qualification. Keep the existing platform-specific release obligations and ordinary PR coverage. Avoid repeating the full PR matrix on every merge.

Use standard GitHub-hosted runners for the added checks, with Linux as the reference environment. Use isolated temporary registries and scripted model responses. Keep the real Pi processes, workers, event bus, storage and delivery paths. No paid runner, self-hosted runner, live model call, nightly schedule or soak test is part of this phase.

## What the suite must prove

### Bound work and preserve results

Discover runtime entry points from the repository's package, extension and worker inventories. Require a lifecycle fixture or a reviewed, scoped explanation for every uncovered entry point. Run the common checks on every code PR, independently of package path filters. Unknown changes run the checks. Only proven documentation-only changes may omit this PR workload. Preserve [existing targeted budgets](../../scripts/performance/README.md).

For each workload, warm the runtime, measure idle work, trigger a known change, verify the intended outcome and measure recovery. Count work caused by that change separately from legitimate idle costs. A silent worker that drops a notification must fail even if it uses no CPU.

| Change one variable | Observe |
| --- | --- |
| Add unrelated sessions or historical records while one worker completes | Count shared scans, probes, writes and deliveries. Check the correct recipient, isolation and bounded incremental work. |
| Double equally active workers or pending grants | Check work per useful result and total work. Detect repeated full scans and feedback even when every individual operation is fast. |
| Repeat a policy snapshot, then restrict access and restore it | Replays settle without fresh request loops. A genuine restriction still revokes affected pending grants, even if immediately reversed. |
| Create, park, resume, cancel, reload and dispose | Check attempt ownership, observable completion, reclaimed slots and convergence to a measured idle range. Unaffected sessions can still make progress. |

Use fixed seeds on PRs and a larger reproducible sample after merge. Generate legal state transitions and vary delivery timing, duplicate notifications, owner failure and restart. Advance a test clock for deadlines and backoff. Save a failing seed and replayable operation trace. Bound wall time with a separate watchdog outside the tested event loop. Measure the full process tree, including CPU time, memory, process starts, file descriptors, I/O and response latency. Terminate and reap the isolated workload on a hard limit, with diagnostic evidence. Verify the detector against bounded faulty fixtures such as a busy worker, a retained listener, duplicate fan-out and a missing receipt.

### Qualify the installed runtime

Use representative combinations of Embedded, Daemon and Direct, respecting each mode's supported capabilities. Require the documented refusal for unsupported operations. Exercise idle, active, burst, mixed and recovery windows. Vary sessions through 1, 4, 8 and 16, with a 32-session case where measured capacity permits. Vary history through 0, 1,000 and 10,000 records. Use larger logical fan-out fixtures for deterministic operation counts. Declare required cases in advance. Record the actual process count separately from simulated sessions. A required case that runs out of memory fails.

Compare each candidate with the previous compatible published version on the same runner using the same workload and fresh state. Pin and record the reference version, dependency set and workload revision. Use repeatable operation counts for hard assertions. Calibrate noisy resource budgets with paired samples, absolute tolerances and fixed ceilings. Small denominators must not turn noise into a regression. Retain a fixed reference and compact per-SHA summaries to expose gradual drift. A missing required comparison blocks green. A new package or incompatible baseline needs an explicit reviewed bootstrap rule. Budget changes require measured evidence and review.

### Bound Subagent work in production

Keep the [per-parent admission contract](../../packages/pi-better-subagents/docs/adr/0007-subagent-lifecycle.md) and use [existing shared reservations](../../packages/operation-coordinator/src/shared-subagent-launch.ts) where available. The default parent limit of six and the shared path's 32 slots across Background and Subagents cover different scopes. Neither alone bounds the rate of short-lived launches. Record which paths participate in shared coordination under [ADR 0036](0036-process-local-runtime-hosts.md).

Carry the root delegation identity across supported nesting, retries and continuations. Bound concurrent and cumulative launches, depth, retries, queue size and launch rate at the applicable scopes. Reserve atomically before starting work. Preserve batch admission semantics, fair progress between parents and capacity for cancel, status and cleanup. A parked attempt releases its execution slot while its durable wait retains an owner. A continuation must reacquire capacity. Stagger simultaneous wakeups and fence stale writers. Reconcile uncertain launches against durable evidence before retrying or reclaiming a slot.

Test this separately with competing real parents, concurrent single and batch requests, mixed Background work, fast failures, mass resumption, cancellation and a crashed owner. Preserve sandbox policy and supported delegation boundaries. Never enable nested delegation or a weaker execution mode to make a test pass. Follow [ADR 0020](0020-observed-waits-retain-an-owner.md) and [ADR 0029](0029-notification-delivery.md) for wait recovery and receipt handling.

## Scheduling and publishing

1. Coalesce automatic qualification for `main` in one concurrency group. Keep the active run and the latest pending SHA. With A running and B then C arriving, A may finish and C runs next. B has no evidence of its own. Never transfer a result to a newer SHA.
2. Allow a maintainer to qualify a specific missed SHA through a protected manual entry point. Verify the full SHA is a merged commit on `main`, apply the same required-check and qualification rules, and bind results to the candidate even if the workflow was dispatched from a different ref. Keep this path independent of pending-run replacement.
3. A final aggregate checks the expected suite manifest, actual job conclusions, workload identity and measurements. Any required failure, skip, cancellation, timeout, missing report or SHA mismatch prevents a tag. Tests have read-only repository access and no publish credentials. Only the final marking job may write the verified tag. Preserve the last qualified commit when a later candidate fails.
4. Bind the evidence to the full SHA, policy revision, package versions, candidate digests and test matrix. Check the tag target and successful evidence under the required policy at publication. A legacy green tag, an unqualified rerun, an expired report or a mutable branch name alone cannot authorize publishing. Requalify when evidence is missing. Introduce the new requirements and their consumer together, with a tested recovery path for the last eligible release.
5. Exercise locally packed dependencies together after merge. Follow the [package release order](../development-and-release.md#release-checklist) when the pinned Server or SSH package must first become available on npm. Reuse verified tarballs by digest. If packaging or resolved runtime inputs change, rerun the affected qualification before publishing. For an existing documentation-only repack, prove runtime equivalence and check the final archive. Only the last publish job receives npm publishing authority.

## Acceptance evidence

Demonstrate a healthy commit reaching green and a subsequent faulty candidate leaving that tag usable. Prove a skipped required job, lost report, wrong digest and historical workflow success each block publication without publishing a test version. Demonstrate coalescing, manual qualification of an omitted SHA, replay of a generated failure and overload recovery with no duplicate effect. Report the added PR time, post-merge time and observed resource limits. Document the right way to reproduce a failure and to select the last qualified build.
