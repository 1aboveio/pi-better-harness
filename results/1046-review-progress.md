# #1046 verified progress and dequeue replay

Implemented against `392080e6`. The owning Pi operator can use `/supervisor-verify-delivery` to attest an independently checked verification permalink after confirming the exact PR head and acceptance criterion. The command requires a trusted native session, a qualified observation of that head, the captured branch anchor, and the active Outcome entry and criterion. It rechecks the binding after the confirmation prompt. The operator supplies the verification judgment. The command does not query the permalink or infer progress from tool output. The private record uses the existing local agent-directory trust boundary.

Intake uses verified progress before classification. Confirmation rechecks the same evidence after reading current provider and owner data, and a subsequent advance makes the review stale. Watch launch holds the previously recorded review while the result is unresolved. A structured replay preserves it. A matching legacy terminal requires a provider sample taken after the runner finished with the original admission and exact tested batch head. Neither replay creates a new review or updates the event timestamp.

## Verification

- 25 tests passed under Node 24.21.0 with `PI_SERVER_ACTIVATION_ID`, `PI_SERVER_ROLLBACK_OPERATION_ID`, and `PI_SERVER_ROLLBACK_PERMIT` unset. Command after clearing those variables: `node --import tsx --import ./scripts/isolate-registry.mjs --test packages/pi-better-server/test/{delivery-drift-intake,delivery-drift,supervisor-review-control,supervisor-runtime,ci-recovery}.test.ts packages/pi-better-harness/test/{supervisor-settings.test.ts,supervisor.test.mjs}`. Output: `/tmp/pbh-1046-progress-clean-tests.log`.
- The intake regression runs the native watch admission, supervised terminal publication, real review store, registered operator command, persisted native owner resolution, and Console confirmation. Local fixtures replace the external watcher and provider queries. It covers exact and legacy replay after the second dequeue, ignored stdout progress, wrong session/branch/Outcome/criterion/head, an advance between dequeues, and stale confirmation with no dispatch.
- Harness typecheck passed. Server typecheck passed with `--erasableSyntaxOnly false`. `git diff --check` passed.

## Check failures

- The first Server typecheck during the edit failed with `TS1294` on the existing constructor parameter property in `packages/pi-better-background-tasks/src/shared-sandbox-diagnostics.ts:334`, `TS2305` on the test's old direct helper import, and `TS7006` on an untyped test callback. The updated test imports the production command and types the review store. The final unmodified Server typecheck still reports the pre-existing `TS1294` at the same file and line, confirmed in base `392080e6`. Output: `/tmp/pbh-1046-progress-types-server.log`.
- The first expanded suite run passed 24 tests. `supervisor-runtime.test.ts` failed during daemon startup with `Startup admission: startup intent has no activation journal`, inherited from this worker environment. Output: `/tmp/pbh-1046-progress-final-tests.log`. Clearing the three startup variables passed all 25 tests. No cleanup error followed.

## Integration

- The assigned slice is ready for the coordinator to combine. The policy worker changes capture authority in `delivery-drift-intake.ts`. The role worker changes the terminal call signature and the review-writing block. Preserve the new `now` argument to classification and the replay/current transitions when combining those edits. The progress integration test exercises the current verifier through its normal owner and provider inputs.
- The runtime reads one bounded private progress file for a qualified changed terminal or a confirmation/handoff recheck. The command resolves one exact scope before and after its prompt. Unrelated sessions trigger no progress reads, subprocesses or extra polling. A legacy replay reuses the existing confirmation check.
- Queue state, remote branches, and release artifacts were outside the local assignment.
