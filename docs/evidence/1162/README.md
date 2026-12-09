# Installed runtime baseline checkpoint

Measured product source `6df5436f6fa91a8653bcd358beaa6f51cd48dd08`, Harness `0.73.0`, Server `0.16.0`, and Pi `1.7.0`. Daemon uses the archive's private Node `24.14.1`. Pi uses Node `24.21.0`. See `prepared.json` for the package commands and SHA-512 integrities. The underlying checkout used the pre-change product files with the measurement scripts added.

## One installed Pi per mode

Runtime Doctor reported Embedded (`backend=embedded` for Background Tasks and Subagents, `embedded-shared`, host PID equals Pi), Daemon (`backend=managed` for both, verified Server PID distinct from Pi), and Direct (`backend=direct` for both, no daemon owner). In each case the real `bg_task_list` tool succeeded through Pi RPC with an offline scripted model and Pi exited with code 0. Daemon cleanup also checked that Server and guardian had exited.

Measured on Apple M3 Max, 16 logical CPUs, 128 GiB memory, macOS/Darwin `24.6.0` arm64. Each run used fresh, private agent and runtime state. npm packages were installed before recording startup. The idle workload had no tasks, no interaction, and a 3-second requested sample window. Doctor actively reads diagnostics outside the idle sample. The successful Daemon run downloaded and staged a cold runtime before idle sampling. Its RPC `get_state` response preceded managed readiness.

| Mode | RPC startup (s) | First Background list turn to tool result (ms) | End-window RSS sum (MiB) | CPU delta across the window (ms) |
| --- | ---: | ---: | ---: | ---: |
| Embedded | 7.63 | 108 | 830 | 40 |
| Daemon | 6.32 | 346 | 1,157 | 30 |
| Direct | 6.43 | 18 | 596 | 0 at `ps` resolution |

RSS and CPU columns come from `ps` start/end snapshots of the fixture processes, including the live Daemon and guardian. RSS is a process sum, with shared pages counted in each process. CPU time is rounded to the native `ps` display precision. Per-PID and per-thread JSONL from the preload includes CPU microseconds, RSS bytes, p99 lag over each 250 ms sample, SQLite opens/closes, statement calls by verb and method, exec calls, and surfaced busy/locked errors. Threads contribute SQLite and lag samples when they inherit the preload. They share the PID's process memory and CPU. The instrumentation adds sampling and SQLite wrapper overhead. This data does not establish partitioned memory, SQLite lock wait durations, or comparisons of fully ready startup time. Background list latency includes the local fake-model turn through tool result. The checkpoint runs share a workstation and earlier runs overlapped, so treat timing and resource figures as individual observations.

## Replay

From the assigned checkout, set `fixture` to an absolute private run directory that contains `scratch` and `tools`. npm preparation needs public npm access. Cold Daemon startup also provisions pinned Node and its dependencies. On macOS and Linux, use a fresh private transport whose absolute socket path fits 103 bytes. This checkout used its unused `d` directory because the assigned scratch path alone was 98 bytes. The runner removes the transport after its verified owners exit.

```bash
fixture="$(cd ../../resources/1162 && pwd -P)"
env -i PATH="$PATH" HOME="$fixture/scratch" TMPDIR="$fixture/scratch" \
  npm_config_cache="$fixture/tools" npm_config_registry=https://registry.npmjs.org \
  npm ci --ignore-scripts --no-audit --no-fund --prefer-offline --fetch-retries=0 --fetch-timeout=14000
env -i PATH="$PATH" node scripts/performance/prepare-installed-runtime.mjs \
  "$fixture/scratch/prepared" "$fixture/tools"
export npm_config_cache="$fixture/tools"
run=scripts/performance/measure-installed-runtime.mjs
node "$run" "$fixture/scratch/prepared" "$fixture/scratch/serial-embedded-1" embedded 1 3000 "$PWD/d"
node "$run" "$fixture/scratch/prepared" "$fixture/scratch/daemon-1b" daemon 1 3000 "$PWD/d"
node "$run" "$fixture/scratch/prepared" "$fixture/scratch/direct-1" direct 1 3000
```

`checkpoint.tar.gz` preserves per-run reports, raw RPC streams and sampler JSONL. It includes the fixture's failed attempts. The first Embedded run copied an npm tree and `bg_task_list` returned `No existing runtime registration`. The runner now installs directly into the disposable agent with `npm ci` so Embedded can validate the installed tree. The first Daemon mode check saw `execution.profile (pending)`. The runner now waits for the verified daemon. A later cold Daemon and a warm-cache experiment both failed at `daemon-startup` with `verified daemon transport: timed out after 40000 ms`. The failed warm experiment is excluded from the fixture interface and the numbers above.

## Idle scale on macOS

These runs used the same package artifact and one shared private agent directory per run. The table separates proof of runtime mode and first tool from graceful cleanup. The runner stops its own foregrounds after a 5-second grace period and treats escalation as a cleanup failure. The `settled-*` runs wait for Pi's RPC `agent_settled` event before closing stdin and save the report after each phase.

