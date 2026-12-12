# operation-coordinator

Durable operation, dependency, resume-claim and outbox records for observed
waits (ADR [0020](../../docs/adr/0020-observed-waits-retain-an-owner.md), design
[observed-waits-design.md](../../docs/plans/observed-waits-design.md), glossary
[GLOSSARY.md](../../GLOSSARY.md)).

This package is a small shared library, not an extension. It records what a
harness is waiting for and who owns the result. It performs no process launch, no
tool execution, no model call, no provider transport and no permission decision.

## Requirements and configuration

Storage schema 4 gains nullable operation-to-attempt bindings in an additive
upgrade. Older clients can still read and write the database; their new operations
are unbound. `registerAssignment` captures immutable worker/recipient and
attempt bindings before dispatch. `recordAssignmentOutcome` atomically commits
the terminal decision, typed parent event, dispatch disarming and evidence-pin
transfer. Published writer claims require independent exit proof; neither delivery
nor outcome consumption releases them. `receiptAssignmentOutcome`,
`inspectAssignmentOutcome` and `consumeAssignmentOutcome` record separate facts.
Dependency-ready and assignment-outcome outbox claims must be routed separately.

- Node 24 or newer: the store uses the built-in `node:sqlite`. On a runtime
  without it, `openStore` refuses with `sqlite-unavailable`; there is no in-memory
  fallback, because these records exist to survive a restart.
- The database path is explicit, so tests use a temporary file and production
  passes a path under the Pi agent directory:

```ts
import { openStore } from "operation-coordinator";

const store = openStore({
    path: join(agentDir, "operation-coordinator.sqlite"),
    // busyTimeoutMs: 5_000 (default), now: () => Date.now() (test seam)
});
```

One `Store` per process path. Reopen after a restart to read the same records.
Calls are synchronous and transactional; each refusal throws `StoreError` with a
typed `code` and leaves no partial record.

### Runtime generation compatibility (#1117)

Storage schema, operation record version, coordination protocol, and runtime
build ID are independent. The daemon socket protocol and the Wave 0 observation
file have their own contracts. The observation file grants read-only access.

- Schema 4 remains the normal shared store. On first open, the coordinator adds
  operation revision tracking and state guards under the existing SQLite write
  lock. Existing schema-4 clients at the merged base can open and write known
  records. SQLite increments an operation's revision in the same transaction
  as the write, even through an older connection that was already open. The
  revision of an untouched historical operation is `0`. This revision is
  separate from its terminal revision. An already-open current handle checks
  compatibility inside its write transaction before acquiring or changing
  ownership. SQLite guards authority records for older connections. Schema-4
  expansion provisions the production launch journal and its guards only when
  the registered daemon owner is absent or the current daemon holds that owner
  claim. A foreground coordinator can still open while Managed admission is
  deferred. If a daemon claims the transport during installation, its epoch
  transaction observes the installed guard. An empty journal leaves daemon
  recovery idle.
- A daemon restart with managed attempts or outstanding Subagent resume claims
  requires a manager that verifies recovery ownership. The older daemon can
  still reconcile receipts with zero attempts. The SQLite epoch guard preserves
  the previous owner and all task records when an older daemon cannot establish
  authority. The current daemon checks the launch records, prior epoch, frozen
  identity and existing run ownership before advancing the epoch. Unsupported or
  foreign-owned records require a compatible runtime or verified ownership
  evidence before retrying managed execution. Foreground Pi and the existing
  Direct startup policy remain independent of this refusal.
  While a prior daemon may still own historical recovery, the new candidate
  defers Managed admission and leaves the existing launch journal and task
  files untouched. The legacy daemon can still read and modify historical
  records under its existing authority, including attempts it has yet to read.
- `openStore({ path, coordination: { requires } })` admits protocols 1 and 2,
  operation record version 1, and the `operation-revisions-v1` capability.
  `store.coordinationStatus()` reports the selected protocol and on-disk versions.
  `store.getOperationRevision(id)` returns the operation and its revision from
  one SQLite snapshot. Adjacent and successive builds can coexist while they
  share this range. Build IDs do not determine compatibility. Additional states
  cannot be published to the current operation, wait, claim, or delivery records.
