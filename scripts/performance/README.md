# Performance Budgets

Run `npm run test:performance` to exercise assignment projection through the real
Navigator and Goal activity entrypoints. All records and coordinator state live in
a disposable directory; the command does not use the user's Pi registry.

The workload combines 200, 1,000 and 2,000 historical records with 1, 20 and 50
displayed rows. Each consumer performs three fresh refreshes. The assertions bound
metadata reads to one initial identity scan, then only the relevant conversations,
plus Goal's owner-row reads.
The former per-row scan fails this budget even on a fast machine.

Each fixture also mounts the real Navigator main-list component over the real
Subagents projection and coordinator database. After warmup, sixty identical paints
must make zero provider calls, metadata reads and SQLite connections. External
refresh, component remount and session disposal are covered by Navigator tests;
the registered list-tool test bounds filtering, formatting and cursor reads.

CPU time and wall time are diagnostic metrics, not fixed pass/fail thresholds on
shared runners. Set `PI_PERF_REPORT` to an output file to retain the JSON report.

## Runtime I/O

`npm run test:runtime-io` runs in the `scripts-1` lane whenever `workspace-ci`
is selected. Run it from the repository root after `npm ci`. The fixtures use
temporary registries and databases. Compare counts from a single recovery tick
after startup with 1, 16 and 32 unrelated Embedded hosts.

| Workload | Regression check |
| --- | --- |
| One active task | One grant page, one owner lookup, one process probe and no deadline file reads across the group. |
| Background-only followers with a current discovery holder | No namespace path checks, process probes or writes. Each follower still makes three SQLite reads per tick. |
| 10,000 terminal records | Expiry searches the running index without a temporary sort. |
| Repeated callback failure | Automatic retries back off independently. A fresh completion remains eligible within its own batch window. |
| Unchanged diagnostics journal | A cold series of 1, 16 or 32 unrelated successes takes one journal read and one lock cycle. |
| 24-hour deadline | Earlier results survive. A failed stop remains recoverable and malformed records cannot block later pages. |

The session counts refer to independent Embedded hosts. The Supervisor recipient
tests separately count attachments sharing a timer inside one process. The SSH
tests vary the number of recent tasks in one origin. These dimensions exercise
different sources of repeated work. The package suites also check cancellation,
missed notifications and teardown.

## Assignment projection CI selection

The existing `workspace-ci` job runs the budget for PR changes to assignment
projection, Navigator, Goal activity, shared coordinator observation, their
regression tests and package configuration, the performance scripts, or CI
configuration. The exact path rules live in [ci-selection.mjs](ci-selection.mjs).
Docs-only and unrelated PRs skip the performance step. Manual `workflow_dispatch`
runs include it by default; other existing checks keep their current behavior.

Selection uses the base repository's read-only PR files API, including every
page and both names of a renamed file. Fork PRs need no write token or secrets.
An incomplete response, API failure, or changed PR revision conservatively runs
the budget instead of risking a missed regression.

When the performance step runs, CI uploads its report after success or assertion
failure. Skipped runs do not attempt an upload. The step has a two-minute timeout.

This budget covers repeated lineage I/O. Future hotspots need their own observable
budget: for example, no foreign outbox claims during idle reconciliation, no
unchanged-state database writes, or bounded work per timer tick. CPU-only regressions
need repeatable profiling and comparison on a controlled runner; passing an I/O
budget alone cannot rule them out.

## Installed Pi baseline