| Mode | Foregrounds | RPC startup range (ms) | First tool range (ms) | End-window RSS sum (MiB) | Graceful exits |
| --- | ---: | ---: | ---: | ---: | ---: |
| Embedded | 4 | 10,203–10,239 | 253–302 | 2,634 | 4/4 |
| Direct | 4 | 7,823–7,864 | 78–91 | 1,375 | 4/4 |
| Embedded | 16 | 21,005–22,692 | 232–315 | 13,136 | 7/16 |
| Direct | 16 | 13,157–13,295 | 36–77 | 10,722 | 16/16 |
| Embedded | 32 | 64,600–65,670 | 376–565 | 24,526 | 4/32 |
| Direct | 32 | 14,928–15,375 | 57–162 | 18,109 | 0/32 |

Every foreground in the table passed the effective backend and tool checks. Each used a 3,000 ms idle window. Run with the replay environment above and substitute the output name, mode and process count from `idle-scale.tar.gz`. That archive also retains the first 16-process Embedded shutdown failure (16 forced stops) and first Direct attempt (95-second outer timeout with RPC and sampler output but no final phase report). The exit failures measure behavior under this fixture's simultaneous shutdown and fixed grace period. The fixture does not attribute the stalls to a specific product component.

## Mixed Background Tasks on macOS

Set `PI_BASELINE_SCENARIO=mixed` and run the replay command for Embedded and Direct with count 4, window `3000`, and fresh outputs `mixed-embedded-4` and `mixed-direct-4`. One of four installed Pi sessions launched three real Background tasks and held them behind a private file gate during the active window. Releasing the gate together produced exactly one start and one finish marker per task. The owner observed three successful terminal statuses through `bg_task_status`. Eight foregrounds across both runs exited normally.

| Mode | Active window end RSS sum (MiB) | Processes at window end | Owner status observations after release (ms) |
| --- | ---: | ---: | --- |
| Embedded | 3,751 | 10 | 393, 563, 728 |
| Direct | 3,204 | 7 | 42, 62, 83 |

`mixed-four.tar.gz` contains the raw samples, RPC streams, execution markers and reports. Status observations include sequential polling through Pi RPC. Callbacks were disabled, so these times describe terminal status visibility only.

## Historical 17-session replay

`PI_BASELINE_SCENARIO=historical` seeds 2,558 synthetic terminal operations with the installed coordinator, starts 17 independent Pi foregrounds, and uses one owner to launch 11 real gated Background jobs. The fixture checks both counts from the private database immediately before the active window. The owner and 16 peers are idle during the 3,000 ms window. The first Pi runs Runtime Doctor. Its peers report the same live process status event without the additional filesystem diagnostics. This reproduces the reported record counts with newly generated tasks and known live processes. Direct keeps Background task records per live session and cannot replay the same shared durable history.

| Mode | Active end RSS sum (MiB) | Latest terminal status after release (ms) | Graceful exits |
| --- | ---: | ---: | ---: |
| Embedded, fresh runtime and agent | 12,169 | 1,368 | 4/17 |
| Daemon, staged runtime and fresh agent | 8,962 | 1,506 | 17/17 |

Both completed runs recorded exactly one execution and one completion marker per job, followed by 11 successful terminal statuses. The table reports observations from these runs. `historical.tar.gz` retains both reports, samples and markers, plus the unsuccessful Embedded probes. `history-embedded-17a` hit a 58-second outer timeout during task admission. It saved 9 admissions before the timeout and the fixture workers exited. `history-embedded-17c` recorded `database is locked` in the Embedded coordination startup path, then hit the 57-second outer timeout during cleanup. `history-embedded-17b` passed runtime and result checks, with 13 foregrounds force-stopped at the measured five-second shutdown grace.

### Warm Daemon attach

Set `PI_BASELINE_DAEMON_RUNTIME_MANIFEST` to the absolute, private `runtime.json` under the successful cold run's `agent/managed-runtime/releases` directory. The runner validates the content ID against the installed client's pin, then launches the staged build with its private Node and the product Server CLI, using fresh agent state and an unused transport. Pi's Managed client performs its normal verified handshake. Keep that cold run's staged release available for repetition, or provision the same source artifact afresh. This warm setup excludes package activation and downloads from foreground startup. Replay the same commands against a candidate using its own matching staged release.

```bash
manifests=("$fixture/scratch/daemon-1b/agent/managed-runtime/releases/"*/runtime.json)
export PI_BASELINE_DAEMON_RUNTIME_MANIFEST="${manifests[0]}"
node "$run" "$fixture/scratch/prepared" "$fixture/scratch/staged-daemon-4a" daemon 4 3000 "$PWD/d"
PI_BASELINE_SCENARIO=historical node "$run" "$fixture/scratch/prepared" "$fixture/scratch/history-daemon-17a" daemon 17 3000 "$PWD/d"
env -u PI_BASELINE_DAEMON_RUNTIME_MANIFEST PI_BASELINE_SCENARIO=historical \
  node "$run" "$fixture/scratch/prepared" "$fixture/scratch/history-embedded-17b" embedded 17 3000
```