- Contraction on an existing schema-4 root reports `migration-deferred`. A
  legacy Direct foreground can hold an open connection without reporting its
  presence. Neither a missing daemon lock nor a stopped daemon proves that
  every legacy owner and worker has exited. Existing roots retain the compatible
  layout.
- `coordination.enrolled: { role, buildId }` explicitly opts a fresh, private
  POSIX database into schema 5. This mode never promotes a schema-4 database.
  Schema 5 is published in the creation transaction and older Direct, Daemon,
  and worker coordinator binaries refuse it before they can obtain a store.
  Each owner and worker opens its own enrolled handle before consuming shared
  records and keeps it open for the lifetime of that access. Managed Subagent
  launch remains available on schema 4. An enrolled store reserves the legacy
  launch journal names as empty, read-only views from creation. This prevents
  a raw bootstrap from claiming launch authority even if it bypasses
  `openStore`. Contraction defers if the store lacks that original proof.
- `store.contractCoordination()` explicitly migrates schema 5 to 6. It
  serializes the consumer check, revision table rename and protocol floor
  update in one write transaction. Open protocol-2 handles remain usable.
  A protocol-1 enrollment blocks contraction until its handle closes or the OS
  confirms its PID is absent. An uninspectable or reused live PID blocks the
  change. Each attempt inspects at most 256 registrations. It removes only
  verified abandoned registrations and saves its position when there are more
  rows to inspect. Retry to advance the scan. Schema and task records stay
  intact until no incompatible registration remains. Foreground and daemon
  defaults still use schema 4.

When a requirement or stored format is unknown, preserve the original state and
start a compatible build. When an enrolled migration names a live or unverified
PID, close the incompatible owner and its workers, then retry explicitly.
Contraction does not replay work or move running tasks. The shared service can
report refusal while a Pi foreground session continues accepting commands.

Installing the compatible layout touches no historical operation. The outer
write transaction checks compatibility once, and each guarded record mutation
checks a fixed set of indexed metadata keys. Each operation insert or update
adds one primary-key revision upsert. Normal reads and renders do not inspect
owner processes. Explicit contraction probes at most one time per PID in a
batch. Workspace CI runs `tests/coordination-compatibility.test.ts` against the
checked-in candidate and production source archived from pinned commit
`675852f9`. A shallow local checkout needs that commit available to Git. The
server suite's `runtime-coordination-compatibility.test.ts` covers Pi foreground
use alongside refusal of shared coordination.

`tests/managed-restart-compatibility.test.ts` starts the daemon from the same
archived commit under its original Pi 0.82.1 lock, then exercises the candidate
restart and both shared Subagent startup orders. After the root `npm ci`, prime
the historical npm cache from the repository root before the first run:

```sh
node --import tsx packages/operation-coordinator/tests/fixtures/pinned-managed-runtime.ts --prime-cache
node --import tsx --test packages/operation-coordinator/tests/managed-restart-compatibility.test.ts
```

Workspace CI primes the same cache. The test builds its own temporary
historical install using `npm ci --offline --ignore-scripts` and checks loaded
packages against their respective locks. Repeat runs use the populated cache.

## Records

| Table | Holds | Invariant |
| --- | --- | --- |
| operation | execution id, task id, launch token, owner identity, observer, supervision, phase, one terminal revision, evidence references | launch identity and owner are immutable; one operation per task id |
| wait | wait id + generation, owner identity (session, workspace, branch, goal), phase, cancellation epoch, continuation note, park intent | at most one pending generation per owner identity |
| wait dependency | operation id, link kind, settled revision and outcome | all-settled; a settled revision is never un-settled |
| resume claim | claim token, lease identity, reserved checkpoint, attempt id, launch token | one active claim per generation; attempt ids are unique |
| evidence read | who read which terminal revision | one read per revision per owner |
| evidence pin | retained reference, bounded summary, `detailLost`, release reason | released on consumption or dismissal, never overwritten |
| outbox event | terminal revision + wait generation + recipient + evidence | one event per revision per generation |
| discovery claim | one host id and fencing token per store/supervisor scope | compare-and-swap acquisition; an exact-token release cannot erase a successor |

Schema version 1 is extended additively. Older readers ignore the discovery
tables and the indexed supervision-host column, so a live session on the
previous build keeps its records during a rolling upgrade.

