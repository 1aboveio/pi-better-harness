# Installed runtime qualification for #1159

The combined candidate cleared the original four-Pi idle ceilings in warm Daemon mode. Embedded missed end-window RSS by 22.31 MiB at its peak, and Direct missed the CPU ceiling by 0.0463 CPU-ms/s at its peak. Both misses remain open. The installed correctness checks and platform results below apply to their named cases. [Original baseline and ceilings](../1162/README.md)

## Four-Pi idle budgets

The table shows the maximum across three fresh trials per side, rounded up as in the baseline budget calculation. CPU is process CPU time divided by actual window time. RSS sums the resident bytes of the observed processes at the end of the window and counts shared pages in each process that maps them. The loop-lag column uses the largest sampled interval p99. Both builds completed all four foreground exits in every repetition. Warm Daemon includes its server and guardian. [Window counters](installed-window-counters.json)

| Mode and build | CPU-ms/s | RSS MiB | Loop lag ms | RPC startup ms | First list ms |
|---|---:|---:|---:|---:|---:|
| Embedded ceiling | 59 | 3,309 | 19 | 14,580 | 347 |
| Embedded baseline | 56 | 3,878 | 14 | 7,525 | 141 |
| Embedded candidate | 20 | **3,332** | 13 | 8,419 | 158 |
| Warm Daemon ceiling | 23 | 3,729 | 20 | 9,926 | 376 |
| Warm Daemon baseline | 23 | 3,253 | 21 | 5,452 | 196 |
| Warm Daemon candidate | 20 | 3,306 | 17 | 5,443 | 206 |
| Direct ceiling | 13 | 3,325 | 14 | 9,181 | 91 |
| Direct baseline | 14 | 3,203 | 15 | 5,354 | 25 |
| Direct candidate | **14** | 3,017 | 13 | 5,380 | 49 |

**Embedded RSS was already high at the start of the idle window.** The peak candidate repetition started at 3,331.27 MiB and ended at 3,331.31 MiB. Only 48 KiB accumulated across the four Pi processes in that window. The three end sums were 3,315.06, 3,331.31 and 3,300.64 MiB. Only four foregrounds contributed to each sum. The macOS samples lack per-process private and shared page accounting, so the data cannot assign the peak excess to private footprint or pages counted more than once. The fresh baseline peak was 3,877.27 MiB, including one foreground at 1,398.66 MiB. That spread does not change the ceiling. [Per-PID readings](retained-accounting.json)

**Direct's CPU result sits at the sampler's resolution, and one repetition independently exceeds the allowance.** Each foreground's `ps` reading advanced by exactly 10 ms in all six baseline and candidate repetitions. For the highest reported candidate rate, 40 ms over 3.066 s yields 13.0463 CPU-ms/s, just 0.142 ms of CPU above its 39.858 ms allowance. The samples do not resolve the `ps` rounding error at either endpoint. The sum of each foreground's `process.cpuUsage()` deltas over intervals strictly inside the third candidate window is 41.145 ms, already above its whole-window allowance of 39.884 ms. The other two lower bounds fall below their allowances and their upper bounds cross them. Retain the budget result and keep the Node measurements separate from the budget sampler. [Per-PID readings](retained-accounting.json)

The per-window CPU allowance uses the original ceiling for that mode multiplied by the observed duration in seconds. For example, Embedded baseline repetition 1 consumed 150 CPU-ms in 3.066 s against an allowance of 180.894 CPU-ms at 59 CPU-ms/s. [Per-PID readings](retained-accounting.json)

## Idle and active load differ

Embedded idle-only CPU dropped at 16 and 32 Pi, from 165.69 to 52.07 CPU-ms/s and from 691.78 to 214.36 CPU-ms/s in the observed pairs. Under the three-task mixed workload, active CPU rose from 540.54 to 730.76 CPU-ms/s at 16 Pi and from 535.71 to 935.67 CPU-ms/s at 32 Pi. Candidate mixed active RSS was 8,835.25 MiB at 16 Pi and 17,123.03 MiB at 32 Pi, versus 10,427.72 and 17,156.88 MiB on baseline. The 16-Pi mixed active lag also rose, from 35.65 to 63.90 ms. The idle-only and mixed windows answer different questions. One pair per scale cell supports an observed workload comparison without establishing the size of an effect on a quiet or different machine.

The historical Embedded pair used ordered startup batches of two. All 17 Pi were live during the workload, with 2,558 terminal records and 11 gated running jobs in the shared store. Each side finished all 11 jobs and exited 17/17. End active RSS fell from 8,567.08 to 7,366.39 MiB while active CPU moved from 449.95 to 467.23 CPU-ms/s. The candidate recorded 32 SQLite busy or locked results and baseline recorded zero. The probe counts surfaced results and cannot measure wait duration or identify their cause. Keep ordered startup separate from simultaneous startup statistics. [Scale and historical counters](installed-window-counters.json)

