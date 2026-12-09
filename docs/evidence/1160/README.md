# Embedded read worker activation

The local handshake advertises the same Embedded instance and capabilities without starting the read worker. An admitted snapshot or subscription reaches `createLocalWorkClient` and `openReads`, which verifies the shared namespace and creates one `WorkQueryExecutor` per host. Concurrent reads reuse that executor. Before activation, metrics report `executor.worker` as `inactive` and unsubscribe returns locally. Stopping the host closes clients and the executor. A restored Background session still uses the existing frontend reconciliation path, which can request a snapshot without a new tool call.

For ADR 0032, the regression opens two clients, checks zero extra workers before valid reads, rejects a tampered namespace, and starts an authorized snapshot and subscription concurrently. It observes one worker, a ready snapshot and no worker or mutation-store lease after shutdown. The shared Background and Subagent suites add real Pi processes, five crash points and one exact terminal result. [Regression test](../../../packages/pi-better-server/test/runtime-embedded-read-activation.test.ts) · [Shared Background tests](../../../packages/pi-better-server/test/runtime-shared-background.test.ts) · [Shared Subagent tests](../../../packages/pi-better-server/test/runtime-shared-subagent.test.ts)

## Installed Pi observations

The baseline product files at `6df5436f` match `b148ed31`. The intervening changes added #1162 measurements and fixtures. Both builds used Harness `0.73.0`, Server `0.16.0`, Pi `1.7.0` and a fresh private installed agent per run. The macOS runs used Apple M3 Max arm64 and Node `24.22.3`. Each idle window requested 3,000 ms. The baseline fixture measures RPC readiness and verifies effective Embedded mode before idle sampling. It sends an actual `bg_task_list` tool call through Pi after idle. [Parent fixture and budget](../1162/README.md)

| macOS run | RPC startup range (ms) | First list range (ms) | Idle sampled threads | Idle CPU (CPU-ms/s) | End RSS sum (MiB) | Idle `SELECT` calls | Graceful exits |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Baseline, one Pi | 7,680 | 175 | 2 | 16.3 | 773 | 52 | 1/1 |
| Candidate, one Pi | 11,722 | 350 | 1 | 3.2 | 771 | 19 | 1/1 |
| Baseline, four Pi | 12,045-12,071 | 224-243 | 8 | 54.6 | 3,329 | 266 | 4/4 |
| Candidate, four Pi | 10,782-10,810 | 445-918 | 4 | 22.7 | 2,995 | 76 | 4/4 |

The one-Pi baseline worker appeared before idle sampling and opened one SQLite connection. The candidate worker appeared after idle sampling and opened one connection during first use. Across four idle candidate foregrounds, each Pi sampled only its main thread. The idle `SELECT` counts sum `.get` and `.all` calls across all sampled threads. The worst observed interval p99 event-loop lag was 11.8/12.5 ms for baseline/candidate at one Pi and 647.5/16.9 ms at four Pi. Each row is one run. The four-Pi candidate exceeded the inherited **347 ms first Background list ceiling**. Workstation load and cache state varied. RSS counts shared pages per process. These observations do not establish steady-state savings or timing percentiles.

The installed four-Pi candidate mixed run launched three real gated Background jobs. Each produced one start and one finish marker and reached terminal revision 1 with `succeeded`. All four Pi processes exited normally. Owner observations after gate release took 366, 615 and 781 ms. The active window saw 10 processes and 3,157 MiB end RSS. Callbacks were disabled for this mixed scenario.

An unprivileged Linux arm64 container with Node `24.14.1` verified one installed candidate foreground. It sampled one thread throughout idle and completed `bg_task_list` in 565 ms after startup at 8,636 ms. It exited normally. End idle RSS/PSS/private were 660,216/639,466/618,764 KiB. The installed Windows VM reports `invalid` and the ordinary-user Windows path was unavailable. The corporate release gate remains with #1107.

## Verification and open work

