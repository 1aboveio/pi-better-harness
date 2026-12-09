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

`comparison-summary.json` records the exact runs, sampled thread counts, CPU deltas, SQLite counters and budgets. Run `node scripts/performance/summarize-installed-runtime.mjs RUN_DIRECTORY ...` on equally configured repetitions. The summarizer rejects repeated captures by idle window timestamps and foreground PIDs, including copies under a different path. CPU deltas use same-PID start/end `ps` rows and the actual elapsed window. SQLite deltas span each thread's first and last sample inside the window. Instrumentation reports SQLite calls, including surfaced busy/locked errors. Lock wait duration is unavailable. Cold npm provisioning and diagnostic work are outside idle windows.

The correctness criteria are one effective backend report and one successful tool result per foreground, zero unintended daemon owners for Embedded or Direct, zero leftover fixture servers, and exactly one execution and terminal result for each released task. Selected Supervisor notification coverage has its own evidence requirements.

## Selected Supervisor recipients and unrelated writes

Run `PI_BASELINE_SCENARIO=supervisor` with four foregrounds, a requested 3,000 ms window and private state. The installed owner in slot 0 releases three gated Background tasks with callbacks disabled. Slots 1 and 2 are selected Supervisor recipients and slot 3 is unselected. After the burst, a separate fixture writer confirms one synthetic stall review for slot 1 through the installed coordinator. That writer commits a durable row directly. It does not issue a Console confirmation or call the Daemon's in-process notification path. The eight-second live receipt check measures propagation of this external write. Reopen keeps the same recipient and checks the durable receipt, one attempt and one exact session message. The live miss stays a failing result even when the recovery check succeeds.

| Run | Extra full review-list reads during Background phase, target / selected peer | WAL callbacks during Background phase | Native owner identity reads during Background phase | Peer model starts | Live review | Same-session reopen |
| --- | ---: | ---: | ---: | ---: | --- | --- |
| macOS Embedded `supervisor-embedded-4c` | 0 / 0 | 0 | 32 | 0 | 8,000 ms miss | Separate retry below |
| macOS Embedded `supervisor-embedded-4d` | 0 / 0 | 0 | 21 | 0 | 8,000 ms miss, pending with zero attempts | 27,418 ms including cold Pi restart and Doctor |
| macOS warm Daemon `supervisor-daemon-4a` | 0 / 0 | 0 | 0 through Embedded owner path | 0 | 8,000 ms miss, pending with zero attempts | 2,368 ms including restart and process-mode verification |
| Linux arm64 container Embedded `linux-supervisor-4a` | 37 / 39 | 675 | 53 | 0 | 34 ms to observe the receipt | Live receipt, one attempt |

Each selected recipient initially made one full-list read. Neither unselected session made a recipient list read in these observations. On both macOS reopens, the target made one additional full-list read and two targeted reads, and the peer made zero additional reads. The standalone Embedded reopen recorded zero filename-matched WAL callbacks. The runner hit its 58-second outer limit after recording the original `4d` miss. The standalone run verified all four old foreground PIDs were gone before reopening. The original `4c` miss and all four graceful exits are also retained. On Linux, the extra reads follow the pinned path `recipient.ts` `observeNames` → WAL callback → full drain → `recipientDeliveries`. The counter counts instrumented filesystem callbacks across processes, including callbacks outside the recipient. It counts neither unique SQLite commits nor scheduler wakeups. The Linux query counts demonstrate amplification under unrelated writes at two selected recipients. The macOS run did not observe the same WAL signal on this workload. The Daemon comparison measures an external write, so it cannot establish live Console-to-recipient behavior.

For new runs, the fixture checks the committed writer fence for each selected session in its fresh state before it starts the Background workload. An attached recipient can pass readiness with an empty queue and zero full-list reads. SQLite telemetry counts session-scoped reads that select the delivery payload. It records review-ID lookups separately from full-list pages and excludes cursor-only queries from both counts.

```bash
PI_BASELINE_SCENARIO=supervisor node "$run" "$fixture/scratch/prepared" "$fixture/scratch/supervisor-embedded-new" embedded 4 3000
PI_BASELINE_SCENARIO=supervisor PI_BASELINE_REOPEN_REPORT="$fixture/scratch/supervisor-embedded-4d/report.json" \
  node "$run" "$fixture/scratch/prepared" "$fixture/scratch/supervisor-reopen-new" embedded 4 3000
PI_BASELINE_SCENARIO=supervisor PI_BASELINE_DAEMON_RUNTIME_MANIFEST="${manifests[0]}" \
  node "$run" "$fixture/scratch/prepared" "$fixture/scratch/supervisor-daemon-new" daemon 4 3000 "$PWD/d"
```

