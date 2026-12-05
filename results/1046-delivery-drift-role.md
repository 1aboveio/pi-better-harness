# #1046 Supervisor model verification

The result supervisor invokes the configured `role.supervisor` through Pi's model runtime only after the review journal creates a new entry for qualifying evidence. It sends the exact candidate, current Outcome criterion, and reported attempts to the model without tools. The model chooses a comparison and job references. The daemon checks those choices against the captured attempts before rendering the draft. When checked advice is unavailable, the journal shows a deterministic fallback. The review stays pending until an operator decides it.

## Checks

- The final serial run passed all 37 tests. It covered authenticated `watch_delivery` terminal intake through the real SDK transport and a local provider fixture, the configured role instructions and branch-local model override, no additional request on replay after supervision restart or on an equivalent admission, and the fallback for invalid citations and a missing model. It also covered draft revision fencing, preservation after opening, the FMM #3074 replay, existing Supervisor scenarios, CI recovery, and confirmed delivery. Log `/tmp/pbh-1046-role-final-combined.log`.
- The model request count was zero before the second distinct failure, one after that failure, one after a terminal replay and an equivalent admission, and two after materially changed evidence. The watch publishes its terminal result without waiting for the model. Replay does not read the catalog or start a model runtime, and unrelated sessions add no model work.
- Coordinator typecheck passed. Server typecheck passed with `--erasableSyntaxOnly false`. The default Server typecheck still reports `TS1294: This syntax is not allowed when 'erasableSyntaxOnly' is enabled` for the existing parameter property at `packages/pi-better-background-tasks/src/shared-sandbox-diagnostics.ts:334`. Logs `/tmp/pbh-1046-role-store-types.log`, `/tmp/pbh-1046-role-final-relaxed-types.log`, and `/tmp/pbh-1046-role-final-typecheck.log`.

## Earlier failures

- The first combined run inherited the parent activation intent. Daemon startup returned `Startup admission: startup intent has no activation journal`. Subsequent runs unset `PI_SERVER_ACTIVATION_ID`, `PI_SERVER_GUARDED_CHILD`, `PI_SERVER_GUARDIAN_REBIND`, and `PI_SERVER_RUNTIME_MANIFEST`. Original log `/tmp/pbh-1046-role-tests.log`.
- The first role assertion found that valid model output left the fallback in place. The daemon was still using a generated journal without `finalizeUnopenedDraft` and reported `TypeError: this.reviews.finalizeUnopenedDraft is not a function`. Regenerating the runtime domain corrected it. Diagnostic log `/tmp/pbh-1046-role-intake-debug.log`.
- Two earlier combined runs cancelled the RPC recipient test with `test timed out after 10000ms`. The RPC test passed alone, the standalone delivery suite passed all 10 tests, and the final combined run passed. Logs `/tmp/pbh-1046-role-final-tests.log`, `/tmp/pbh-1046-role-serial-tests.log`, `/tmp/pbh-1046-role-isolated-rpc.log`, and `/tmp/pbh-1046-role-isolated-delivery.log`. No cleanup errors were observed in these runs.

## Integration

When combining with review-progress and review-policy, retain their intake validation, pass the enrichment callback after their existing time/context arguments, and keep the `created` check after the journal insert. The callback should still compare against the latest settled evidence before finalizing. Regenerate the daemon coordinator mirror after combining review-fence and this journal change. Production still depends on the installed watcher supplying the documented attestation. The local provider fixture exercised the normal SDK call without live provider credentials.
