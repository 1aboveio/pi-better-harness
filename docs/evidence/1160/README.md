# Embedded read worker activation

The installed `83fce570` candidate met every original four-Pi Embedded idle ceiling in three paired runs. Direct exceeded the CPU, RSS, and loop-lag ceilings in the original runs. Warm Daemon exceeded the loop-lag ceiling. Follow-up pairs cleared the Direct CPU and RSS misses and the warm Daemon lag miss. One Direct pair exceeded the lag ceiling on both builds. The larger Embedded runs are observations on one shared Mac under the conditions below.

## Installed Pi observations

The baseline was `6df5436f6fa91a8653bcd358beaa6f51cd48dd08`, with product files matching `b148ed31`. The candidate was `83fce570a1c263dafc0a4da58f8bd2d7146ece03`. Both used installed Pi `1.7.0`, Harness `0.73.0`, and Server `0.16.0` on an Apple M3 Max arm64 Mac with Node `24.22.3`. Each run installed its pinned packages offline into a fresh private agent. The runner requested 3,000 ms per sample window, verified the effective backend, and issued an actual `bg_task_list` through Pi. Warm Daemon used a separately staged runtime with pinned Node `24.14.1`, and its resource samples include the daemon and guardian. [Parent fixture and ceilings](../1162/README.md) · [Installed window counters and package integrities](installed-window-counters.json)

The Embedded matrix contains 20 verified trials across eight paired conditions. Four-Pi idle has three pairs. Each other row has one pair. Figures are nearest-rank foreground p50 and p95 within each build and row, pooling the three four-Pi idle repetitions. Startup measures each foreground from spawn to its first `get_state` reply. First list measures RPC prompt to `tool_execution_end`, including the tool dispatch. Every foreground in the verified set exited normally.

| Pi | Workload and startup | Baseline startup p50/p95 (ms) | Candidate startup p50/p95 (ms) | Baseline first list p50/p95 (ms) | Candidate first list p50/p95 (ms) |
| --- | --- | ---: | ---: | ---: | ---: |
| 1 | Idle, simultaneous | 7,835 / 7,835 | 7,224 / 7,224 | 105.96 / 105.96 | 87.50 / 87.50 |
| 1 | Mixed, simultaneous | 6,678 / 6,678 | 6,940 / 6,940 | 91.69 / 91.69 | 84.67 / 84.67 |
| 4 | Idle, simultaneous | 7,720 / 8,455 | 8,298 / 8,670 | 147.15 / 172.96 | 96.42 / 142.00 |
| 4 | Mixed, simultaneous | 7,933 / 7,960 | 9,495 / 9,745 | 151.03 / 166.16 | 99.32 / 121.97 |
| 16 | Idle, simultaneous | 19,299 / 20,236 | 23,191 / 24,037 | 281.04 / 311.59 | 157.24 / 222.23 |
| 16 | Mixed, simultaneous | 20,293 / 21,931 | 24,763 / 25,626 | 281.05 / 329.11 | 181.57 / 230.45 |
| 32 | Idle, simultaneous | 63,192 / 65,526 | 63,643 / 65,258 | 531.33 / 625.00 | 315.81 / 391.87 |
| 32 | Mixed, two starts at a time | 5,691 / 7,435 | 5,854 / 8,493 | 766.23 / 837.46 | 380.84 / 464.62 |

### Four-Pi idle budgets

Values below are the worst candidate sample across the original three repetitions per mode, followed by the original ceiling. Each repetition recorded four ordinary exits. The matched baseline observations are retained in the counters file. The published ceilings come from #1162. [Original comparison budgets](../1162/README.md#four-pi-idle-comparison-budgets) · [All measured repetitions](installed-window-counters.json)

| Mode | Idle CPU (CPU-ms/s) | End RSS sum (MiB) | Worst interval p99 loop lag (ms) | Max RPC startup (ms) | Max first list (ms) |
| --- | ---: | ---: | ---: | ---: | ---: |
| Embedded | 9.78 / 59 | 3,265.44 / 3,309 | 13.34 / 19 | 8,670.29 / 14,580 | 142.00 / 347 |
| Direct | **13.038 / 13** | **3,410.91 / 3,325** | **20.89 / 14** | 6,356.22 / 9,181 | 57.56 / 91 |
| Warm Daemon | 13.03 / 23 | 3,335.48 / 3,729 | **29.20 / 20** | 6,646.00 / 9,926 | 284.40 / 376 |