The standalone command requires a stopped fixture whose report recorded an eight-second miss and whose private review is still pending. It consumes that pending delivery, so the original `4d` state has already served its purpose. Use a fresh missed fixture on repetition. The inline replay can reopen automatically within a longer command slot.

## Cancellation and callback burst

Run `PI_BASELINE_SCENARIO=lifecycle` with the same installed fixture. One foreground launches four gated Background tasks. It cancels the fourth, repeats the same `request_id`, and verifies the same cancellation receipt and terminal revision. After releasing the remaining three, the fixture checks worker markers, terminal results, one callback per operation, and absence of callbacks or model turns on peers during the release phase. The callback check matches each durable completion ID to the operation ID returned at admission and rejects repeats within or across batches. The active sample window precedes cancellation. Counts below are individual pre-change observations, with RPC and offline model overhead included.

| Run | Active window (requested ms) | Cancel tool result / observed terminal (ms) | Owner callback batches after release (ms) | Graceful foreground exits |
| --- | ---: | ---: | --- | ---: |
| macOS Embedded, one Pi | 1,000 | 778 / 835 | 245, 1,552 | 1/1 |
| macOS Embedded, four Pi | 3,000 | 218 / 280 | 176, 1,021 | 4/4 |
| macOS warm Daemon, one Pi | 1,000 | 381 / 507 | 533, 691, 1,421 | 1/1 |

All three released tasks reached terminal revision 1 in the four-Pi run and the cancelled task remained at revision 1 after retry. That run observed 40 native owner start-token reads through `executionOwnerStatus`, all in the three non-owning Pi PIDs. The single-Pi Embedded run observed zero. The four-Pi Supervisor runs also attributed all measured owner probes to non-owning Pi processes. These counts measure the `/bin/ps` or `/proc/<pid>/stat` calls that succeeded in reaching the identity-read path. Early missing-owner and liveness-check returns are outside this counter. Daemon and Direct use different owner paths. The first four-Pi lifecycle attempt exceeded the 57-second command limit after four admissions. Its fixture workers exited at their own deadlines and the second four-Pi run passed.

```bash
PI_BASELINE_SCENARIO=lifecycle node "$run" "$fixture/scratch/prepared" "$fixture/scratch/lifecycle-embedded-new" embedded 4 3000
PI_BASELINE_SCENARIO=lifecycle PI_BASELINE_DAEMON_RUNTIME_MANIFEST="${manifests[0]}" \
  node "$run" "$fixture/scratch/prepared" "$fixture/scratch/lifecycle-daemon-new" daemon 1 1000 "$PWD/d"
```

This lifecycle comparison uses shared cancellation revisions and durable callback receipts. Direct can run local tasks but lacks the same shared coordinator scenario.

## Linux container and unavailable hosts

The Linux observations used Docker Desktop's arm64 LinuxKit `6.5.11` kernel with four vCPUs, 8,228,286,464 bytes of memory, Node `24.14.1` and UID/GID 1000. This is Linux process and filesystem evidence from an unprivileged container on the same Mac. It does not qualify a standalone Linux desktop. Use the same pinned tarballs and install the locked Pi and OS-specific dependencies on Linux. Do not copy a macOS `node_modules` tree. The first two Embedded runs, on a bind mount and on tmpfs, failed effective-mode verification. RPC exposed `npm installed lock is missing node_modules/@esbuild/linux-arm64`; Doctor reported `unsafe-trust-boundary`. Caching the pinned `@esbuild/linux-arm64@0.28.1` tarball and reinstalling from the existing lock resolved the failure. The Linux cold Daemon attempt timed out waiting 40 seconds for verified transport during provisioning. Pi exited normally and no ready Daemon was established.

| Successful Linux run | Startup / first owner tool (ms) | End idle RSS / PSS / private (KiB) | Graceful exits |
| --- | ---: | ---: | ---: |
| Direct, one Pi | 12,442 / 96 | 629,444 / 608,844 / 588,184 | 1/1 |
| Embedded, one Pi | 11,503 / 842 | 678,812 / 655,620 / 632,492 | 1/1 |
| Embedded, four Pi with selected Supervisor | 9,844–10,060 / 25 | 2,526,388 / 2,351,224 / 2,306,688 | 4/4 |

Linux PSS and private memory use `/proc/<pid>/smaps_rollup` (`Private_Clean` plus `Private_Dirty`). End-active totals for the four-Pi Linux run were 2,835,720 KiB RSS, 2,415,460 KiB PSS, and 2,366,108 KiB private, including sampled worker processes. Equivalent macOS private/PSS values were unavailable. The local Parallels Windows VM reported `invalid`. There was no accessible ordinary-user Windows host. Installed shared Embedded selects macOS/Linux in this revision. Compare Daemon and Direct on Windows where supported. The external corporate-device gate remains with #1107.

