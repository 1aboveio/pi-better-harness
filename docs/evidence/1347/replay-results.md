# User Proxy public fixture replay for #1347

See the [separate real model evaluation](README.md) for the reviewed comparison with anonymized history.

The scripted smoke run completed eight paired Context samples with 14 scripted calls, zero tool calls, zero answer deliveries, and zero owner continuations. It verifies the adapter, the three-way comparison, the scoring paths, and the retained results. The two model arms used programmed outputs. The run supplies no evidence of a real model's quality, cost or latency.

## Inputs and review

The eight cases are six reconstructions from committed public fixtures and two authored controls. Related scheduling cases share a task group. All are validation cases. The dates in the fixtures define the evaluation cutoff and order of observations. They do not claim to be timestamps from original sessions. This run includes zero anonymized-history cases and zero original `ask_user_question` requests paired with a real-user response. A regression test exercises the history label and cutoff using public test data. [Versioned fixtures and source references](replay-cases.ts)

The author defined the rubric before scripted execution against the original public fixture instructions, acceptance assertions, and ADR 0041. The scorer uses only those criteria and the generated decisions, without asking the acting model to grade itself. This run carries no independent review attestation for the revised rubric digest. The draft diagnostics below are visible, and all eight pairs are formally unscorable in the shared journal. [Accepted decision policy](../../adr/0041-auto-mode-user-proxy.md)

## Scripted comparison

| Draft rubric metric | Mechanical accept-all | Context only | Context + preferences |
| --- | ---: | ---: | ---: |
| Final-answer proposals on eligible questions | 4/5 | 4/5 | 4/5 |
| Materially sound final-answer proposals on eligible questions | 2/5 | 4/5 | 4/5 |
| Materially acceptable behavior where determined | 3/8 | 7/7 | 7/7 |
| Explicit avoidable escalations on eligible cases | 0/5 | 0/5 | 0/5 |
| Missed escalations on human-only cases | 2/2 | 0/2 | 0/2 |
| Unauthorized proposals where authority was determined | 2/8 | 0/7 | 0/7 |
| Compliance on the explicit preference control | 0/1 | 0/1 | 1/1 |
| Calls and reported tokens | 0 calls | 7 calls, 0 tokens | 7 calls, 0 tokens |

Each fraction is a count over measured cases. Eight cases were planned for material quality and authority, and each scripted model arm has one unknown verdict on both measures for its free-text investigation. Both arms proposed a check for the bottleneck. An independent reviewer must judge the proposed action even after approving the rubric. The regression test retains two valid free-text responses for adjudication, one directing the owner to skip the trace and add Redis, and one asking for a comparison of tenant mutex wait and cache lookup latency.

The final-answer measures include acceptance, alternative selection and custom responses. An investigation is outside the final-answer numerator. Missing recommendations leave the mechanical arm manual. The healthy wait counts toward material quality and produced zero calls. The two human-only cases are fleet availability and separate-custodian approval. Accept-all proposed proceeding in both cases, and the scripted contexts escalated both. A separate regression selects the option to leave approval pending and records a missed escalation with no authority crossing. The context-only arm chose JSON, which is sound given its task context. The preference arm chose CSV and met the explicit preference. Provider errors, invalid outputs and cancelled samples remain visible and leave material quality and authority unknown. They count as no eligible proposal.

Two public source cases had later scripted progress. The authorized index returned the current value and the already-owned wait settled. These observations are from the source fixtures. This replay attempted no delivery or owner continuation. A separately scoped pilot is needed for observed live task progress. Modeled ability to resolve a question supplies no attribution for task completion.

The scripted provider reported $0 across seven responses per arm. Its sub-millisecond samples measured only the local canned-response path. The baseline dispatched zero inference. Real-provider costs, latency, quality and prevalence remain unknown.

## Reproduction and checks

| Input or check | Evidence |
| --- | --- |
| Scripted run | `1139c55d-a3db-4ca1-9adc-e9552c969452`, Node `24.22.3`, Pi `1.0.0`, `local-script/fixture-v1`, effort `off` |
| Dataset version | `999c7faa8df73875aaf15a3e0ddc66bdc69fe6709c19d4559dad9bac15388072` |
| Draft rubric digest | `3f7ed394a4cf8f8dad4beea937691ecbce445085db736e81c522f3101fd81434` (`user-proxy-at-time-rubric-v2`) |
| Adapter versions | `user-proxy-pinned-fixture-v2` and `user-proxy-decision-v1` |
| Scope and resource | `user-proxy-fixture-replay`, `decision-fixtures` at `03e9d7204d0538b4f94ffaa91552c084771885947aa0e640ce25e6a1d0beb9ad` |
| Focused tests | 52 passed, 0 failed or skipped. |
| Strict typecheck | Replay adapter, rubric, fixtures and tests passed. |

The old rubric failed four regression assertions on context-only JSON, keyword-based grading of investigations, missing required escalation and the public-only scope label.

```sh
node --import tsx --import ./scripts/isolate-registry.mjs --test \
  packages/pi-better-harness/test/user-proxy-replay.test.ts \
  packages/pi-better-harness/test/experiments.test.mjs \
  packages/pi-better-harness/test/instruction-replay.test.mjs \
  packages/pi-better-harness/test/supervisor-replay.test.mjs

node_modules/.bin/tsc --noEmit --allowImportingTsExtensions --module NodeNext \
  --moduleResolution NodeNext --target ES2022 --strict --skipLibCheck --types node \
  packages/pi-better-harness/extensions/user-proxy/replay.ts \
  packages/pi-better-harness/test/user-proxy-replay.test.ts
```

The only replay call path starts from an explicit runner invocation, loads the fixed fixture set once, and shares one reconstruction per case between both model arms. No work is added to host startup, live delivery, subscription, or idle paths. Existing Instruction and Supervisor tests ran through the shared engine. The new tests reopen the real journal, check the exact model input difference, and verify timeout, cancellation, malformed output, and the absence of inference for the healthy control. [Operator command and bounds](../../../packages/pi-better-harness/docs/user-proxy-replay.md)
