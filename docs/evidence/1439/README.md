# Hosted input measurement for #1439

Run the fixture from the repository root on macOS or Linux with the locked
dependencies, Node 24, `ps`, and a local CPU build of `llama-server` supporting
Chat Completions streaming usage, `timings_per_token`, and `/slots`. The fixture
requires the `stories260K.gguf` used in the #1443 feasibility measurements
(SHA-256 `270cba1bd5109f42d03350f60406024560464db173c0e387d91f0426d3bd256d`).
Supply both paths and keep reports outside the checkout. No service credentials
are needed.

```sh
npm ci --allow-remote=all --no-audit --no-fund
node --import tsx packages/pi-better-server/test/support/measure-hosted-input.mjs \
  "$LLAMA_SERVER" "$STORIES_GGUF" 1 > "$REPORT_DIR/hosted-1.json"
node --import tsx packages/pi-better-server/test/support/measure-hosted-input.mjs \
  "$LLAMA_SERVER" "$STORIES_GGUF" 16 > "$REPORT_DIR/hosted-16.json"
node --import tsx packages/pi-better-server/test/support/measure-hosted-input.mjs \
  "$LLAMA_SERVER" "$STORIES_GGUF" 1 no-cache > "$REPORT_DIR/hosted-no-cache.json"
```

The last command should exit `1` at the warm reuse assertion. Its report must
show successful turns, an unchanged provider prefix, and zero warm cached tokens.
An engine startup, transport, usage, or cleanup failure does not validate the
control. Each command owns fresh state, uses a single authenticated loopback slot
with four CPU threads, and starts two consecutive source daemons. The effective
context is checked at startup. The metadata override applies only to the verified
fixture model, and the measured prompt must stay within 19K to 22K input tokens
with room for generation. Trials run serially and reserve the same private
temporary path, because Pi includes the working directory in the system prompt.
The fixture removes the directory after the run and refuses to start if it
already exists. `PI_SERVER_TEST_BASE` can point to a different short temporary
base if needed for the Unix socket path limit. Keep that base fixed across
paired runs. Real user state and credentials are excluded.

Each trial uses `DaemonClient` to create a native session and one separate
subscription per peer, sends a long `prompt` and a short idle `steer`, reconnects
to retry the steer by ID, restarts the daemon, reopens, retries again, and sends
another short `prompt`. The same inference slot stays warm through the restart.
The relay records the actual Pi SDK HTTP payload and adds only the engine's
`timings_per_token` flag. The report stores ordered digests of request messages
and tool definitions, a request settings digest, ordered synthetic user input
digests, and hashes tying generated text to public events and hosted history.
It checks each eligible warm request for an unchanged prefix, tools, settings,
and measured cache reuse above 95%. The cache and new token counts come from the
engine's SSE response and are cross-checked against usage persisted by Pi.

`replyMs` measures the RPC acknowledgement, `clientFirstTokenMs` the first
nonempty text delta delivered to the client, `providerFirstTokenMs` the first
nonempty text delta at the relay, and `settledMs` the public turn-settled event.
`prefillMs` comes directly from the engine. Raw before/after `ps` samples record
daemon and engine cumulative CPU time and instantaneous RSS in KiB. They do not
represent peak or process-tree usage. Peer counts cover delivery and history
during the first two turns, excluding setup. For internal call counts, run the
targeted `hosted-input.test.ts` retry regression at both peer counts. It observes
registry lookups and writer checks, and the existing
`background-notification-reads.test.ts` covers reconciliation and fan-out for
Background completions separately.

## Later A/B comparison

Run the same workload revision, locked dependencies for each checkout, pinned
engine build and model, and runner when comparing the native versions. Keep
each raw report and the exact revision, including engine fingerprint and hashes.
Compare receipts, ordered request and history evidence, generated output and
delivery counts separately from timings and cache usage. This source-checkout
workload complements the installed qualification in #1428. For a release-grade
comparison, integrate and verify #1434 through #1438 first, then calibrate
repetitions and freeze tolerances and the reinstallable native A before changing
the executor. Alternate independent A and B runs on the same runner under
[ADR 0042](../../adr/0042-post-merge-runtime-qualification.md). The fixture covers
ordinary turns, reconnect and a graceful restart. The integrated contract cases,
Goal background wake and pause/resume, compaction and extended-context lanes
still require separate evidence under [ADR 0043](../../adr/0043-hosted-session-executors.md).