Wait phases: `registering → parking → waiting → ready → resuming → consumed`,
plus `held` and `cancelled`. The store refuses any other transition, refuses a
`from` phase that is not current (`stale-phase`), and refuses a superseded
generation (`stale-generation`).

## Lifecycle contract

### Supervisor reviews (#1046)

`store.supervisorReviews()` opens a journal on the existing coordinator handle.
The trusted producer calls `recordReview` with an exact owner binding, scenario,
tracked subject, Outcome revision and bounded evidence snapshot. A replay of the
same binding and evidence revision returns the first review, including after
resolution. `recordMissedTrigger` adds a history entry using an event revision
and timestamp. The producer identifies material changes and can use `invalidate`
to apply a trusted observation of superseding evidence or Outcome.

`get`, `list` and `countPending` read the journal. Use `list({ owner,
pendingOnly: true })` for an owner's pending page. History pages are newest first
and take the last row's `sequence` as `before`. `open` records the first read.
`rate` updates timing and advice independently, and `null` clears a rating.
Neither call changes the review revision or creates a dispatch.

`decide(ref, action)` compares `expectedReviewRevision` and
`expectedEvidenceRevision`. Confirmation also requires the daemon's current
Outcome and evidence revisions. A valid confirmation stores the approved text
and one pending dispatch in the same transaction as the decision. Omit
`approvedText` to approve the original. An identical retry returns the existing
decision and dispatch. When trusted revisions have superseded the proposal,
confirmation records a stale review. Dismissal resolves the review without a
dispatch. Reference owners come from trusted daemon context, and no review
transition can change a stored owner.

The delivery adapter pages through `listPendingDeliveries` using `sequence` as
the exclusive `after` cursor. It reconciles against the recipient's durable
record using the stable `deliveryId`, and calls `startDeliveryAttempt` before
handoff with a fresh scope check and a per-attempt ID. An attempt journals the
handoff and leaves the dispatch pending. Supersession stops future attempts and
preserves the confirmed decision. The adapter uses the same delivery ID for
recipient deduplication across retries. Once it verifies the actual message in
the intended session, `recordDeliveryReceipt` checks the exact owner, delivery
ID and approved text and stores the entry ID and delivery timestamp. Replaying
the same receipt is safe, including after a restart. A verified earlier handoff
can still be recorded after the dispatch becomes stale.

### Server Cancellation (#759)

`acceptTaskCancellation` stores the fixed `cancel_task` request in the existing
coordinator database. An immediate transaction checks the operation's full owner,
launch token, terminal revision and supervision host before accepting the intent.
The owner and idempotency key identify the receipt. Identical retries return that
receipt before checking current operation state; changed content raises
`request-conflict`. `getTaskCancellation` reads the same receipt after reconnect.

The additive `task_cancellation_requests` table implements the persisted-intent
requirement from ADR 0023 without creating another operation or terminal authority.
`recordTaskStopRequested` records the host's durable stop-file publication after
acceptance. Neither state proves process exit, publishes a terminal outcome,
changes waits or releases evidence and writer fences.

The registered Background stop tool obtains authority from `ObservedWaitHost`'s
actual tool context. The host refuses foreign ownership and a live legacy or
unknown supervisor, drains local cancellation admission, and records a hashed,
exact-request credential before handing cancellation to the server. Subsequent
local stop calls refuse that managed task. Launch and wait supervision stay with
their existing hosts. An owner string or socket access grants no authority.

`acceptAuthorizedTaskCancellation` verifies the current management epoch, the
task cancellation epoch and an opaque semantic revision in the same transaction
as journal acceptance. Health timestamps do not change that revision. Accepted
requests are looked up before epoch checks, so reconnecting clients recover the
original receipt rather than submitting an old envelope in a new epoch.

The fixed server adapter calls the canonical supervisor's stop implementation.
Before a file or process action, the journal is durable. Recovery verifies the
original launch token. An existing durable stop file is observed rather than
replayed, because its process action may already have happened. Unverifiable
identity records `outcome_unknown`, retaining existing fences. Terminal evidence
uses the host's shared publication contract and commits with the request receipt
through the existing coordinator terminal transaction. No callback receipt or
wait interpretation is manufactured.

