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
