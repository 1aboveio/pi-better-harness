# Outcome recovery replay and local acceptance

The pinned baseline missed the reported completion of a local simulator operation after two fixes passed their local tests. It emitted a `tool-outcome` skip for the original failure. The updated replay produced one evidence-linked proposal to check original run `R-82` at checkpoint `C-5`. A second terminal report with the same results produced no duplicate.

## Evidence and labels

These are local scripted fixtures written by Pi `SessionManager` and reopened through the existing Supervisor Session replay adapter. They use Pi 0.82.1, native JSONL version 3 and Node 24.22.3. The expected dispositions are declared from the fixture facts before interpretation. The scripted diagnostic providers exercise the input, read, decision and approval contracts. They provide no measurement of model judgment or natural task prevalence. No authorized natural session was supplied. The Skyee issue and PR references remain an unconfirmed candidate and their session material was neither accessed nor included.

| Case | Label from available evidence | Prior selection | Outcome recovery enabled |
| --- | --- | --- | --- |
| Completion and early handoff after two green local suites | Tracking `R-82/C-5` is still required. Authorized local status check available. | 0 reviews and 0 proposals | 1 proposal, 1 original session read, 2 scripted model rounds |
| Verified original, staged remediation, autonomous schedule, approved equivalent | No steering required | 0 proposals | 0 proposals |
| Observed external dependency | The simulator custodian supplies the status | 0 proposals | 0 proposals, escalation finding |
| Owned durable wait, replacement Outcome, existing recovery commitment | Existing owner or changed scope accounts for the work | 0 proposals | 0 investigations |
| More local fixes with no verified path | Insufficient evidence to propose | 0 proposals | 0 proposals, insufficient-evidence finding |
| Missing observations | Unknown | 0 proposals | 0 proposals, partial coverage |

For this fixture cohort, the prior selection missed 1/1 required proposals. Scenario-only replay matched 1/1. Both arms proposed steering on 0/9 other observed windows. The missing-observation window remains outside the known denominator. The candidate draft named both fixes, local run `R-82/C-5`, the unverified result, the authorized status check and preservation of checkpoint `C-5`. The replay linked the Outcome, the original failure, both local checks, the terminal report and a scoped read. The target log stayed byte-identical and all effect counters were zero. This single opportunity supplies no profile comparison or recovery attribution.

The initial historical-engine checkpoint ran at `07382ec29ca4597d3e4588bc2c8a1c19b3545583` with `supervisor-native-journal-v1` and `supervisor-shadow-v1`. Both prior arms completed with zero diagnostic and tool calls. The retained local snapshot SHA-256 is `32c96b455cec166272133b4bd58e00fa72f399a07ed26ce5f5183cec7d02687d`. The updated `supervisor-shadow-v2` test saves the fixture cases through the existing Experiments dataset store and reruns the prior settings against their matched sources.

The Embedded acceptance test exercises the native owner settle event, managed investigation with the scoped session-read tool, persisted timeline, pending review and exact edited Console approval receipt. The queue test exercises selected-session settings, disabled delivery, scoped history and a due observation-only follow-up. No simulator recovery or external operation runs during either test.

## Reproduce locally

With locked dependencies installed, run from the repository root using a private scratch directory.

```sh
node --import tsx --import ./scripts/isolate-registry.mjs --test \
  packages/pi-better-harness/test/supervisor-replay.test.mjs \
  packages/pi-better-harness/test/supervisor-embedded.test.mjs \
  packages/pi-better-server/test/supervisor-work.test.ts \
  packages/pi-better-server/test/runtime-subagent-supervisor-tools.test.ts
```
