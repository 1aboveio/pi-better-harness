# Agent Supervisor shadow replay for #889

Base `78945d0e`, macOS, Node.js `24.21.0`. The replay used temporary agent and Server directories, deterministic provider responses and a fixture for `gh` run status.

| Original scenario | Observed in replay |
| --- | --- |
| #890 CI observation recovery | After the watcher exited, the original owner read the latest stage on run 123, attempt 1. The fixture recorded one dispatch and one watcher. Consultation converged with proactive recovery. A lost receipt replay reused the receipt ID, and acknowledgment stopped delivery. A timed-out diagnosis stayed terminal across host replacement. |
| #891 Stalled Outcome | Changing read results and four identical healthy CI status results over 30 seconds produced zero model requests and zero steering. Three identical repository reads across the 10-second test threshold produced one review and one message. Additional reads and a replayed session-start event produced no duplicate. |
| #892 Outcome scope | An off/on toggle during review and a change of active Outcome each suppressed the pending reply, leaving zero receipts and zero steering messages. Fresh Outcome evidence produced one receipt and one steering message in each case. The native client and isolated daemon also rejected the old lease after a real settings toggle and admitted a fresh lease. |
| #893 Shared daemon fault | Three owners with the same degraded generation received the same diagnosis in the Server fixture. Harness suppressed duplicate delivery and recorded verification only after a successful retry of the original observation. |
| #894 Shared authorization | The isolated daemon grouped two owners on the same proposal and rejected reuse for a different host. Existing cases covered reopening a settled decision, denial by the owner UI, and attaching a covered owner's own verification. |
| #895 Recovery commitment | A failed `supervisor_followup` tool result submitted as attempt evidence left the commitment accepted and started zero new reviews. An ordinary attempt and a different successful tool result advanced it to verified. Status inquiries and rechecks with unchanged evidence sent no duplicate steering. |

The stale settings reply failed before the fix with `stale advice must not enter the review history` (one receipt, expected zero). Harness now compares the settings revision in its existing freshness checks. Those checks reuse the inode-stamped settings cache and add no new branch scan or daemon request. The existing failed-commitment replay still recorded one timer callback, one admission, one model request, one steering message and zero unrelated branch reads with either 1 or 16 unrelated sessions.

## Reproduce

From the repo root after `npm ci`, run the following in a subshell. The startup variables can be inherited when testing from a managed Pi session.

```sh
(
  set -e
  unset PI_SERVER_ACTIVATION_ID PI_SERVER_ROLLBACK_OPERATION_ID PI_SERVER_ROLLBACK_PERMIT
  unset PI_SERVER_RUNTIME_MANIFEST PI_SERVER_GUARDED_CHILD PI_SERVER_GUARDIAN_REBIND
  unset PI_SERVER_DIR PI_SERVER_AGENT
  node --import tsx --import ./scripts/isolate-registry.mjs --test \
    packages/pi-better-harness/test/supervisor.test.mjs \
    packages/pi-better-harness/test/supervisor-settings.test.ts \
    packages/pi-better-server/test/supervisor-runtime.test.ts \
    packages/pi-better-server/test/supervisor-admission.test.ts \
    packages/pi-better-server/test/supervisor-decisions.test.ts \
    packages/pi-better-server/test/ci-recovery.test.ts
  npm test -w pi-better-background-tasks -- src/ci-observation.test.ts
) &&
npm run typecheck -w pi-better-harness -w pi-better-server
```

Results were 20/20 under Node's test runner, 3/3 under Vitest, and passing Harness and Server typechecks. The first combined run tried to run the Background test under `node:test` (`Vitest failed to access its internal state`). In the same run the daemon failed during startup (`Startup admission: startup intent has no activation journal`) because it inherited `PI_SERVER_ACTIVATION_ID`. The commands above address both setup failures. There were no cleanup failures.

## Supervisor admission load after #1050

Run `node --import tsx scripts/performance/supervisor-admission.mjs` after `npm ci`. The script starts an isolated daemon, alternates Off and On order across eight matched pairs, and measures 60 warm snapshot calls and six scope-review admission attempts per sample. Each On sample admitted and completed all six reviews. Each Off sample declined all six.

| Setting | Median snapshot p95 across samples | Median daemon CPU per sample |
| --- | ---: | ---: |
| Off | 0.230 ms | 16.52 ms |
| On | 0.249 ms | 29.36 ms |

The snapshot timer excludes the admission calls. Daemon CPU includes the calls and their completion when admitted. These measurements cover a local runtime fixture with no external models or operator actions. An earlier counterbalanced run used all six scenarios selected and yielded 0.451 ms Off and 0.389 ms On for snapshot p95, with 22.94 ms and 33.97 ms daemon CPU, respectively. The direction of the snapshot difference varied across runs.

## Open acceptance

This replay did not combine a real three-owner read-worker fault with per-owner recovery, or have an owner partially accept a scope revision while an independent worker and remote build were running. The settings UI replay exercised preserving a concurrent edit and the daemon used clients sharing one agent directory. Settings isolation across two agent directories and persistence across a process restart were outside these checks. Operator pilot counts for verified recoveries, false interruptions, duplicate reminders and repeated user follow-ups remain open. The isolated performance runs cover snapshot traffic and scope-review admission. They do not measure external diagnosis or CI watch costs.
