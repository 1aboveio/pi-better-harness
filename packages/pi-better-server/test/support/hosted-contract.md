# Hosted result contract (#1439)

The four existing Server suites register the shared cases with the
`hosted contract` prefix. They run in the ordinary Server and SDK compatibility
partitions. The opt-in recorder keeps the actual scripted provider message
batches, executed gate tool arguments (in execution order), and the public RPC
checkpoints. Checkpoints include input and cancellation receipts, history with
entry links, and selected user-visible outcomes. Every case asserts its
expected result first.

On each candidate, use the same isolated workspace base and a fresh evidence
directory. Run from the checkout root with the lockfile dependencies installed.

```sh
mkdir -p "$WORKSPACE_BASE" "$EVIDENCE_DIR"
PI_HOSTED_CONTRACT_WORKSPACES="$WORKSPACE_BASE" \
PI_HOSTED_CONTRACT_EVIDENCE="$EVIDENCE_DIR" \
node --import tsx --import ./scripts/isolate-registry.mjs --test \
  --test-name-pattern='^hosted contract ' \
  packages/pi-better-server/test/hosted-input.test.ts \
  packages/pi-better-server/test/hosted-queue-recovery.test.ts \
  packages/pi-better-server/test/hosted-input-reconnect.test.ts \
  packages/pi-better-server/test/hosted-cancellation.test.ts
```

Use absolute paths outside the tracked tree. A case reserves its fixed workspace
directory for the lifetime of the test process and refuses an existing path.
Pi includes that path in the provider input. Keep the base identical across
candidate runs so the request can be compared verbatim.

Only compare runs that exit successfully and produce the complete case set.
`raw/` retains the received fields and tool arguments, including evidence up to
a failing assertion. Compare `compare/` with `diff -ru`. The comparison
normalizes only these generated values within each case:

- `timestamp` on provider and history messages and on history entries, and
  `handedToPi.at` on confirmed receipts.
- History entry IDs and `parentId` / receipt `entryId` references, provider
  request IDs in receipts, and tool call IDs and their tool result references.
- Session IDs in cancellation receipts and fenced-session errors, plus target
  run IDs in cancellation receipts. The error normalizes only the prefix with
  the known addressed session ID.

Caller-supplied message IDs and operation IDs, request message indices, content,
attachment bytes, tool arguments, output, errors, and ordering are preserved.
Aliases are assigned in first-observed order within each ID namespace, including
references seen before their definitions.

The default server fixture launches the native daemon. A candidate can supply
`PI_HOSTED_CONTRACT_LAUNCHER` as the absolute path to a test module exporting
`start(options)`, with the `startDaemon` signature. It receives the existing
daemon options and runs in the daemon process for restart cases. Keep the same
scripted provider and fault checkpoints. The cases and their clients are the
same across launch choices. The native SDK method-count probe stays with the
default native fixture. Harness ledger fault hooks are still in the server
fixtures and need to target the corresponding durable boundaries when the
optional executor is available.

The Server suites retain separate native work-count, authorization,
storage-failure and TUI checks. Evidence from this suite covers hosted outcomes.
The prefix measurement, integrated A calibration and installed qualification
have their own runs.

For an explicit Durable comparison, use the same checkout, installed Pi SDK,
optional SDK `NODE_PATH`, and retained workspace base for both lanes. For
the Durable lane export `PI_HOSTED_CONTRACT_LAUNCHER` to the absolute path of
`launch-durable-contract.mjs` in this directory and append
`--import=$PI_HOSTED_CONTRACT_LAUNCHER` to `NODE_OPTIONS`. The import also
selects Durable inside the child-process cases. Leave both launcher settings
out of the native lane. With a long private `PI_SERVER_TEST_BASE`, preload
`private-unix-socket-path.mjs` in both lanes so Unix socket addresses fit.
The preload addresses the same socket within each private test directory.
It is for local test processes with a fixed working directory.

The existing Linux Server `standalone` shard stages the optional SDK 1.12.0
outside the checkout after its regular tests and uses the lockfile's Pi 1.0.0.
Its focused cases cover daemon selection and live results, Embedded refusal,
Direct foreground use, unsupported policy, and the real SDK checkpoint paths.
The test subprocesses run inside a private network namespace with a private
temporary directory. These checks supplement the shared comparison and the
offline KV measurement.

Run `test/durable-hosted.acceptance.ts` explicitly with `node --test` and the
optional SDK on `NODE_PATH`. Its suffix falls outside the ordinary `.test.ts`
selector. Run `test/durable-tool-authority.acceptance.mjs` explicitly with
`node --import tsx --test` and the same SDK to probe abort handling through the
SDK API. It separates a tool's observed return from the terminal abort and
checks the request projection after reopen. For the real offline Durable cache workload, run
`measure-hosted-input.mjs LLAMA_SERVER STORIES260K_GGUF 1 durable` with `tsx`
and the same optional SDK. Set `PI_HOSTED_KV_REQUESTS` to a fresh private file.
When using the Unix socket preload, set `PI_HOSTED_KV_SOCKET_PRELOAD` to its
absolute path so the measurement daemons also receive it. The `no-cache` and
`prefix-drift` modes remain negative controls for the real inference run.