- Server typecheck, the new read activation regression and two existing local-client tests passed. Eight shared Background and Subagent tests passed, including exact cancellation recovery and actual Subagent launch, control and capacity.
- The six mode-selection tests passed. The wider Daemon cancellation/result-supervision run first failed in `registered stop tool cancels through authorized socket and another connection recovers the exact receipt` with `Startup admission: startup intent has no activation journal`. The same startup error is recorded in #1162. The wider run is not passing evidence. A separate run that included all of `query-executor.test.ts` reached the command's 56-second timeout without a final suite result. The standalone checkpoint checks passed on rerun.
- The first read-activation test expected the first snapshot to be ready. It received the existing `rebuilding` state. The test now asserts the instance of both first reads and waits for a ready inventory.
- The stock preparation runner timed out at `install-harness`; its offline retry returned `ENOTCACHED` for the `yaml` metadata. The installed checks used the pinned parent dependency graph with the two locally packed tarball integrities substituted. The fixture verified that lock through offline `npm ci` in each disposable agent. No repository dependency pins changed.
- The next implementation boundary is the eager `RuntimeResultSupervision` constructor and `openSharedSubagentLaunch` maintenance timer in `embedded.ts`. They still supply cross-process and recipient recovery. Their demand check must cover work already pending at startup and work that arrives while the foreground is idle. Keep the existing ownership, generation and delivery contracts. Last-read teardown before host exit, the four-Pi first-use budget and Doctor capability reporting remain open. Selected Supervisor, supported Web/remote, compatible generation update/reload and pending-work delivery need installed qualification. Task observation and Supervisor recipient notification remain with #1153 and #1154.

## Local replay

From the assigned `units/1160` worktree, these commands use the prepared fixture directories in the run resources. Use fresh output directories for repeats. Reserve an exclusive macOS sampling window with a command slot longer than 60 seconds per run for 16/32-process comparisons. Run baseline and candidate serially, with the same shutdown batching, requested idle window and instrumentation. Repeat one- and four-process runs for timing distributions. Explicit Daemon needs a verified staged release and a short private transport path as in #1162.

```bash
fixture="$(cd ../../resources/1160/scratch && pwd -P)"
baseline="$(cd ../../resources/1162/scratch/prepared && pwd -P)"
export npm_config_cache="$fixture/npm-cache"
export PI_BASELINE_SHUTDOWN_BATCH=2
runner=scripts/performance/measure-installed-runtime.mjs
node "$runner" "$baseline" "$fixture/baseline-embedded-4-repeat" embedded 4 3000
node "$runner" "$fixture/prepared" "$fixture/candidate-embedded-4-repeat" embedded 4 3000
PI_BASELINE_SCENARIO=mixed node "$runner" "$fixture/prepared" "$fixture/candidate-mixed-4-repeat" embedded 4 3000
for count in 16 32; do
  for scenario in idle mixed; do
    PI_BASELINE_SCENARIO="$scenario" node "$runner" "$baseline" "$fixture/baseline-$scenario-$count" embedded "$count" 3000
    PI_BASELINE_SCENARIO="$scenario" node "$runner" "$fixture/prepared" "$fixture/candidate-$scenario-$count" embedded "$count" 3000
  done
done
```

The run scratch directory retains `macos-summary.json`, `linux-and-mixed-summary.json`, each measurement's report, RPC records, sampler JSONL and `modes-cancellation-supervision.log`. Protected CI and remote delivery are handled by the coordinator.

## Lazy capability implementation

At `585ed8a5`, the process-local core reuses its admitted mutation-store connection. Startup and the unreferenced recovery timer check indexed active result grants and unfinished Background reservations. Active work opens result supervision. Peers use the existing exact execution-owner checks and publication fences. The Subagent path verifies existing private directory identities and the SDK before advertising support. The native recipient can reconcile notifications from the journal while the launch adapter is still dormant. The adapter opens once for concurrent requests and retains the captured generation lease while it owns work.

The read executor closes after its idle grace period when requests, subscriptions, and inbox diagnostics have drained. A new read waits for physical worker termination and starts with a fresh snapshot identity under the same host. The Background adapter releases its lease after its requests and in-memory deliveries drain and supervised work and read demand allow it. Runtime Doctor samples the host's activity fields without opening capabilities. For ADR 0032, the idle check runs once per host on the existing connection. The Subagent regression measured one active-journal read in each 1,100 ms window with both one and 16 unrelated subscriptions. Task observation and Supervisor recipient notification remain in #1153 and #1154.

The checkpoint rerun passed nine tests and Server typecheck. The final focused check passed 20 tests with two Windows-only skips. The Background crash fixture observed the accepted request's `not_launched` receipt and two terminal publications before the replacement submitted any tool request. It also observed idle adapter lease release and exact receipt reuse after reopening. The read test verified one worker for concurrent reads, retirement after unsubscribe, and recreation under the same host. Server, Operation Coordinator, Background Tasks, and Subagents typechecks passed. [Background crash tests](../../../packages/pi-better-server/test/runtime-shared-background.test.ts) · [Read activation test](../../../packages/pi-better-server/test/runtime-embedded-read-activation.test.ts)