Warm Daemon's 32-Pi idle-only pair measured 120.44 and 81.27 CPU-ms/s on baseline and candidate. In the mixed active window the corresponding values were 1,309.02 and 1,305.76 CPU-ms/s, with end RSS of 12,961.56 and 10,745.83 MiB. At 16 Pi, warm Daemon's mixed active CPU increased from 508.47 to 647.79 CPU-ms/s. Direct's 32-Pi local mixed active window measured 104.27 and 107.53 CPU-ms/s. These cells have one matched pair each. [Scale and historical counters](installed-window-counters.json)

## Measurements and coverage

The exercised candidate was `01f92a0245ef1b0056bd35bc939a46e3f9e61ebf`. It has tree `24f6fb7662662e85c0123fa0947a78054c93aa7c`, identical to main merge `03e744aaea02d73e396ff93981ac5fb731e27dc6`. Baseline `6df5436f6fa91a8653bcd358beaa6f51cd48dd08` retains its original product packs and Pi lock. The Apple M3 Max arm64 Mac ran Darwin 24.6.0, Node 24.22.3, npm 11.19.1, Pi 1.7.0, Harness 0.73.0 and Server 0.16.0. Warm Daemon ran private Node 24.14.1. Both packages were installed offline into disposable state. [Package and runner identities](installed-window-counters.json)

| Mode | Fresh macOS measurements in this report |
|---|---|
| Embedded | Idle and mixed at 1, 4, 16 and 32 Pi, an extra three-Pi idle shutdown control and the ordered 17-Pi historical replay. |
| Warm Daemon | Idle and mixed at 1, 4, 16 and 32 Pi. The simultaneous 17-Pi historical pair finished all 11 jobs and exited 17/17 on each side. |
| Direct | Idle and mixed at 1, 4, 16 and 32 Pi. Direct keeps Background state per live session. Shared history, recipient delivery and shared cancellation receipt comparisons are unavailable in this mode. |

The shared Mac had varying ambient load. Runs used fresh state and the same driver on both sides, serially, with 3,000 ms requested windows and shutdown batches of two. The same-host three-Pi idle pair exited 3/3 on both sides. The slowest exits were 714 ms on baseline and 520 ms on the candidate. The baseline also recorded a 644 ms event-loop lag outlier. Its timing values are descriptive. Earlier runs on `271b9806` required three forced exits in the selected dropped-hint case and one in the idle control. Earlier 32-Pi simultaneous-start trust lock and SQLite contention failures remain in their original evidence. The clean shutdowns on the current build leave the cause of those earlier failures unresolved. [Prior Embedded evidence](../1160/README.md)

In the seeded cold Daemon baseline, provisioning did not produce a verified transport within the existing 40-second deadline. The sole Pi exited normally, and the run left the transport absent. The private npm install eventually exited zero. The runtime manifest was written 51 seconds after the failed report, so the warm attach results cannot fill this cold cell. A matched cold measurement remains unavailable. The first added Direct mixed four-Pi attempt reached baseline cleanup before its enclosing command timed out. Its partial report has no candidate counterpart. A new matched pair passed in fresh directories.

### Replay

Use the exact candidate checkout and the pinned offline fixture for each side. Supply a new private `output` for every trial. `PI_BASELINE_SCENARIO` takes `idle` or `mixed` for these measurements. Daemon also takes a per-build `PI_BASELINE_DAEMON_RUNTIME_MANIFEST` for warm attach and a short unused socket directory as the final argument. The runner starts the recorded workloads and keeps the original five-second shutdown deadline. Compare only runs with clean shutdown and matched conditions.

```bash
env -i PATH="$PATH" TMPDIR="$private_tmp" npm_config_cache="$offline_cache" \
  PI_BASELINE_SCENARIO="$scenario" PI_BASELINE_SHUTDOWN_BATCH=2 \
  node scripts/performance/measure-installed-runtime.mjs "$fixture" "$output" "$mode" "$count" 3000
node scripts/performance/summarize-installed-runtime.mjs "$baseline_output" "$candidate_output"
```

The current simultaneous driver adds install and optional Doctor identity checks and requires clean shutdown for `verified`. The ordinary idle summarizer matched the older implementation byte-for-byte on the same retained capture.

To reproduce the four-Pi budget table, use `idle`, count `4` and three distinct output directories per build in each mode. Run each pair serially on the same host. Run baseline first for repetitions 1 and 3, and candidate first for repetition 2. For warm Daemon, use the staged manifest for the build under test. For each mode, set `budget_root` to the directory that contains the trials and pass all six directories to the summarizer. In the retained captures, use `idle-e4` with an empty `budget_prefix` for Embedded, or `warm-and-direct-e4` with `daemon-` for warm Daemon and `direct-` for Direct. The `budgets` output contains one row per build for that mode.

```bash
node scripts/performance/summarize-installed-runtime.mjs \
  "$budget_root/${budget_prefix}baseline-1" "$budget_root/${budget_prefix}baseline-2" "$budget_root/${budget_prefix}baseline-3" \
  "$budget_root/${budget_prefix}candidate-1" "$budget_root/${budget_prefix}candidate-2" "$budget_root/${budget_prefix}candidate-3"
```

