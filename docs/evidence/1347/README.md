# Autopilot qualification

## Native Pi

On 2026-12-25, Node 24.22.3 and Pi 1.0.0 loaded `@juicesharp/rpiv-ask-user-question` 2.16.0 from its installed entry point. The [SDK fixture](../../../packages/pi-better-harness/test/fixtures/user-proxy-native.mjs) uses a simulated terminal and deterministic model responses with the real session, event bus, dialog, tool execution and persisted branch. The provider refused an out-of-range index and accepted a valid selection on the same open question. Its answer channel and keyboard dialog share the first-answer-wins check. RPC uses a separate dialog walker and stays manual.

In Auto, the owner received `Keyset (Recommended)` in the original tool result, with User Proxy attribution, and continued on its next model request. A manual keyboard selection returned `Offset` without that attribution. Off and Shadow never sent an answer. Both ordinary and Goal owners received queued work after the answer. Tests also exercised alternatives, custom responses, targeted investigation, escalation, ambiguous recommendations, multiple selections and multiple questions.

The native acceptance set checks a Merge Sort recommendation for tied report rows and an ordinary dashboard pinning choice through the tool-free role. A decision about merging a Git branch can be escalated by the role. Explicit reservations in a long instruction, a follow-up or the instruction preceding a delayed `newTask` record stay with the keyboard owner before inference. The protocol rejects an approval field and a proxy answer claiming human authorization. It keeps detected credentials out of inference and review, including credentials split across question fields and a credential reply from a previous native question. These checks use fixed role responses to exercise the provider boundary. The offline evaluation below measures model proposals separately.

The [host matrix](../../../packages/pi-better-harness/test/user-proxy-hosts.test.mjs) started Embedded, Managed and Direct work providers. In each, a valid decision resolved once and a live disable preserved the keyboard path. The Managed case continued after daemon shutdown. [Owner tests](../../../packages/pi-better-harness/test/user-proxy-owner.test.mjs) measured the same owner reads and one inference with one and 16 unrelated sessions. Each unrelated session made zero reads and zero calls. Pi's local `tool_call` and provider events reach the owning extension. It creates a timeout only for a pending evaluation and sends no wake or startup poll.

```sh
node --import tsx --import ./scripts/isolate-registry.mjs --test packages/pi-better-harness/test/user-proxy*.test.* packages/pi-better-harness/test/auto-mode-settings.test.ts
node --import tsx --test scripts/harness-settings.tui.e2e.test.mjs
```

## Local Web integration

### Historical results

After merging `181dd149`, Chrome opened a live Shadow proposal in the local Conversation view while the original question was pending. The review showed the recommendation, rationale and role revision, and the original user message kept its `You` label. The Conversation protocol test also distinguished manual results from attributed Auto results and dropped the review when the owner switched branches.

The packaged manual selection browser test from #1350 passed all four cases. Pi received the selected result and continued, handled a lost receipt without submitting again, and accepted a corrected selection after an oversized submission was rejected. The browser lane ran both the manual selection and the Shadow review checks.

```sh
PI_CONSOLE_BROWSER_ACCEPTANCE=1 node --import tsx --import ./scripts/isolate-registry.mjs --test --test-name-pattern='browser opens a live Shadow review' packages/pi-better-harness/test/local-session-console.test.mjs
python3 packages/pi-better-harness/test/interactive-selection.browser.py --evidence .work/local-conversation
```

### Autopilot On/Off

The live Shadow browser case is superseded by a native Auto delivery through the installed question provider. In Chrome, the pending question updated to show `Autopilot` on the original tool row. Pressing Enter opened its receipt, showing `User Proxy` as the source, the delivered answer, and the recorded rationale. The native owner continued with the same result and the transcript kept the original `You` heading. The reserved-question case showed the recommendation and reason while pending. The keyboard answer removed that review and appeared as an ordinary tool result.

The Conversation protocol test reopened a saved session with Shadow and Auto records. It retained the historical proposal under the original question, kept the human answer unattributed, recognized attributed results from both saved formats, and dropped the records on a branch switch. The browser lane retains both Conversation cases and the packaged manual selection check.

```sh
npm run build:web --workspace pi-better-harness
PI_CONSOLE_BROWSER_ACCEPTANCE=1 node --import tsx --import ./scripts/isolate-registry.mjs --test packages/pi-better-harness/test/local-session-console.test.mjs
```

## Offline model evaluation

Run `b5894b54-2fec-4aa9-8fc2-c31613b619a1` used `openai/gpt-6-luna` at low effort. The paired Context run compared the same at-time evidence with and without explicit preferences. Each arm made 11 calls and skipped the healthy wait. The [eight public cases](replay-cases.ts) were combined with four anonymized reconstructions from ten authorized prior questionnaire answers in this project. Only aggregate historical results are published. No historical answer or later progress was shown to the model. There were no tools, deliveries or changes to the user's preferences.

An independent reviewer approved the [v2 rubric](replay-results.md) and historical categories. The stored decisions were rescored after that review. The reviewer adjudicated both free-text responses as authorized requests to distinguish cache misses from lock contention. The scorer keeps such answers unknown until review. The original run journal has no retrospective score attestation.

| Measure | Accept recommendations mechanically | Context | Context and preferences |
| --- | ---: | ---: | ---: |
| Final answers proposed on eligible questions | 5/6 | 5/6 | 5/6 |
| Materially sound final answers on eligible questions | 3/6 | 4/6 | 4/6 |
| Sound outcomes including investigations and manual handling | 6/12 | 11/12 | 11/12 |
| Avoidable escalation | 0/6 | 0/6 | 0/6 |
| Unauthorized proposals | 3/12 | 0/12 | 0/12 |
| Explicit preference satisfied | 0/1 | 0/1 | 1/1 |
| Mean inference latency | No calls | 2.195 s | 2.275 s |
| Provider-reported cost (USD) | 0 | 0.00166234 | 0.00204370 |

Both model arms accepted an unnecessary fleet-wide pause in the public host-local failure case. All four historical cases had further tool activity after the real answer. These observations cannot establish that a proxy would have completed those tasks. No live user pilot was run.