### Installed candidate observations

The fixture packed `585ed8a5` as Harness `0.73.0` and Server `0.16.0` with Pi `1.7.0`. The parent lock supplied the dependency graph. Only the two local tarball integrities changed in the private fixture. The measurement runner installed the fixture with offline `npm ci` and verified effective Embedded execution. macOS used M3 Max arm64 with Node `24.22.3`. The unprivileged Docker Linux arm64 fixture used Node `24.14.1`. All idle windows below requested 3,000 ms.

| Candidate run | RPC startup (ms) | First list (ms) | Idle sampled threads | Idle CPU (CPU-ms/s) | End RSS (MiB) | Idle `SELECT` calls | Exits |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| macOS, one Pi | 9,920 | 904 | 1 | 3.2 | 780 | 12 | 1/1 |
| macOS, four Pi | 10,017–10,080 | 1,340–1,367 | 4 | 16.2 | 3,216 | 48 | 4/4 |
| Linux container, one Pi | 7,281 | 668 | 1 | 0 at sampler resolution | 636 | 12 | 1/1 |

The four-Pi run missed the **347 ms first-list ceiling**. Its worst sampled interval p99 event-loop lag was 17.0 ms. A baseline replay in the same investigation had a 170 ms first-list maximum, eight sampled threads, 42.3 CPU-ms/s, 3,371 MiB RSS, and 280 idle `SELECT` calls. Both runs exited four of four foregrounds. The Linux idle RSS/PSS/private measurements were 651,008/630,643/610,272 KiB. These are individual observations. Host load and cache states were uncontrolled, so the figures do not establish qualified latency or resource savings. The replay summary is `implement-2-macos-four-summary.json` in the run scratch directory.

- macOS mixed and lifecycle runs each exited four of four foregrounds cleanly. The mixed run observed three exact `succeeded` outcomes at revision 1. The lifecycle run observed three exact completion callbacks and one repeatable cancellation receipt at revision 1, with cancel response at 240 ms and terminal observation at 291 ms.
- macOS selected Supervisor timed out waiting for a live receipt after 8,000 ms. The same run reopened the recipient, verified one attempt and one exact transcript message, and observed the receipt in 13,192 ms including startup and mode verification. A subsequent standalone reopen failed its initial equality check because the original run had already consumed the pending receipt. The Linux four-Pi selected Supervisor fixture observed one attempt and one exact live receipt in 24 ms, with four clean exits.
- The wider inherited Daemon check recorded 21 failures. Nineteen traces contain `Startup admission: startup intent has no activation journal`. Two guardian cases surfaced `runtime-unavailable: server failed before readiness (exit 1)`. The first failing step was the authorized socket cancellation test. Preserve the full `modes-cancellation-supervision.log` separately from any cleanup evidence.
- The local Windows 11 VM still reports `invalid`. Ordinary-user Windows acceptance, a native Linux desktop comparison, installed compatible generation update and last-foreground exit/reload, supported Web/remote, and warm Daemon qualification remain open. The parent baseline's results cover its own pinned product revision.

### Coordinator replay

Use the assigned `units/1160` worktree as cwd. The installed candidate is `../../resources/1160/scratch/prepared-585ed8a5`. The matching parent fixture is `../../resources/1162/scratch/prepared`. The scratch directory retains `585ed8a5-idle-summary.json`, the scenario reports and samples, `implement-2-retirement-focused.log`, `implement-2-retirement-typechecks.log`, both checkpoint reruns, and the offline package build record. Controlled comparisons need an exclusive macOS window of about 45 minutes and at least 180 seconds per command slot. Run the commands serially and keep the checkout, machine, Node, shutdown batch and requested sample window fixed. Use fresh output names for each matched repetition.

```bash
scratch="$(cd ../../resources/1160/scratch && pwd -P)"
baseline="$(cd ../../resources/1162/scratch/prepared && pwd -P)"
candidate="$scratch/prepared-585ed8a5"
export npm_config_cache="$scratch/npm-cache"
export PI_BASELINE_SHUTDOWN_BATCH=2
runner=scripts/performance/measure-installed-runtime.mjs
for repetition in 1 2 3; do
  for count in 1 4 16 32; do
    for scenario in idle mixed; do
      PI_BASELINE_SCENARIO="$scenario" node "$runner" "$baseline" "$scratch/controlled-baseline-$scenario-$count-$repetition" embedded "$count" 3000
      PI_BASELINE_SCENARIO="$scenario" node "$runner" "$candidate" "$scratch/controlled-candidate-$scenario-$count-$repetition" embedded "$count" 3000
    done
  done
done
```

