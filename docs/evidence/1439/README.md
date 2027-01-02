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

## Hosted Goal and Background workload

With the same locally available engine, model and locked dependencies, run:

```sh
node --import tsx packages/pi-better-server/test/support/measure-hosted-input.mjs \
  "$LLAMA_SERVER" "$STORIES_GGUF" 1 goal > "$REPORT_DIR/goal-prefix.json"
node --import tsx packages/pi-better-server/test/support/measure-hosted-input.mjs \
  "$LLAMA_SERVER" "$STORIES_GGUF" 16 goal > "$REPORT_DIR/goal-prefix-16.json"
node --import tsx packages/pi-better-server/test/support/measure-hosted-input.mjs \
  "$LLAMA_SERVER" "$STORIES_GGUF" 1 goal prefix-drift > "$REPORT_DIR/goal-prefix-drift.json"
node --import tsx packages/pi-better-server/test/support/measure-hosted-input.mjs \
  "$LLAMA_SERVER" "$STORIES_GGUF" 1 goal no-cache > "$REPORT_DIR/goal-no-cache.json"
```

The Goal lane starts cold with a fixed long prompt, then measures ordinary
steering, Goal creation, a managed Background completion wake, a question
while paused, `/goal resume`, and a question after reconnect. It loads the real
Goal and Background extensions. A test command invokes the registered
Background spawn tool to run a bounded local process. The native Background
delivery path appends the completion and triggers its turn with no client
prompt. The fixture turns off Goal automatic continuation to isolate that
Background callback. Goal alone handles its pause and resume commands.

With the `hosted-goal-prefix/1` fixture the engine could count one sampled
token and emit no text. `hosted-goal-prefix/2` applies a llama.cpp `logit_bias`
only on the Goal relay's upstream request. For the pinned 512-token model it
excludes all tokens except a set of visible one-byte ASCII letters and digits.
The engine still scores and chooses a token at temperature zero, with the same
one-token cap, prompt, tools and real usage counters. The report records the
allowed token IDs and bias digest. Every Goal turn requires visible streamed
output, a first-token timing from the engine relay and the RPC client, and
matching output hashes at the relay, client and hosted history. Engine builds
used for this workload must support llama.cpp's boolean token exclusions with
tool definitions present.

The relay captures the actual provider-bound message, tool and settings
digests in order. Only the first request is cold. The model uses a single CPU
slot for the trial. Each warm request must append to the previous prefix and
read more than 95% of its input tokens from cache. The report records per-turn
checks and engine prefill timings and verifies the callback content digest
against the persisted completion. It also checks that the paused prompt
appends paused guidance and the post-resume reconnect appends active guidance.

`prefix-drift` deliberately edits the end of the existing long user message in
the second request at the loopback relay. Its report must show high real reuse
and a failed prefix check on that request. `no-cache` must show zero real reuse
and an unchanged prefix on all warm requests. Both controls must fail their
corresponding assertions after all seven turns emit visible output and persist
their usage. A valid control also shuts down cleanly. The ordinary run forwards
unmodified messages.

Inspect `measurement` separately from `outcome` and `cleanupErrors`. Earlier
native runs passed the request checks and failed daemon shutdown with a stale
extension context in Goal's provider refresh. Hosted disposal now awaits
extension shutdown before invalidating that context. A successful run requires
clean runtime shutdown as well as passing request measurements. The command
reaps its children and removes the private directory on either outcome.

## Later A/B comparison

Use the [native reinstall and paired calibration procedure](native-pairs.md)
to prepare both targets and pin the workload revision for each lane.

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
ordinary turns, reconnect and a graceful restart, and the separate Goal lane
covers a native Background wake and Goal pause/resume. The full installed
matrix, compaction and extended-context lanes still require separate evidence
under [ADR 0043](../../adr/0043-hosted-session-executors.md).
