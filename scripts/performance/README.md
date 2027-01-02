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

`runtime-lifecycle` runs four independent Ubuntu jobs for code PRs and manual
CI runs. The existing `ci` check accepts a skip only for a nonempty prose diff
between verified PR trees. Selector failure still runs the matrix and fails
the aggregate. The aggregate validates each downloaded shard report against
the checked-out revision and the committed manifest. CI retains per-case
measurements, workload logs and the separate pinned-asset setup timings.
Prompt templates and Harness instruction modules are runtime inputs even when
they use Markdown. The selector checks both sides of a rename and allows the
prose exception only for regular, non-executable Markdown in a prose location.

Replay on Linux x64 with Node 24.14.1 and Python 3 after `npm ci`. Use a private
`PI_KV_CACHE` and a fresh evidence directory for each invocation. Stage the
pinned assets before disconnecting from the network.

```sh
node scripts/performance/runtime-inventory.mjs
node scripts/performance/kv-engine.mjs --setup "$PI_KV_CACHE"
node scripts/performance/run-runtime-lifecycle.mjs "$evidence"
node scripts/performance/runtime-report.mjs validate "$evidence/report.json" \
  scripts/performance/runtime-pr-cases.json "$(git rev-parse HEAD)"
node --test scripts/runtime-lifecycle.test.mjs scripts/ci-changed-areas.test.mjs
```

Use `--shard lifecycle`, `--shard kv-structure`, `--shard kv-completions` or
`--shard kv-responses` to replay the exact selection for one CI runner. Each
reports only its own cases. Use `--case <id>` to replay one case. Append `--fault drop`, `--fault duplicate`,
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
| `kv-structure` | Require all 25 named cases, including ordered conditioning checks, workflow and compaction cases, real Background/Subagent callbacks across both providers, and the lost-release watcher regression. |
| `kv-completions`, `kv-responses` | Use isolated pinned CPU engines for the approximately 20K-token replay. Require all 14 foreground turns and all four controls per provider. Each of the 12 eligible warm turns must exceed 95% reuse. |

The inventory reads workspace manifests and discovers worker entry files and
direct `Worker` and `fork` registrations. It uses the installed TypeScript
parser to read calls across lines and follow static local bindings of the Node
launch primitives through imports, re-exports, object literals, and object rest
and spread. Property declarations, reads, and destructuring use the same
JavaScript string-key normalization for fixed primitive keys. Rest keeps only
own properties and excludes the keys extracted by the binding. The resolver
does not evaluate calls to user code or infer a member through an unresolved
key that could replace or exclude it. It inspects declared first-party binaries
and extensions regardless of filename suffix or general source scan exclusions.
The pinned Pi package manager resolves declared files, directories, globs and
overrides, and discovers conventional `extensions/` entries when a package has
no `pi` manifest. An explicit manifest that omits extensions or sets an empty
list disables that convention. Coverage is also required for trusted project
extensions selected from `.pi/extensions/`
or explicitly enabled through project settings, including local packages. Git
checkouts use the index's file list and link targets so personal settings,
ignore files and extensions cannot replace or hide tracked entries. Tracked
project aliases retain their logical names and must resolve within the tracked
tree. Exported source trees use
the files in the snapshot. The resolver reads only local inventory metadata and
never installs or imports extensions. Coverage is
registered against each selected file. The inventory rejects source paths and
symlink targets outside the checkout. Binaries with a recognized shell shebang
retain their inventory entries without JavaScript parsing. Model Router's
bundled Ollama entry keeps the path used in its packed package when the verified
dependency file is hoisted in a source checkout.
Use a statically resolvable relative URL based
on `import.meta.url` for direct registrations. A local `const` and a
`fileURLToPath` wrapper are supported. Missing or out-of-tree files fail the
check. The two packed UI worker URLs are checked against their specific build
sources in a source checkout. `runtime-pr-cases.json` assigns each exact entry
to a case or exemption with a rationale for review. Generated runtime-client
copies follow the canonical inventory.

