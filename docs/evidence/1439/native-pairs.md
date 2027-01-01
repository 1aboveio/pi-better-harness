# Reinstalling and calibrating native hosted A

This is the #1439 source-archive procedure. It retains an independently
reinstallable target and measures the native hosted RPC path on one runner.
#1428 owns packaged release qualification, previous-release comparisons,
process-tree budgets, and the wider host and context matrix.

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
Use a separate pinned workload checkout for `hosted-goal-prefix/2`. Record
that full commit and its driver digest once and use it for Goals and controls
on both archive targets. With either workload checkout, set the archive target
path and revision independently through `PI_HOSTED_NATIVE_TARGET` and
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