For container replay, mount the checkout read-only at `/repo`, the private fixture at `/fixture`, and a private Linux tmpfs at `/p` (`uid=1000,gid=1000,mode=0700,exec`). Use the locally available `node:24.14.1-bookworm` arm64 image and `--user 1000:1000`. Create `prepared-linux` from the Mac `prepared.json`, Pi and Harness npm manifests and lockfiles, with its `tarballs` pointing to the original fixture tarballs. In `prepared-linux/pi`, run `npm ci --offline --ignore-scripts --no-audit --no-fund`. Set `npm_config_cache=/fixture/tools`. When needed, seed the cache with `npm cache add https://registry.npmjs.org/@esbuild/linux-arm64/-/linux-arm64-0.28.1.tgz`; fixture `npm ci` validates it against the original lockfile integrity. Then run the following in `/repo` and copy the report and samples outside `/p` before leaving the container.

```bash
node scripts/performance/measure-installed-runtime.mjs /fixture/scratch/prepared-linux /p/single-embedded embedded 1 3000
node scripts/performance/measure-installed-runtime.mjs /fixture/scratch/prepared-linux /p/single-direct direct 1 3000
PI_BASELINE_SCENARIO=supervisor node scripts/performance/measure-installed-runtime.mjs \
  /fixture/scratch/prepared-linux /p/selected-supervisor embedded 4 3000
```

## Retained measurements and remaining comparisons

`supervisor-lifecycle-native.tar.gz` retains reports, raw RPC, session entries where available, worker markers, sampler JSONL and focused-check logs. `detail-summary.json` sums the last sampled cumulative row of each PID/thread. It reports instrumented connection opens/closes, `SELECT` calls, `INSERT`/`UPDATE`/`DELETE` calls, `exec` and surfaced busy errors. The timings and counts exclude the fixture writer and may omit operations between a thread's last sample and exit. These totals cover different run durations, so use the per-run phase samples for rate comparisons. SQLite lock-wait duration was unavailable. The isolated reopen check and Linux live check each recorded one durable receipt and one intended message, with zero peer messages in the observed sessions. The data does not establish loss rates over a longer period.

Run `node --test scripts/performance/installed-runtime-observations.test.mjs` to replay the review regressions. The tests exercise zero-read readiness with two committed writer fences, cursor and payload query counts through the SQLite preload, a duplicate row and event ID inserted into the archived lifecycle batch, a duplicate across batches, and repeated or copied budget inputs. The nine distinct archived captures still reproduce the agreed budget summary.

Six focused generation/recipient tests passed with the repo's `tsx` loader and registry isolation. The wider targeted-file run recorded a daemon startup error, `Startup admission: startup intent has no activation journal`. A separate generation test run recorded `generation remained after the inherited reader exited`. Both logs are retained, alongside the initial manual invocation's module-loader errors. No package startup policy or product runtime was changed.

### Installed Embedded package update acceptance

Run `bgs_d27879befdfd714da65d` passed on the unchanged baseline product at `b148ed31`. With Pi `1.7.0`, Node `24.14.1`, `fd` `10.4.2`, and a short private socket path, the driver reached `done` and all 13 foregrounds exited with code 0. It verified cross-generation observation and cancellation, Subagent receipt and continuation replay, Background completion and recovery after the last foreground exited, session reload, incompatible-schema refusal with the database left intact, and Navigator stop by the owning session. [Run summary and artifact identities](installed-update-summary.json)

Earlier attempts remain part of the evidence. The long-path run failed at `legacy-exact-resume` because the 147-byte socket path exceeded the 103-byte limit. A short-path attempt exited at `ordinary-subagent-cross-generation` when the sibling foreground exited early. A subsequent pinned-Node attempt stopped at `navigator-controls` with `Navigator list`. The successful run used the short path and supplied `fd` on `PATH`. The separate macOS live Supervisor misses remain recorded above.

To reproduce the acceptance, use a clean checkout of `b148ed31`, installed workspace dependencies, public npm access for pinned historical artifacts, and a command slot that covers provisioning and the driver's 180-second allowance. Put Node `24.14.1` and `fd` `10.4.2` on `PATH` before starting. The private root contains `wave0-update-*/embedded.json` and the driver logs. A successful report has stage `done` and 13 clean exits.

```bash
private_root="$(mktemp -d /tmp/p1162.XXXXXX)"
private_root="$(cd "$private_root" && pwd -P)"
npm_config_cache="$private_root/npm-cache" node packages/pi-better-server/test/support/run-installed-generation-update.mjs \
  "$private_root" embedded > "$private_root/installed-update.log" 2>&1
```

Further comparisons require repeated matched historical runs, a verified Linux Daemon runtime, native Windows Daemon/Direct, and timing instrumentation that can attribute SQLite lock waits separately from queries. Keep the four-Pi idle budgets above scoped to their original macOS repetitions.