In two further Direct pairs, the candidate stayed within the CPU and RSS ceilings, with maxima of 9.77 CPU-ms/s and 3,123.28 MiB. The reversed-order pair recorded 31.59 ms candidate lag and 29.38 ms baseline lag, both above 14 ms. Both additional warm Daemon pairs met the 20 ms lag ceiling, with an 18.12 ms candidate maximum. The original misses remain part of the comparison. [Four-Pi controls](installed-window-counters.json)

### Resource cost at scale

The candidate recorded fewer idle SQLite `SELECT` calls at every count and one sampled foreground thread per idle Pi, compared with two in the baseline. The measured active cost varied by scale. For example, the 16-Pi mixed active sample recorded 714.5 versus 309.2 CPU-ms/s and 66.39 versus 33.06 ms worst interval p99 loop lag for candidate and baseline. At 32 Pi with ordered startup, active end RSS was 9,058 MiB candidate versus 11,657 MiB baseline, while active CPU was 530.6 versus 483.5 CPU-ms/s. These are single pairs on the shared Mac. The samples include the running job processes. Cache state, host load, and the startup schedule limit comparisons across conditions.

| Pi and workload | Idle `SELECT` calls, baseline / candidate | Active `SELECT` calls, baseline / candidate | Active busy errors, baseline / candidate |
| --- | ---: | ---: | ---: |
| 1 idle | 52 / 9 | | |
| 1 mixed | 52 / 9 | 150 / 150 | 0 / 0 |
| 4 idle, three repetitions | 262–280 / 36 | | |
| 4 mixed | 264 / 33 | 514 / 501 | 0 / 0 |
| 16 idle | 842 / 135 | | |
| 16 mixed | 808 / 138 | 2,233 / 1,877 | 0 / 2 |
| 32 idle | 1,664 / 267 | | |
| 32 mixed, two starts at a time | 1,679 / 261 | 4,493 / 3,022 | 0 / 15 |