The wire commands are `runtime_cancellation_status`, `runtime_cancel_task` and
`runtime_query_cancellation`; they require hello and accept only the fixed
credential-bearing schema. The tool displays its request identity and accepts
`request_id` for reconnect retries. A timeout before submission is `not_accepted`;
a lost response after submission is `outcome_unknown`. A durable accepted request
without a result remains `accepted`, and must be queried with the same key.

**Launch.** `registerOperation` records the launch intent and unique execution
token before a runner starts. Re-registering the same launch is idempotent; a
changed task id, launch token, owner, observer or assignment attempt is refused, so a store cannot be
used to prove ownership of a launch that was swapped underneath it.
`recordSupervision` replaces the supervising host and reports observer health
(`active`, `unmonitored`, `lost`) separately from the wait phase.
A host that closes calls `releaseSupervision` with its exact host id; a newer
takeover is left untouched, and running work becomes explicitly unmonitored for
the next host.

**Assignment cleanup (ADR [0025](../../docs/adr/0025-assignment-terminal-task-cleanup.md)).**
Pass `assignmentAttemptId` when the launch comes from an exact registered worker
attempt. The store checks the captured owner and refuses new launches after that
assignment has a terminal outcome. An exact replay returns `created: false`;
it does not admit another launch. Operations without the field, including
existing operations at migration, remain unbound.
`listAssignmentCleanupOperations(limit, afterOperationId?)` lists bound operations
without a terminal revision whose assignment has a committed outcome. It returns
at most 256 rows in ascending operation ID order. Use the last returned operation
ID as the exclusive cursor and start each new sweep without a cursor. Parking,
dependency links, and a shared conversation do not create obligations. Only a
recorded operation terminal revision closes an obligation; a stop request or
parent outcome receipt does not. The caller owns supervised stop and verification.

**Registering a wait.** `registerWait` reads each dependency's current terminal
revision *inside* its transaction, so a task that finished before registration is
not missed: the generation starts `ready` with delivery already enqueued. A
second pending generation for the same owner identity is refused with
`pending-wait-generation`; unknown ids are refused with `unknown-operation`; a
dependency owned by someone else is refused unless it is passed as
`{ link: "explicit" }`, which records a reference and grants no authority.

**Parking.** A worker wait carries `park: { attemptId, checkpointId }` and starts
in `registering`. It cannot leave `parking` for `waiting`/`ready` without
`proof: { checkpointRecorded: true, writerLeaseReleased: true, writerPidGone: true }`
(`checkpoint-proof` otherwise). The gate applies only at that parking boundary: a
generation that already left `parking` with proof can later be held and recovered
without re-proving the checkpoint. A dependency that settled during parking
resolves straight to `ready` with reason `settled-while-parking`.

**Terminal outcome.** `recordTerminalOutcome` records exactly one terminal
revision per operation and settles dependent generations in the same transaction,
before any delivery can be dispatched. A replay with the same `eventId` is
idempotent (`recorded: false`); a different terminal event is refused
(`terminal-conflict`). An outcome with no evidence must record a `reason`, which
is persisted on the operation record and survives reopen, and a
`lost` outcome never invents an exit code: `detailLost` is stored instead.

**Delivery.** Every settled dependency produces one outbox event addressed to the
wait's owner identity (including workspace and branch). `claimOutbox` takes a
dispatch attempt (`attempts` is retained), `markOutboxDelivered` records delivery,
`releaseOutbox` returns it to the queue with a recovery reason. Delivery is
at-least-once: the event is unique, but a crash between emission and
`markOutboxDelivered` can emit it again, so recipients de-duplicate on the event
id. None of these calls consume the result.

**Continuation.** `claimResume` requires a `ready` generation and the observed
cancellation epoch; it returns a claim token and moves the generation to
`resuming`. `publishResumeAttempt` persists the chosen attempt id and launch token
*before* spawn; an identical replay is idempotent, a different attempt is refused
(`claim-state`), a reused attempt id is refused (`attempt-conflict`), and a
cancellation after the claim invalidates it (`stale-cancel-epoch`).
`releaseResumeClaim` returns a pre-spawn admission failure to `ready` or holds an
uncertain one in `held`; a published claim can never be released.