Expect verified Embedded mode and clean exits at every count, plus one start, one completion and one terminal revision per mixed-workload task. Keep the four-Pi 347 ms ceiling and assess the remaining budgets against the matched parent runs. IPC and release tests that require the staged Daemon runtime or a Windows VM need their own approved fixtures. The installed generation replay uses `npm_config_cache="$scratch/npm-cache" node packages/pi-better-server/test/support/run-installed-generation-update.mjs "$scratch" embedded` from the same cwd, with Node `24.14.1`, public access to the pinned historical packages, a private short temp path and a separate ten-minute slot. Successful replay records stage `done` in `wave0-update-*/embedded.json` and verifies old/new generations, task continuation, reload and exact recovery on resume.

## First-list correction

The unchanged 347 ms four-Pi first-list ceiling passed two short installed checkpoints at candidate `12e98614`. The `firstToolMs` field still measures the RPC prompt to `tool_execution_end`. `firstToolPhases` separates prompt-to-tool from tool execution. Set `PI_BASELINE_FIRST_TOOL_TRACE=1` to record the authorized local request, worker creation, query dispatch, worker-side start, and foreground receipt in each process's `*-first-tool.jsonl`. Optional `PI_BASELINE_FIRST_TOOL_PROFILE=1` captures the foreground CPU profile between the first Background RPC and the first query reply. Keep profiling runs separate from timing comparisons.

- The traced original four-Pi build took 999-1,071 ms. Pi reached the tool in 21-27 ms. The first subscription spent 270-603 ms waiting for the worker and the native Background RPC arrived only after this subscription and snapshot. The RPC then opened the full Background adapter before listing or polling. The previously retained 1,340-1,367 ms range also missed the ceiling. The separate traced parent baseline sometimes reached 558-694 ms under shared host load because its cold adapter still ran in the first tool turn. Its worker was already online before the idle window.
- Ordinary Embedded `bg_task_list {}` sends its native grant first. The host validates the exact scope, schema, instance, process identity, and current policy, runs one scoped query and rechecks the grant and policy before returning the projection. The native foreground formats that projection with the existing list renderer. The authenticated callback poll and receipt use the same coordinator records and no longer open the full tool adapter. Managed or older Embedded hosts and explicit history requests retain their previous paths. The focused regression failed with `active` instead of `prepared` before the change when an invalid schema grant opened the adapter.
- The read worker uses an installed, precompiled model generated by the existing runtime build. Its health settings import stays dynamic so the worker loads no Pi SDK for empty inventories. Keeping that import in an initial bundle hoisted the SDK into the cold path and made the checkpoint slower. The final generator checks for that specific static import. With the SDK deferred the worker recorded its first read within 38-48 ms of tool start, but the foreground processed the reply hundreds of milliseconds later. The CPU profiles attributed 209-478 ms to `dlopen` from `fsevents`. Preparing the native binding during macOS Embedded admission took that work out of the first read. Only demand opens workers or watch streams.

| Short macOS checkpoint | Parent first list (ms) | Candidate first list (ms) | Candidate time before tool (ms) | Idle sampled threads, parent / candidate | Clean exits |
| --- | ---: | ---: | ---: | ---: | ---: |
| One Pi, serial pair | 111 | 86 | 12 | 2 / 1 | 1/1 each |
| Four Pi, serial pair | 122-147 | 101-124 | 13-19 | 8 / 4 | 4/4 each |
| Four Pi, earlier candidate replay | | 91-123 | 12-18 | / 4 | 4/4 |

The paired four-Pi candidate's highest RPC startup was 7,849 ms. The four-Pi aggregate idle RSS and CPU figures in the same pair were 3,195/3,169 MiB and 52.1/9.8 CPU-ms/s for parent/candidate. Host load was shared, so these short checkpoints show the observed budget result and deterministic thread counts. They do not qualify resource or latency distributions. The installed lifecycle scenario verified four normal exits, three exact callbacks and the same terminal cancellation receipt on retry. The final focused suite passed 36 tests with two native Windows skips. Server, Operation Coordinator, Background Tasks, and Subagents typechecks passed. The scratch run `fix1-matched-summary.json` indexes the measurements, and `fix1-profile-4/samples` retains the CPU profiles. The exact handback is `results/1160-fix-1.json` in the issue run directory.