The [#1162 checkpoint](../../docs/evidence/1162/README.md) records the first
actual packaged Pi startup and idle samples for Embedded, Daemon and Direct.
It links the runnable fixture, exact commands, raw counters and outstanding
comparisons. Run this fixture locally with private state.

## Common PR runtime lifecycle

`runtime-lifecycle` runs on Ubuntu for code PRs and manual CI runs. The existing
`ci` check accepts a skip only for a nonempty prose diff between verified PR
trees. Selector failure still runs the common job and fails the aggregate.
A run must succeed and validate the complete report against the checked-out
revision. CI retains the report, per-case measurements and workload logs.
Prompt templates and Harness instruction modules are runtime inputs even when
they use Markdown. The selector checks both sides of a rename and allows the
prose exception only for regular, non-executable Markdown in a prose location.

Replay on Linux with Node 24 and Python 3 after `npm ci`. Use a fresh evidence
directory for each invocation.

```sh
node scripts/performance/runtime-inventory.mjs
node scripts/performance/run-runtime-lifecycle.mjs "$evidence"
node scripts/performance/runtime-report.mjs validate "$evidence/report.json" \
  scripts/performance/runtime-pr-cases.json "$(git rev-parse HEAD)"
node --test scripts/runtime-lifecycle.test.mjs scripts/ci-changed-areas.test.mjs
```

Use `--case <id>` to replay one case. Append `--fault drop`, `--fault duplicate`,
`--fault leak` or `--fault stall` to `--case background-1` for a negative control.
Each command exits unsuccessfully. The publication assertions distinguish zero
deliveries, two deliveries and a retained subscription. The stall trips the
heartbeat limit and records which descendants were reaped. The inventory test
adds a disposable extension and worker and checks that both are named in the
failure.

| Case | Boundary and budget |
| --- | --- |
| `background-1`, `background-16` | One completion through SQLite and the real subscription encoder. Vary unrelated sessions from 1 to 16 and old records from 0 to 1,000. Require one task lookup, one owner snapshot and zero unrelated notifications. Replay seeded attach/dispose and reordered frames. |
| `background-legacy` | Existing terminal-publication tests count legacy maintenance separately and require zero legacy index checks in their publication window. |
| `policy-grants` | Hold 1 and 16 admissions at the transport boundary. Require one publication for a snapshot request. Restrict and restore policy, then verify old grants are revoked and callbacks are disposed. |
| `receipt-recovery`, `expiry-backoff` | Recover an exact Background result and persist the owner receipt. Advance virtual time for expiry and bounded retries. |
| `receipt-replay` | Terminate the native owner after Pi persists the completion and before its receipt RPC reaches the Daemon. Reopen the same session, observe the same event ID, and require one transcript entry, terminal revision and execution. |
| `subagent-park-resume`, `subagent-cancel` | Use the scripted provider with a real Managed Pi worker. Park and resume the saved conversation, or call `subagent_stop` while the original worker is still live. |
| `runtime-cancel` | Exercise authorized Background cancellation through the runtime socket. |

The inventory reads workspace manifests and discovers worker entry files and
direct worker URL registrations. `runtime-pr-cases.json` assigns each exact entry
to a case or exemption with a rationale for review. Generated runtime-client
copies follow the canonical inventory.

`runtime-report.mjs` exports `readManifest` and `validateRuntimeReport` for
installed workload and release consumers. Version 1 reports identify the
`candidate`, `suite` and `manifestVersion`. Each expected case ID occurs exactly
once with `status: "passed"`, `trace`, `measurements`, `resources`, `limits` and
its configured `seed`. Each consumer supplies its own manifest and candidate.
Installed qualification can add package, artifact and baseline identities.

The real offline KV fixture from #1454 will join this job when its replay
command and report contract land. Register its required case in the manifest
and run the fixture through the Linux watchdog. Validate its versioned identity
and measured per-turn evidence before emitting a passing case. A missing,
partial or unsuccessful fixture report must fail the aggregate. Keep setup
timing separate and measure the combined job on the hosted runner before
accepting the new workload.

The external Linux watchdog samples the isolated tree every 50 ms and adopts
orphaned descendants for cleanup. RSS sums resident pages for sampled processes.
CPU uses sampled process time and reaped process usage. I/O uses kernel `rchar`
and `wchar`, including cached operations. A parent's counters include the
children it has waited for. Samples combine the current tree's counters with
the final counters of processes reaped by the watchdog. The process count
combines sampled identities and observed Node spawn attempts. Short-lived native
grandchildren can escape process-count sampling. Operation counts enforce the
tighter amplification budgets.

The legacy publication, Embedded receipt, receipt replay and Subagent
cancellation workloads use Node's built-in TypeScript loader to bound module-open
concurrency. The watchdog measures their entire startup, test execution and exit.

For the two-minute target, compare the common job's path from `changes` to `ci`
with the longest existing required path on the same candidate. Include setup,
locked install and artifact upload. Workload wall time is in the report. The
hosted critical-path comparison requires Actions step timing.
