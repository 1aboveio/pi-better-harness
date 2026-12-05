# #1046 Supervisor provider refresh verification

Base commit `392080e6`. The authenticated Background adapter captures the effective watch-launch policy. The shared delivery review verifier intersects that capture with the daemon's current Background profile and the owner's current session-branch profile before running the fixed installed one-shot watcher. It rechecks authority before accepting the result. A capture that predates policy recording cannot authorize a refresh. An explicitly unconfined watch still follows the current profiles.

## Focused checks

- `node --import tsx --import ./scripts/isolate-registry.mjs --test packages/pi-better-server/test/{supervisor-delivery-policy,delivery-drift-intake,delivery-drift,supervisor-review-control,ci-recovery,background-policy}.test.ts` passed 20 tests on macOS with Node 24.21.0. The fixture uses the real Console and recipient handlers and SQLite journal. It proves denial for current and captured Network and Stored credentials restrictions, unavailable authority on a legacy capture, revocation after confirmation and during a refresh, and a successful claim after permissions are restored. The real macOS wrapper permits the fixture's provider response while blocking its attempt to write under the agent directory. Output is in `/tmp/pbh-1046-review-policy-final.log`.
- `node --check ../upstream/skills/cicd-pipeline/mergify/scripts/observe-supervisor-delivery.mjs` and `git diff --check` passed. Provider calls used a local fixture.
- Confirmation and recipient candidate verification each make at most one one-shot provider read per verification. Denied attempts launch zero provider processes. Background polling, Console list, and recipient list do not call the verifier. The verifier reads the policy and owner branch before and after a permitted refresh to catch revocation while the provider request is running.

## Failure evidence

- The first focused run reported `Supervisor cannot verify the current Outcome and candidate` on the two cases that needed the fake provider script to succeed. Its generated JavaScript put a raw newline inside a quoted string. The corrected fixture passes. Original output is in `/tmp/pbh-1046-review-policy-first.log`.
- The first macOS sandbox run hit `EPERM` opening the fixture's call log because the workspace was under the protected agent directory. The fixture now puts the workspace alongside the agent directory. Original output is in `/tmp/pbh-1046-review-policy-sandbox-detail.log`. No cleanup errors were reported.
- `npm run typecheck -w pi-better-server` still reports the same two diagnostics as a clean archive of the base: `TS1294` at `pi-better-background-tasks/src/shared-sandbox-diagnostics.ts:334` for syntax disallowed by `erasableSyntaxOnly` and `TS7006` at `test/delivery-drift-intake.test.ts:232` for an implicit `any` on `row`. Output is in `/tmp/pbh-1046-review-policy-typecheck-final.log` and `/tmp/pbh-1046-review-policy-baseline.log`.