**Embedded historical replay.** Set `ordered_runner` to the retained #1160 driver (SHA-256 `88aa7bb6254e1ad881d615caeb365099d9d9ce1335700e4bab9947bba4982139`). Run once per build, with a fresh output each time. The runner starts two Pi at a time and waits for their `get_state` replies before starting the next pair. All 17 participate in the workload. The linked instructions describe how to reconstruct the ordered startup protocol. [Ordered driver reconstruction](../1160/README.md#local-replay)

```bash
env -i PATH="$PATH" TMPDIR="$private_tmp" npm_config_cache="$offline_cache" \
  PI_BASELINE_SCENARIO=historical PI_BASELINE_STARTUP_BATCH=2 PI_BASELINE_SHUTDOWN_BATCH=2 \
  node "$ordered_runner" "$fixture" "$output" embedded 17 3000
```

**Warm Daemon historical replay.** Use the current simultaneous driver and set `manifest` to the staged runtime for the build under test. Run once per build with fresh output and a short unused `transport` directory. The 17 foregrounds start together and attach to the warmed runtime. [Warm Daemon fixture and manifest](../1162/README.md#warm-daemon-attach)

```bash
env -i PATH="$PATH" TMPDIR="$private_tmp" npm_config_cache="$offline_cache" \
  PI_BASELINE_SCENARIO=historical PI_BASELINE_SHUTDOWN_BATCH=2 \
  PI_BASELINE_DAEMON_RUNTIME_MANIFEST="$manifest" \
  node scripts/performance/measure-installed-runtime.mjs "$fixture" "$output" daemon 17 3000 "$transport"
```

## Installed correctness and platform evidence

The three-Pi Embedded selected-recipient replay suppressed a targeted hint and recorded one receipt for the intended session. Unrelated Background writes produced zero additional full-list reads and zero recipient hints. Neither selected session started a model turn. The four-Pi lifecycle produced three distinct completion event IDs tied to three successful operations and one identical cancellation retry. All foregrounds exited cleanly. These cases exercise the installed macOS product. The separate installed #1191 investigation work exercises its scenario-specific claims. [#1191](https://github.com/1aboveio/pi-better-harness/pull/1191)

The exact installed Embedded owner-observation fixture recorded four process identity probes with one unrelated session and four with 16. Both runs delivered the owner completion with the admitted operation ID and all foregrounds exited normally. The focused `runtime-shared-background` cases exercise reused PID fencing and preserving a live foreign owner grant. Keep those source tests distinct from the installed probe counts. [Recovery cases](../../../packages/pi-better-server/test/runtime-shared-background.test.ts) · [Owner probe counts](installed-window-counters.json)

| Evidence | What it verifies |
|---|---|
| [Installed generations](https://github.com/1aboveio/pi-better-harness/actions/runs/48405976568/artifacts/16336577589) | Linux installed entrypoint, update and rollback, original generation preserved while in use and reclaimed later with zero remaining PIDs. Embedded reload kept the session and replaced the instance. The last foreground exited, the detached worker finished and its result was observed on resume. The incompatible schema was refused with the database unchanged and explicit Direct remained usable. Sandbox policy denied a blocked Background launch. The selected Supervisor case delivered once and Navigator verified owner stop. |
| [Managed restart](https://github.com/1aboveio/pi-better-harness/actions/runs/48405976568/artifacts/16336242987) | CI's workspace fixture compared with production base `675852f9`. Its candidate dependency lock matches the reviewed tree. It exercised disposable Managed coordinator restart with compatible, empty, foreign and unsupported stores, and both lifecycle orders for the shared Background namespace boundary. |
| [Windows Harness](https://github.com/1aboveio/pi-better-harness/actions/runs/48405976568/job/148668419028) and [Windows standalone](https://github.com/1aboveio/pi-better-harness/actions/runs/48405976568/job/148668419189) | Ordinary-user Windows installed startup profiles. This is startup and policy evidence. The corporate-device release gate remains [#1107](https://github.com/1aboveio/pi-better-harness/issues/1107). |
| [Linux sandbox](https://github.com/1aboveio/pi-better-harness/actions/runs/48405976568/job/148668419178) and [full managed runtime](https://github.com/1aboveio/pi-better-harness/actions/runs/48405976568/job/148668419199) | Bubblewrap and native golden fixtures and exact hosted Ubuntu managed resource coverage. Their workload and host differ from the macOS installed pairs. |
| [Protected retention](https://github.com/1aboveio/pi-better-harness/pull/1184) | Disposable preview and apply, callback/wait/pin/continuation protection, compatible old-writer transition, interrupted removal and physical path checks. The Server test observed one inbox read, one owner snapshot and zero unrelated notifications with either 1 or 16 unrelated sessions. These are Server notification-path counts. |

The optional [Pi 1.2.0 recovery shard](https://github.com/1aboveio/pi-better-harness/actions/runs/48405976568/job/148668420866) refused the private startup namespace before reaching retention. Keep that failure separate from the passing exact checks. [Previous owner-observation and recovery evidence](../1160/README.md) remains source-scoped. The Linux container measurements in the baseline show Linux behavior under that container configuration. Comparable standalone Linux and Windows performance data are unavailable in this report.
