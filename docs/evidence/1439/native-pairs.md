# Reinstalling and calibrating native hosted A

This is the #1439 source-archive procedure. It retains an independently
reinstallable target and measures the native hosted RPC path on one runner.
#1428 owns packaged release qualification, previous-release comparisons,
process-tree budgets, and the wider host and context matrix.

## Native execution adapter

`HostedSession` owns the generation, writer and read checks, input and
cancellation claims, recovery eligibility and event log. Its default
`NativeHostedExecutor` maps input to the existing `AgentSession` preflight,
queue and turn lifecycle. It also owns live cancellation targets, native
shell and compaction execution, and the SDK work and persistence observations
used by maintenance. Session metadata, history and extension binding still
use the existing native session support. The client uses the same RPC and
subscription interfaces.

The host commits a dispatch attempt before entering the adapter and commits
withdrawal before asking the executor to clear the queue. The executor checks
the target again immediately before aborting if queue publication can have
changed it. Native receipts correlate actual invocation, persisted entry and
provider result by message identity. The host stores and publishes the
confirmed stages. A missing correlation leaves the stage unknown. The host
fences dispatch first on close, calls abort before releasing dialogs, and lets
extension shutdown finish before the adapter disposes the SDK context.

## Preserve and install the target

After native parent squashes, the coordinator records the permanent
pre-extraction commit and Git tree, lockfile digest, workload revision and
environment. Retain an addressable ancestor on the draft PR before the B squash,
or preserve the exact source archive through the controlled evidence store.
Retain the engine and model identities and make sure the matching dependency
bytes are available from the npm cache or lockfile URLs with integrity checks.
A movable branch name or a local install path is insufficient.

From the pinned workload checkout, run the following for each new install
directory. `SHA` is the full commit ID, `DEST` is a new owned scratch directory,
and `ARCHIVE` is a new file outside the checkout. Repeat extraction and `npm ci`
into a second directory for A/A. Use the same Node, npm, release of the engine,
and filesystem and runner settings. See [the installed runtime fixture](../../../scripts/performance/prepare-installed-runtime.mjs)
for the separate package-based installation procedure.

```sh
mkdir -m 700 "$DEST"
git archive --format=tar --output="$ARCHIVE" "$SHA"
tar -xf "$ARCHIVE" -C "$DEST"
(cd "$DEST" && npm ci --allow-remote=all --no-audit --no-fund)
git rev-parse "$SHA^{tree}"
shasum -a 256 "$ARCHIVE" "$DEST/package-lock.json"
```

Use `npm ci --offline` when the owned npm cache already contains every dependency.
Keep the install log. Do not copy `node_modules` from a different revision, run
out of a user's installed workspace, or point the target at a worktree. The
driver checks tracked Server, Goal and Background bytes against the named
commit after installation. It records the verified tree, dependency lock and
SDK identity, and starts the daemon by absolute path inside that installation.
The Goal lane explicitly loads the target's extensions. The driver, client and
Goal fixture command come from the fixed workload checkout on both sides.