`runtime-report.mjs` exports `readManifest` and `validateRuntimeReport` for
installed workload and release consumers. Version 1 reports identify the
`candidate`, `suite` and `manifestVersion`. Each expected case ID occurs exactly
once with `status: "passed"`, `trace`, `measurements`, `resources`, `limits` and
its configured `seed`. Each consumer supplies its own manifest and candidate.
Installed qualification can add package, artifact and baseline identities.
Reused PR case IDs must preserve their domain evidence. Named cases require the
exact passing test names. Publication cases require the trusted scale, seed,
owner, lookup and delivery counts, and idle and terminal-replay trace events.
Policy evidence requires all five passes and the one- and sixteen-grant scales.
Producer-supplied limits cannot override these expectations. The `runtime-pr-v1`
suite rejects case IDs without a measurement contract. Installed suites with
their own suite ID still supply their own checks for installed-specific cases.

The Linux watchdog runs the offline KV fixture with a fresh evidence directory.
The child report binds the per-turn observations to the candidate, provider,
trial and slot. The aggregate checks the pinned engine identities and turn
eligibility from source, and requires the measured high-reuse rewrite and
zero-reuse erase controls. Cold and first post-compaction prefills are recorded
separately. The structural shard checks the explicit one-shot loadout change.
The Harness workspace lane also checks one-shot activation and finish through
each of Embedded, Direct and Managed for both serialized providers.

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
The Background cancellation workload also uses the built-in TypeScript loader
in its test process and child hosts, with native-first Jiti for the real Pi SDK
extension load. Both socket cancellation assertions run under the same watchdog.
The three KV shards use the built-in TypeScript loader and the workspace source
resolver. They enable Jiti's native-first loading so Pi can load the real
Harness extensions without eagerly transforming their TypeScript graph. The
watchdog measures the whole startup and still checks the workload event loop.
The two 20K CPU trials verify that b7550 uses batch 2048, microbatch 1024 and
flash attention disabled. The installed trial uses its own microbatch size.

For the two-minute target, compare the longest matrix path from `changes` to
`ci` with the longest existing required path on the same candidate. Include
checkout, locked install, pinned-asset setup, artifact upload and the aggregate
download and verification. The reports include watchdog wall time and peak
process-tree RSS. The hosted critical-path comparison requires Actions timing.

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

## Installed 153K KV cache rehearsal

Use a fresh private root and a private npm cache. Long POSIX fixture paths use
a disposable short Unix socket directory. The preparation step uses the pinned
Pi installation from the installed runtime baseline and the candidate workspace
archives. Run it from the SHA being measured.

```sh
npm ci --no-audit --no-fund
node scripts/performance/prepare-installed-runtime.mjs "$trial_root/p" "$npm_config_cache"
node scripts/performance/kv-engine.mjs --setup "$npm_config_cache"
export PI_KV_CACHE="$npm_config_cache" PI_KV_SHA="$(git rev-parse HEAD)"
node scripts/performance/watch-installed-kv.mjs "$trial_root/watch" \
  node --import tsx scripts/performance/run-installed-kv.mjs "$trial_root/p" \
  "$trial_root/long" direct openai-completions long measured
```

Use `restart measured` for the cold and post-restart checkpoint. `long measured`
also exercises reload, a real Background completion, Goal pause and resume,
and compaction with two follow-ups. Replace `direct` with `embedded` or `daemon`
and `openai-completions` with `openai-responses` for independent trials. The
Managed setup stages the installed artifact's verified private Node and runtime
dependencies before starting Pi. Inference in every trial stays on loopback.
The [hosted rehearsal](../../.github/workflows/installed-kv-rehearsal.yml)
uses standard Linux x64 with six independently schedulable mode/provider jobs.
A PR touching the rehearsal runs structural cases first, then the long
measurement. The setup, structural work and engine share a 13-minute allowance
from setup start within a 15-minute job limit. The remaining time is for
checkout, runner setup and artifact collection. Use the elapsed setup and
watchdog reports, plus the hosted job timestamps, to check the real critical
path including runner scheduling. Manual `structure` and `long` selectors
become available when the workflow is on the default branch.

