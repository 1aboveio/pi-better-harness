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

## Provider prefix and CPU KV reuse

After `npm ci`, run the structural checks with a private temporary directory.
The fixture loads the default Harness component selection from the workspace,
uses the real Pi model registry and serializers, and serves scripted responses
over loopback. The callback cases use real Direct Background and Subagent
processes, including an explicitly configured Subagent default extension.

```sh
node --import tsx --import ./scripts/isolate-registry.mjs --test \
  scripts/performance/kv-structure.test.mjs \
  scripts/performance/kv-callback.test.mjs \
  scripts/performance/kv-measurement.test.mjs
```

Stage the pinned llama.cpp release and GGUF separately. The setup command
reports download or cache verification time for each asset. It supports Linux
x64 and macOS ARM64. Use a fresh private report directory for each replay.

```sh
export PI_KV_CACHE=/path/to/private/kv-cache
node scripts/performance/kv-engine.mjs --setup "$PI_KV_CACHE"

export PI_KV_REPORT_DIR=/path/to/private/new-kv-report
node --import tsx --import ./scripts/isolate-registry.mjs --test \
  scripts/performance/kv-warm.test.mjs
```

Replay either provider with `--test-name-pattern openai-completions` or
`--test-name-pattern openai-responses`. Complete setup before disconnecting
from the network. Replay uses local files and loopback servers and verifies
both assets. Each provider starts a fresh server with one CPU slot, a
24,576-token effective context and seed 42.

The 20K trial constrains the SDK tool list to the real Goal, Todo and Background
tools needed by the case. The structural suite exercises the default tool list
and treats one-shot activation as an explicit change. The measured trial begins
at the long request after Goal setup. The engine tokenizes a framed copy of
the serialized conditioning fields, including ordered tool schemas and history.
The auxiliary compaction request goes only through the scripted provider. The
first subsequent foreground request starts the post-compaction history segment
in the same engine slot. The engine continues to measure both later follow-ups.

Read `<report-dir>/<provider>/report.json` for version 1 evidence. The engine's
`cache_n` and `prompt_n` sum to the complete independently tokenized input.
Each eligible warm turn must exceed 95% reuse. Inputs and credentials stay out
of the report. The structural errors name the first differing field. The late
rewrite and erased slot controls check the structural and reuse detectors
independently.

CI consumers can validate the two provider reports against `goal20kTrial()` and
`validateTrial()` in [kv-measurement.mjs](kv-measurement.mjs). Use the committed
manifest for expected identities and eligibility. The engine and comparison
helpers are reusable with an installed workload and a larger verified context.
Use the outer suite watchdog for the total time and process-tree limits. The
fixture's deadlines bound startup and HTTP exchanges, including response bodies.

The structural fixture follows the local prompt-cache prototype's loopback
provider approach. It adds default package selection, callback wakes, compaction
evidence and the pinned engine replay.