**Interpretation.** `recordEvidenceRead` records that the owner read one exact
terminal revision (idempotent per revision, foreign owners refused).
`acknowledgeResult` requires all of that: the exact revision set, a recorded read
by the same owner, a non-empty note and a disposition (`continue`, `blocked`,
`assignment-complete`). It then marks the generation `consumed`, acknowledges the
outbox events and releases the evidence pins. A second acknowledgement is refused,
and the acknowledgement does not complete a goal or assignment by itself.

**Cancellation.** `cancelWait` increments the cancellation epoch, invalidates the
active claim, voids unconsumed deliveries and releases pins. Stopping an
operation is separate: record its terminal outcome as `cancelled` so the
dependency still resolves for interpretation.

## API surface

```ts
registerOperation / recordSupervision / releaseSupervision / recordTerminalOutcome
getOperation / listOperations / listOperationEvidence
listAssignmentCleanupOperations
listRunningSupervisedBy / readDiscoveryClaim / tryClaimDiscovery / releaseDiscoveryClaim
getChangeRevision

registerWait / transitionWaitPhase / cancelWait
getWait / listWaits / listDependencies / findPendingWait

claimResume / publishResumeAttempt / releaseResumeClaim
listResumeClaims / listUnreconciledClaims

recordEvidenceRead / listEvidenceReads
recordEvidencePin / listEvidencePins / releaseEvidencePins

acknowledgeResult

listOutbox / claimOutbox / markOutboxDelivered / releaseOutbox
```

All record and call shapes are exported from `index.ts` with per-field
documentation; see `src/types.ts` for the full contract and `src/store.ts` for the
`Store` interface. `SCHEMA_VERSION` and `StoreError` / `isStoreError` are exported
too.

## Refusal codes

`schema-version`, `sqlite-unavailable`, `store-busy`, `store-corruption`,
`validation`, `unknown-operation`, `operation-conflict`, `task-ownership`,
`foreign-owner`, `supervision-conflict`, `terminal-conflict`, `pending-wait-generation`, `unknown-wait`,
`wait-phase`, `stale-phase`, `stale-generation`, `stale-cancel-epoch`,
`dependencies-unsettled`, `checkpoint-proof`, `concurrent-claim`, `claim-state`,
`attempt-conflict`, `evidence-read-required`, `stale-evidence`, `outbox-state`,
`closed`.

A schema refusal never rewrites or deletes records: a database written by a newer
build is refused with the versions named, and an unversioned database is refused
rather than reused.

## Secrets

The API has no field for a token, key or environment value. Free text (`note`,
`reason`, `summary`, `continuationNote`) and references (`ref`, `authorityRef`)
are bounded, single-line, and refused when they contain obvious credential
material (private-key blocks, bearer tokens, provider key prefixes, AWS key ids,
JWTs, credential-shaped `NAME=value` assignments, credential file paths). Ordinary
status text such as `HTTP_STATUS=500` or `AUTH: rejected by upstream` is accepted.

## Integration notes

- Background Tasks hosts one coordinator instance per Pi process and owns the
  supervisor transport and coordinator lease; Subagents registers a versioned
  continuation-admission capability with that host. Both can load in either
  order. Those capabilities, the child-to-supervisor transport and the tool
  surfaces are **not** part of this package.
- On startup, reconcile: `listUnreconciledClaims()` for claims a previous host may
  have published, `listWaits({ pendingOnly: true })` for outstanding generations,
  and `listOutbox({ state: "pending" })` for undelivered results. Replaying a
  terminal event with its original `eventId` is safe.
- A replacement host calls `recordSupervision` with the same owner identity after
  the previous authority is released or proven dead; a different owner is refused.
- Retail decisions the store deliberately avoids: whether an operation may launch,
  how a continuation is admitted, whether a goal or assignment is complete, and
  what a domain adapter must observe.

## Tests

```sh
npm run typecheck -w packages/operation-coordinator
npm run test -w packages/operation-coordinator
```

The suite runs against real SQLite files and covers store reopen and replay
(including a writer in a separate process), completion before registration,
duplicate claims and cancellation, duplicate acknowledgement, evidence-read
requirements, foreign-ownership refusal, schema and secret refusals, and two
supervisors racing for one resume claim.