`report.json` names the case, source SHA, package and dependency digests,
provider, native executor, live backends, recovery timings, expected turns,
and actual engine observations. Use the trusted `installedKvManifest()` for
the selected case and call `validateTrial()` on `report.turns`. Require
`watchdog.status === "passed"`, `watchdog.samplingComplete === true` and
the matching source SHA, mode, provider, scenario and engine pins. Use
`pinnedInstalledEngineIdentity(platform, arch, context)` for the long trial.
The #1427 20K verifier uses `pinnedEngineIdentity` and its own controls. Use
the installed manifest and the installed control ID for this workload.
The observation includes complete token counts, prefill time,
and first-token time separate from stream-open time. Pi's scripted output and
interaction timings are separate from engine measurements. Slot 0 is local to
each fresh llama-server process and remains open across the foreground
restart. Each measured run checks a short erased-slot control and then resets
the slot before the installed cold turn. The short control and local CPU
probes are reported separately from required long turns. The measured trial
sizes the inventory with the pinned tokenizer on a disposable installed
session's provider framing. It checks the actual cold input again in a fresh
session before prefill. Use `long tokenize` to check all input lengths without
prefill. Its `tokenized-only` report carries no cache measurements.

The installed profile uses the same pinned llama.cpp b7550 CPU executable and
the 512-token vocabulary from the pinned `stories260K.gguf`. Its separately
trained `installed-kv-v1.gguf` has one causal Llama block, one attention head,
eight embedding dimensions and a 176,128-cell KV cache. It uses full causal
attention with flash attention disabled, batch 2048 and microbatch 512. The
smaller model keeps the full input and cache while reducing attention work.
It is a fixture for cache behavior, with no language quality benchmark.

The checked-in 47,488-byte GGUF is verified by SHA-256 before launch. To
rebuild it, use Python 3.12.12, NumPy 2.2.6, gguf 0.17.1, PyYAML 6.0.2 and
tqdm 4.67.1. The recipe trains from seed 42 on generated inventory records
for 500 updates. The pinned GGUF is authoritative across BLAS implementations.

```sh
OPENBLAS_NUM_THREADS=1 VECLIB_MAXIMUM_THREADS=1 python3 scripts/performance/train-installed-kv.py \
  "$PI_KV_CACHE/stories260K.gguf" "$trial_root/rebuilt.gguf"
cmp "$trial_root/rebuilt.gguf" scripts/performance/installed-kv-v1.gguf
```

During inference the runner saves the latest numeric `prefillProgress` in the
structural row. This shows how far the engine reached before a deadline.
Only the final native completion supplies the counts used for acceptance.

`automatic structure` and `oneShot structure` verify installed workflows.
`omitCompaction structure` skips the compact RPC and requires the same
transition check as the long case to reject the retained old history.
`subagent structure` verifies one real worker, the exact owner wake and
result, and a quiet peer. `reconnect structure` runs in `daemon` mode. It
opens a new client socket, recovers the original hosted input receipt and
history, and verifies that the next provider request keeps its prefix.
`peers1 structure` and `peers16 structure` use separate fresh states and one
identical Background completion each. Run those cases on the same machine
with the same prepared inputs. The report records work in distinct setup,
admission, idle, completion and result-inspection windows. Counter names
describe observed read operations, bulk SQLite queries, directory scans and
process-start calls. The probe publishes each operation immediately and uses
the worker release file as the boundary. Recurring interval callbacks and
their asynchronous descendants during completion are reported separately
as `concurrentMaintenance`. The idle and completion windows group reads by
process role and source type. The existing `background-notification-reads.test.ts`
checks source-level notification budgets for the same peer counts. Resource
sampling measures observed descendants and sums RSS, so shared pages may be
counted more than once and short-lived children can fall between samples.
Keep structural runs, logs and the native-engine result distinct. Upload the
compact JSON and setup timings. Keep disposable session files and raw engine
logs local.