Use the full A commit `584980c564078cf83e740c0b43396e86cf5156e2`, retained in
[#1467](https://github.com/1aboveio/pi-better-harness/pull/1467), as `SHA` in the
archive command above. The tree is `74e0db999efdce82c86ad6b49c973accbaba9726`
and the SDK is Pi 1.0.0. Check the generated source archive and installed
lockfile against the calibration lock before any comparison.

| Input | SHA-256 |
| --- | --- |
| A source tar | `9aada62a00651047f4be4336fa1c5332f9bd580e11b0d9aeaddc1a963b6d658f` |
| A `package-lock.json` | `69240865cb2087dddac9544ea1d3f1cdf6bf2b9ab0f15f492140015e435a7610` |
| Ordinary 40-pair policy | `5d6da867b730acdf53900f56ed9ae47c1bb35d37c8761e0913b16cf7db106003` |

## Run and compare

Set `PI_HOSTED_NATIVE_TARGET` and `PI_HOSTED_NATIVE_REVISION` together for each
measurement. Keep the short `PI_SERVER_TEST_BASE`, model and engine paths fixed.
The fixture creates fresh state and one fresh CPU inference slot for every
trial. It keeps that slot warm through the ordinary lane's graceful restart.
Use the same runner, fixed CPU allocation, and quiet test window. Run one lane
at a time. Use one unrelated session per ordinary timing trial, and retain
separate reports and call-count regressions for the one-versus-sixteen check.

```sh
PI_HOSTED_NATIVE_TARGET="$DEST" PI_HOSTED_NATIVE_REVISION="$SHA" \
node --import tsx packages/pi-better-server/test/support/measure-hosted-input.mjs \
  "$LLAMA_SERVER" "$STORIES_GGUF" 1 > "$REPORT"
```

Run the [shared black-box contract](../../../packages/pi-better-server/test/support/hosted-contract.md)
on both isolated candidate archives and compare the complete normalized results.
Use the same workload revision and absolute install path in both. Pi includes
absolute SDK documentation paths in the scripted provider context. Keep the two
installed archives separate and move each into the same unused owned replay
directory for its run, then return it to its original location after the test
process exits. Keep `PI_HOSTED_CONTRACT_WORKSPACES` fixed and use a fresh
`PI_HOSTED_CONTRACT_EVIDENCE` output per side. Do not normalize away SDK paths.
This checks fault cases separately from the timing windows. Run the existing
target-only operation-count tests from `hosted-input`, `hosted-input-reconnect`,
`hosted-queue-recovery`, `remote-client-session`, and `background-notification-reads`
on each target. Run the `goal` lane and its two existing controls independently
on each side, retaining the raw reports.
The Goal lane checks the actual prefix per session and real cache use per turn.
Its Background task IDs vary across trials, so the ordinary lane supplies the
byte-comparable request series used by the timing summary.

For the retained `584980c5` calibration, run **ordinary** A and B from the
exact `584980c564078cf83e740c0b43396e86cf5156e2` workload checkout with its
locked dependencies. Its driver SHA-256 is
`5dddf33fa10f0e16e32a2e925e50a8a13071fce39ea68290cd30e0f7c73b3162`.
Use `2186b38e4ef952765a8749255a4475650d17f21a` as the separate workload checkout
for `hosted-goal-prefix/2`. Its driver SHA-256 is
`20d580629d1e843908dc4fb261c96ae9008557335cbff7641dc3459ab54328b4`.
Use it for Goals and controls on both archive targets. With either workload
checkout, set the archive target path and revision independently through `PI_HOSTED_NATIVE_TARGET` and
`PI_HOSTED_NATIVE_REVISION`. Keep the original calibration samples and report
the two workload identities separately.

Preregister the exact revisions and workload, the order `A1 B1 B2 A2 ...`, and
a policy file before collecting the complete A/A run. Use two independent A
installs first. The short local dry run may use two pairs in this order. Before
any B run, use a full A/A trial on the exact native A and runner, and lock the
policy, sample count and acceptable absolute differences. For the hosted source
lane, [the draft policy](native-pair-draft.json) predeclares 40 pairs and concrete
rehearsal limits. Review them with the runner evidence and coordinator before
locking them. They do not replace the installed qualification ceilings. If the
full A/A run does not establish the absolute bounds, investigate instability or
change the calibration protocol with review before observing B.

```sh
# Files are passed in A/B columns even when B ran first in the second pair.
node packages/pi-better-server/test/support/summarize-hosted-pairs.mjs \
  aa "$POLICY" "$REPORTS/a1.json" "$REPORTS/b1.json" "$REPORTS/a2.json" "$REPORTS/b2.json"
# Use ab and the complete matching series after the lock is approved.
```

The summary compares observed public outcomes and provider digests for every
trial. It gives per-phase p50 and p95 with two-sided 95% percentile intervals on
the difference of each quantile, resampling complete pairs with a fixed seed.
Use absolute units throughout (milliseconds, KiB and percentage points), so
small CPU and acknowledgment values do not create a relative denominator.
The existing `ps` samples have coarse CPU resolution and measure end-of-window
RSS, not peak or process-tree memory. Keep Engine and Daemon separate. Each raw
sample must satisfy the predeclared hard ceiling. A/A calibration requires
each interval inside the two-sided tolerance. For A/B the upper bound must be
within the tolerance in the regression direction. A bound crossing the limit,
an incomplete series, or a missing measurement does not establish parity.
The summary exits 2 for an incomplete or inconclusive series and 1 for
regression, a broken invariant, or a hard ceiling violation. Budget changes
require review and fresh data before any candidate comparison.

## Linux source rehearsal for PR #1467

A push that synchronizes PR #1467 against `main` triggers the rehearsal when
the PR diff includes its workflow or script. The job checks out the exact
same-repository PR head on one Ubuntu 24.04 x64 runner. It uses Node 24.14.1,
the pinned Linux b7550 engine, the checked-in `scripts/performance/installed-kv-v1.gguf`,
and the original A workload with a Linux instrumentation adapter and the frozen
policy. The Harness version changes from
0.87.2 in A's lockfile to 0.87.3 in B's. Each lock has its own fixed digest.
B must match the previous PR's package tree outside the exact allowances. The
Harness manifest may change only its version, the four Windows detached-cleanup
fixtures must match `5e215c6a`, and the Managed pressure test fixture must match
`5ae66850`. Both fixture allowances compare Git blobs and modes. The runner
checks both CLI files against their
A source blobs before clearing the executable bits added by npm in the
workload checkout.

The separate `hosted-input/linux-native-kv-v1` protocol records its identity
in `linux-fixture.json` and each trial. It pins the original driver, transformed
driver, adapter, b7550 executable, and installed fixture by hash. The checked-in
model uses one full causal attention layer and the same 512-token vocabulary as
`stories260K.gguf`. The adapter uses 32,768 context, Flash Attention disabled,
batch 2,048 and microbatch 512, with one CPU slot in both arms. It forwards the
ordered tools and uses `tool_choice: none` with a one-character ASCII grammar
for the real single-token reply. The separate shared black-box contract covers
tool effects.

The adapter uses 416 repetitions of the original fixture text in both arms and
checks all three turns against the 19,000-22,000 input window. Request-level
`cache_prompt` controls reuse. The adapter exposes the engine's actual final
`timings.cache_n` to the SDK as `usage.prompt_tokens_details.cached_tokens` and
rejects missing or inconsistent counters. The test requires a fresh cold slot,
stable warm prefixes and more than 95% warm reuse before and after daemon restart.

The earlier Linux `stories260K.gguf` run timed out in its first A/A prefill at
6,144 of 20,620 tokens against the 15-second owner deadline. The Linux fixture
uses the same deadlines, frozen budgets, and 40-pair campaigns. Retain the failed
run and the original macOS workload results independently of this protocol.

The full Linux A/A at `6bc24ab3` failed three reply ceilings. A diagnostic pair
on the runner temp disk captured two ledger sync calls totaling 181.211 ms in
a 202.248 ms restarted reply. The trace established where that reply stalled.
Whether outstanding writes contributed remains unknown. The diagnostic counts
as zero qualification pairs. A later preflight found that `/mnt` and
`RUNNER_TEMP` shared ext4 mount ID 28 on `/dev/nvme0n1p1` and stopped before
inference. Retain both attempts independently.

The first single-disk attempt also stopped before inference because its
preflight required a directly attached block device. It retained no topology.
The rehearsal uses private state on the runner temp volume. It verifies ext4
or XFS, resolves partitions and device-mapper or RAID members to their backing
disks, and rejects RAM-backed or unverified devices. `storage-topology.json`
records the mount and the ancestry discovered before success or failure. The
pinned driver creates fresh state at the same
pathname each trial so the prompt's workspace path stays stable. The shell
issues one unprivileged GNU `sync --file-system` on the private state base
immediately before launching the driver. This flushes the mount containing
that directory, so the script requires the dedicated single-use
GitHub-hosted `native-linux` job for PR #1467. The writeback has a fixed
10-second deadline with a 2-second kill grace. Each `*.writeback.log`
retains its duration and exit status outside the measured trial. A failed
barrier stops the campaign. All successful barriers proceed regardless of
duration. The driver and SQLite retain their original durability settings.

All 40 fresh A/A pairs must calibrate before B is installed or measured. A
startup failure, missing sample, crossing interval, or exceeded ceiling leaves
the proof incomplete or failed. Linux procps `time=` reports whole seconds.
The adapter keeps the original RSS sample and records the `ps` CPU value for
diagnosis. For the frozen CPU intervals it uses user and system counters from
`/proc/<pid>/stat` at the same boundaries for both arms. It requires 100 ticks
per second, the same PID and start tick, and monotonic counters. The unchanged
summarizer takes their difference in milliseconds under the frozen limits.
`cpu-clock.txt` records the runner's procps version and clock rate. The rehearsal
is separate from required checks and installed qualification.

Retain the artifact for the exact head, including any failed or partial run.
Its `source.bundle` carries the measured head and A in its ancestry. Before
squashing the PR, retain the verified bundle and its checksum in the evidence
store beyond the Actions artifact's 30-day expiry. The bundle needs the
recorded main ancestor `6ef0782ebb755135b0955956c2cfdcb2ea842c73` and can be
restored in a repository that still has that ancestor.

```sh
# From the artifact directory, after downloading it intact.
sha256sum -c source.bundle.sha256
# In a repository containing the main ancestor, with BUNDLE set to the absolute path.
git bundle verify "$BUNDLE"
git fetch "$BUNDLE" HEAD:refs/heads/local-native-proof-1467
git rev-parse local-native-proof-1467
git rev-parse 584980c564078cf83e740c0b43396e86cf5156e2^{tree}
```

Compare those identities with `inputs.json` before using the recovered source.
The frozen summarizer can replay the retained trials locally with the policy
and report paths shown above. Reproducing the measurements requires the
single-use hosted job at the exact revision. A local invocation of the rehearsal
fails preflight before issuing a filesystem flush. The PR trigger is temporary.
Remove its workflow after retaining the proof and before squashing the PR.