`SELECT` calls sum `sqlite.statements["SELECT.get"]` and `sqlite.statements["SELECT.all"]`. The counters file retains the other statement keys, opens, closes, `exec` and busy errors per window, plus actual window durations, CPU, RSS, process counts, sampled threads and loop lag. Opens and closes are window deltas. For example, neither build opened or closed a measured SQLite connection during the 32-Pi idle-only window. The 32-Pi mixed active window opened and closed nine baseline and 33 candidate connections. A zero delta does not describe how many connections were already open. macOS RSS sums include shared pages once per process. Private memory and PSS, lock wait duration, and aggregate timer and watcher counts were unavailable in these runs. Thread counts show observed threads. The deterministic tests and call paths below provide the worker, timer and watcher evidence. [Window counters](installed-window-counters.json) · [Sampler and comparison definitions](../1162/README.md#four-pi-idle-comparison-budgets)

### The 32-Pi mixed pair used ordered startup

The simultaneous candidate run stopped at startup after Pi 21 exited with `ELOCKED`. The stack ran through `ProjectTrustStore.getEntry`, `resolveProjectTrusted` and `DefaultResourceLoader.reload` before the first runtime RPC. Two other foregrounds required `SIGKILL` in cleanup. A held-lock probe reproduced the same Pi 1.7.0 trust lookup failure on both package pins. After lock release, each install honored the saved deny decision. Earlier baseline SQLite writer contention at the `f142593f` effective-mode check was a separate failure.

The matched control started pairs of foregrounds and waited for both `get_state` replies before spawning the next pair. It left the trust lookup, shared agent directory, workspace authorization, and startup and cleanup deadlines in place. All 32 foregrounds were live at both boundaries of each idle and active window, and all 32 first-list calls were in flight before the first result. Three gated tasks completed exactly once on each build. Both runs recorded 32 ordinary exits and no surviving observed processes. The full startup ramp took 95.27 s on baseline and 99.91 s on candidate. The ordered row measures per-process startup under that schedule. The failed simultaneous startup and its cleanup remain separate evidence. [Project-trust diagnosis and replay in PR #1178](https://github.com/1aboveio/pi-better-harness/pull/1178)

## Capability activation and recovery

The Embedded handshake leaves the read executor dormant. An authorized snapshot or subscription opens one worker per host, and concurrent clients share it. The regression refuses a tampered namespace and an invalid schema before opening a worker, verifies an authorized first read, and observes retirement after unsubscribe. Subsequent demand starts a new snapshot epoch under the same host. Shutdown releases the mutation-store lease. The ordinary projected list path uses one RPC and no preliminary observation connection. Explicit negotiation preserves tool content on the legacy path. Both cross-version pairings were exercised with the `89aa0c46` frontend or host. [Read activation regression](../../../packages/pi-better-server/test/runtime-embedded-read-activation.test.ts) · [Reviewed head](https://github.com/1aboveio/pi-better-harness/pull/1178)

The existing unreferenced Embedded recovery timer runs once per host and pages at most 32 running operations per pass. Its steady cadence is 1,000 ms, or 500 ms while Subagent recovery has demand. A live foreign grant adds no result-supervision watcher, change-feed restoration, or extra mutation-store lease to an idle peer. That was observed in the regression and follows the ownership check before constructing the supervisor. The task fence coalesces foreign owner checks. An active supervisor keeps its existing database watcher and bounded retry. The Background adapter retires after requests and deliveries drain and other demand permits. Runtime Doctor reads capability activity from the host. These are scoped counts and call paths, with aggregate watcher or timer totals unavailable. [Embedded recovery loop](../../../packages/pi-better-server/src/runtime/embedded.ts) · [Result supervision](../../../packages/pi-better-server/src/runtime/result-supervision.ts) · [Shared Background regression](../../../packages/pi-better-server/test/runtime-shared-background.test.ts) · [ADR 0032](../../adr/0032-runtime-performance-design.md)

The mixed measurements exercised three real gated jobs with callbacks disabled. Separate lifecycle tests exercised crash recovery during execution and before result commit, tokenless late completion, exact terminal revision and callback receipt, and contested ownership. Scoped Supervisor tests exercised exact-recipient delivery after Daemon restart, lost acknowledgements, and permission revocation. These tests establish lifecycle behavior independently of the resource samples. [Shared Background tests](../../../packages/pi-better-server/test/runtime-shared-background.test.ts) · [Supervisor delivery tests](../../../packages/pi-better-harness/test/supervisor-delivery.test.mjs) · [Supervisor delivery policy tests](../../../packages/pi-better-server/test/supervisor-delivery-policy.test.ts)

## Installed platform and generation verification

Independent review and all four required checks (`ci`, `macos-sandbox`, `linux-sandbox`, and `windows-verify`) passed on `83fce570`. The candidate warm Daemon runs used staged build `0a09f661ff31726c2a28910d89003af16f87c27838585d5d8a8f34782ba80845`. The baseline used its own matching staged build. The four-Pi pairs and the separate one-Pi candidate attach verified Managed mode and ordinary exits. [Exact CI run](https://github.com/1aboveio/pi-better-harness/actions/runs/48359842589)

| Proof | Verified observation |
| --- | --- |
| [Linux installed generation update and rollback](https://github.com/1aboveio/pi-better-harness/actions/runs/48359842589/job/148503361853) · [artifact](https://github.com/1aboveio/pi-better-harness/actions/runs/48359842589/artifacts/16312094848) | Installed-entry and Embedded reached `done`, and shared Subagents passed. Embedded recorded eight clean exits, a selected Supervisor delivery in one attempt, and a detached task whose result was recovered on resume. Reload kept the session and opened a new runtime instance. An incompatible namespace was refused with its database unchanged. Explicit Direct remained usable and unauthorized launches were refused. The installed update/rollback report had no remaining PIDs. |
| [Native Windows standalone](https://github.com/1aboveio/pi-better-harness/actions/runs/48359842589/job/148503360496) · [Harness](https://github.com/1aboveio/pi-better-harness/actions/runs/48359842589/job/148503360814) | Both installed startup-profile checks passed as an ordinary Windows user. The lanes used `verify-windows-runtime-user.ps1 -Product -DirectOnly` with the respective standalone or Harness package suite. |
| [Supervisor Console](https://github.com/1aboveio/pi-better-harness/actions/runs/48359842589/job/148503361556) · [browser artifact](https://github.com/1aboveio/pi-better-harness/actions/runs/48359842589/artifacts/16311194924) | The hosted browser acceptance step passed and retained scoped settings, Events, and approval screenshots. |
| [Remote on Pi 1.7.0](https://github.com/1aboveio/pi-better-harness/actions/runs/48359842589/job/148503360667) | The native remote browsing and attachment step passed on the pinned Pi version. |

The separate 17-Pi historical replay used ordered starts of two on the same `6df5436f` and `83fce570` packages. Each build had 2,558 retained terminal records and 11 simultaneous running jobs. Each observed 11 exactly-once completions at revision 1 and 17 graceful exits. Baseline and candidate measured 475.31 and 305.94 ms maximum first list, 162.44 and 135.14 idle CPU-ms/s, and 7,174.14 and 5,323.73 MiB idle end RSS. Worst idle interval p99 lag rose from 19.25 to 48.96 ms. The candidate recorded 30 active-window SQLite busy or locked observations, all in non-owner Pi main threads. The baseline recorded zero. The sampler gives neither statement attribution for those errors nor wait duration. Broader integrated qualification remains open in [#1161](https://github.com/1aboveio/pi-better-harness/issues/1161). External corporate Windows acceptance stays with [#1107](https://github.com/1aboveio/pi-better-harness/issues/1107).

## Local replay

Use the [parent fixture instructions](../1162/README.md) and the existing installed runner on the measured checkout. Prepare directories with the pinned package integrities in the [window counters](installed-window-counters.json). Start each run with a new private output directory. Run baseline and candidate serially on the same host using the same requested sample window and shutdown batch. Use the original runner for simultaneous starts.

```bash
# Run from the checkout. BASELINE, CANDIDATE, OUT, and NPM_CACHE are absolute paths.
# OUT is a private parent directory. Each output below must be absent before its run.
runner=scripts/performance/measure-installed-runtime.mjs
env -i PATH="$PATH" npm_config_cache="$NPM_CACHE" \
  PI_BASELINE_SHUTDOWN_BATCH=2 PI_BASELINE_SCENARIO=mixed \
  node "$runner" "$BASELINE" "$OUT/baseline-mixed-32" embedded 32 3000
env -i PATH="$PATH" npm_config_cache="$NPM_CACHE" \
  PI_BASELINE_SHUTDOWN_BATCH=2 PI_BASELINE_SCENARIO=mixed \
  node "$runner" "$CANDIDATE" "$OUT/candidate-mixed-32" embedded 32 3000
```

For the ordered control, copy the runner and its relative imports to private scratch. In that copy, replace the initial readiness block with the following loop inside the existing `startup` phase, after `first` is set. Use the scratch runner and fresh output names in both commands above. Keep the original reports and allow a command slot of at least 215 seconds. Leave verification, idle sampling, the first-tool `Promise.all`, the mixed workload, and shutdown unchanged.

```js
report.startupControl = { batch: 2, gate: "get_state", batches: [] };
for (let index = 0; index < first; index += 2) {
  const count = Math.min(2, first - index);
  const batch = { firstIndex: index, count, startedAt: Date.now() };
  report.startupControl.batches.push(batch);
  const ready = Array.from({ length: count }, (_, offset) => foreground(index + offset).ready);
  save();
  await Promise.all(ready);
  batch.readyAt = Date.now();
}
```

Repeat other Embedded matrix rows with counts 1, 4, 16, and 32 and the recorded workload. Use an exact per-build manifest and short private transport for [warm Daemon](../1162/README.md#warm-daemon-attach). Keep profiling and stress diagnostics outside the sampled runs.

## Historical checkpoints

The staged `585ed8a5` four-Pi runs missed the first-list ceiling at 1,340–1,367 ms. Instrumentation showed the initial subscription waiting for the read worker and an eager Background adapter on the first RPC. The final path runs one authorized scoped query and defers the SDK and settings lock for empty inventories. Preloading the macOS source-watch binding during admission moves its native load out of first use. The worker and watch streams still open on demand. [Read worker](../../../packages/pi-better-server/src/runtime/query-worker.mjs) · [Runtime generator](../../../scripts/sync-runtime-domain.mjs)

The `12e98614` and `281eefc1` first-list checkpoints and the `f142593f` scale campaign refer to earlier packages. The latter recorded 24/24 candidate and 23/24 baseline trials, with 161.10 ms four-Pi idle candidate max first list. Its observed peak RSS was 3,537 MiB, above the original 3,309 MiB ceiling and below the observed 3,720 MiB baseline peak. The old `invalid` Windows VM status and earlier pending Console, Remote, and generation entries predate the hosted checks linked above. [#1160 delivery record](https://github.com/1aboveio/pi-better-harness/pull/1178)