Warm Daemon runs at 4, 16 and 32 foregrounds all passed mode and first-tool checks. End-window RSS sums were 3,729, 10,370 and 17,690 MiB respectively, including Server and guardian. Graceful exits were 4/4, 1/16 and 0/32. `daemon-warm.tar.gz` preserves reports and samples. It includes `seeded-daemon-4a`, which seeded the verified Node archive via `PI_BASELINE_DAEMON_NODE_ARCHIVE` and still hit the 40-second startup deadline during dependency installation. `staged-daemon-16a` hit the 57-second outer limit during per-session Doctor diagnostics. The rerun used the lighter process-status event for peers. Both native daemon owners were confirmed gone after the timed-out run and before reusing the transport.

### Shutdown schedule

Run the idle scenarios with `PI_BASELINE_SHUTDOWN_BATCH=2` to close two foregrounds at a time, using the same five-second limit per foreground. At 16 Embedded foregrounds, the simultaneous close run `settled-embedded-16` had 7/16 graceful exits and the batched run `batched-embedded-16` had 16/16. At 32 Direct foregrounds, the simultaneous run `settled-direct-32` had 0/32 graceful exits and the batched run `batched-direct-32` had 32/32. Simultaneous Daemon shutdown also escalated at scale. The batched probes ran separately on the same machine, build, and fixture. These observations show sensitivity to shutdown concurrency and leave product-specific attribution open. See `comparison-runs.tar.gz` for batched reports and sampler data.

## Regression comparison

Keep #675's counts as separate Server evidence. Its deterministic empty-store probe recorded 170 running-operation queries and 170 outbox queries for 17 `ObservedWaitHost` instances and 10 manual reconciles each. This used instances in a probe, without 17 independent installed Pi processes. The historical user report had 17 idle sessions, 2,558 terminal records and 11 running records, with task liveness and CPU attribution unverified. On macOS at `4bb393f2`, Background publication for one task read the shared inbox once and sent zero unrelated notifications at either 1 or 16 unrelated sessions. One completion rebuilt one owner snapshot. Legacy index maintenance made 4 and 34 checks respectively when legacy tasks were present. Preserve these measured comparison counts within their original scope. [#675](https://github.com/1aboveio/pi-better-harness/issues/675)

### Four-Pi idle comparison budgets

The following ceilings are the maximum across three verified repetitions per mode, rounded upward to integer units. Use them to compare the combined candidate on the same machine, fixture, and requested 3,000 ms window. Embedded and Direct have fresh agent/runtime state. Daemon has fresh agent state and a warmed, separately launched runtime. Startup measures spawn to the first RPC response. These are local comparison budgets for this workload. Larger scales, historical workloads, and cold Daemon startup have separate individual observations.

| Mode | Idle CPU (CPU-ms/s) | End RSS sum (MiB) | Worst interval p99 loop lag (ms) | RPC startup (ms) | First Background list (ms) | Minimum graceful exits |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Embedded | 59 | 3,309 | 19 | 14,580 | 347 | 4/4 |
| Direct | 13 | 3,325 | 14 | 9,181 | 91 | 4/4 |
| Daemon, warm attach | 23 | 3,729 | 20 | 9,926 | 376 | 4/4 |

`comparison-summary.json` records the exact runs, sampled thread counts, CPU deltas, SQLite counters and budgets. Run `node scripts/performance/summarize-installed-runtime.mjs RUN_DIRECTORY ...` on equally configured repetitions. CPU deltas use same-PID start/end `ps` rows and the actual elapsed window. SQLite deltas span each thread's first and last sample inside the window. Instrumentation reports SQLite calls, including surfaced busy/locked errors. Lock wait duration is unavailable. Cold npm provisioning and diagnostic work are outside idle windows.

The correctness criteria are one effective backend report and one successful tool result per foreground, zero unintended daemon owners for Embedded or Direct, zero leftover fixture servers, and exactly one execution and terminal result for each released task. Selected Supervisor notification coverage has its own evidence requirements.

Remaining #1162 coverage includes selected Supervisor recipients, unrelated writes, callback delivery during completion bursts, update and recovery, and clean repeated historical captures. Still unmeasured are private/PSS memory, SQLite wait durations, owner verification calls, WAL/event wakeups, review-list calls, cancellation and notification latency, and duplicate or lost durable notifications. This checkpoint ran on macOS only. Linux and ordinary-user Windows measurements need native test hosts. In this revision the installed shared Embedded path selects macOS/Linux, so compare Daemon and Direct on Windows where supported. The external corporate-device gate remains with #1107.
