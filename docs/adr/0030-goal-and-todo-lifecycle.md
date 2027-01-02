# Goal and Todo lifecycle

**Status** — Accepted design. This ADR defines when the parent should keep working, wait, pause, resume or declare the objective complete. The Outcome & Todo bridge defines how the participating packages store and exchange that state. [Bridge and work ledger](0018-harness-outcome-todo.md)

The user interface calls the accepted objective a **Goal** and its steps **Todo**.
A saved Goal may have no execution record yet. Explicit pause or resume attaches
execution to the same saved Goal and preserves the checklist. The historical
`outcome` session entry and settings keys remain readable across versions.

## Core invariants

- **Keep the acceptance criteria attached to the objective.** Goal owns foreground execution and its lifecycle. When a Harness Outcome is bound, it owns the requested result, boundaries and `doneWhen` criteria. Todo records the steps toward that result. A workflow coordinator retains authority over its own plan. Goal also works without a Harness Outcome.
- **Keep unfinished work visible.** Todo records pending, in-progress, blocked and completed steps. A step with prerequisites can advance once those prerequisites are complete. Preserve the reason for blocked work and its next action. A rejected plan update leaves the previous plan intact. Replanning, compaction, reload or a display change must preserve required work. Restore the current branch's plan and any explicitly associated ledger.
- **Start or replace a Goal deliberately.** Saving an ordinary checklist records the plan. Automatic Goal creation from an Outcome requires the opt-in **Auto-start Goals** preference and a qualifying explicit save of an active, unbound Outcome with acceptance criteria. Reloading the branch or discovering a ledger does not start a Goal or replace a paused one.
- **Continue while useful work is available.** With automatic continuation enabled, an active Goal takes an available foreground step or waits on an identified dependency with an owner and an observable result. A parked worker, an idle foreground or a disconnected activity provider cannot prove that the work is finished. Treat unavailable coverage as unknown. Re-evaluate on an eligible activity change, deadline or reconnect. [Observed waits](0020-observed-waits-retain-an-owner.md)
- **Respect the reason execution is held.** A human pause, a budget limit and an exhausted no-progress retry allowance leave unfinished work intact. Resume through the action authorized for that hold. A callback can make evidence available while the Goal is paused. It cannot resume the parent or revoke work already delegated. [Pause and recovery policy](0012-actionable-permission-blockers.md) · [Server and notifications](0029-notification-delivery.md)
- **Require an explicit completion decision.** For agent-requested completion of a bound Goal, inspect each `doneWhen` criterion against an observed result and its source. If the Outcome has no listed criteria, verify its objective. Outstanding required Todo steps, open items in an associated active ledger, or an unmet applicable workflow gate keep the Goal open. An all-checked Todo, a scheduler's `finish`, a worker's exit or a received callback can support the audit. None proves the business outcome by itself. The direct human `/goal complete` command is a separate operator decision.

## Automatic foreground continuation (#1332)

An active Goal can have no executable work. Before sending a follow-up, Goal needs a specific unconsumed action for the owning branch. A verified issue scheduler decides workflow work. A human-only handoff pauses the parent with the requested action. A retry deadline triggers a fresh decision. A missing observation, failed sync or unverified plan cannot start a model turn. A finish allows one audit and leaves completion to the existing checks.

For ordinary work, the optional Harness projection exposes pending steps whose dependencies are complete. Use stable IDs from the initial roster once. A standalone agent can declare a concrete follow-up once. The provider owns callback delivery. Goal can harvest a confirmed, linked terminal result with callbacks explicitly disabled. Disappearance alone is insufficient. Keep notification receipts independent of execution decisions.

Record each automatic send against its cause before dispatch. This can cost one opportunity if the host exits between reservation and dispatch. It prevents replay from spending another turn on that cause. Keep the identical-evidence backoff and an independent send limit. Before a hold, a higher revision of the same verified plan can renew the allowance when a previously open unit first succeeds. Wording, elapsed time, reload and background activity cannot refill the allowance. A new owned terminal result permits one fresh standalone declaration within the remaining allowance. Once held, only explicit recovery can reopen automatic work.

## Accepted amendment: progress, scope and recovery

The [approved v3 design and acceptance scenarios](../plans/goal-progress-and-recovery.md) extend automatic foreground continuation for standalone Goals, Todo and workflows. This records the decision ahead of implementation. The existing rules for ownership, automatic sends, permissions and explicit completion still apply.

### What counts as required work

Trace each required result to a user request, an approved requirement or an applicable mandatory rule. Ask what would fail or remain unverified without the proposed work. Choose the smallest sufficient way to close that gap and return to the original task. A new test, suggestion or agent-authored step cannot create its own acceptance requirement. Stop an unnecessary branch and continue independent required work. Preserve mandatory safety and delivery checks.

Apply this test when defining or revising criteria, dependencies and every step that can block completion, including review and repair. An unsupported review rejection consumes one attempt against the current artifact. Keep its history, leave repair on standby and allow the coordinator to retry the review within the remaining allowance. It grants no approval. Only the plan owner can revise the required roster. Saving an independent Todo still starts no execution.

### What changes a decision

Changing tool output can signal activity. Credit progress only for verified advances against the original requirement, checkpoint and subject. Use scope and candidate revisions to check applicability. Count each attempt once against its own blocker. A verified fix can end that stall even when a different case fails. Restoring a prior pass earns no second milestone. Keep the identical-evidence backoff, use the configured retry limit separately for consecutive attempts without progress per blocker, and report the actual limit reached. Progress alone cannot trigger a turn or replenish the send or token budget.

While one item waits, admit eligible independent work when dependencies, capacity and write ownership permit. Revalidate ownership and the current decision before dispatch. Reserve the action, capacity and exclusive resources together. Competing requests for the same action share the original decision. A different action that loses the last slot stays ready without spending its allowance. [Concurrency](0016-unified-execution-concurrency.md) · [Observed waits](0020-observed-waits-retain-an-owner.md)

### What the user sees

Project the saved lifecycle into `running`, `waiting`, `recovering`, `needs-input`, `stalled`, `paused` or `complete`. Missing coverage is evidence about observation. It is never a user-facing `unknown` execution state. Reconcile the original operation with a bounded read. If that fails, name the exact human action required or report the coordinator as stalled. Do not infer that the underlying operation stopped. Keep independent unresolved items visible.

Recheck is read-only. Resume verifies the selected action and its authority. With multiple or changed candidates, require a fresh choice. Manual continuation may advance once with automatic continuation off, without changing that preference. Report queued work only after acceptance and running work only after a start event. A partial result cannot settle a multi-operation wait. Reconcile uncertain sends under their original identity. Reuse the same decision across controls, notifications and Recap. [Background tasks](0028-background-task-policy.md) · [Receipts](0029-notification-delivery.md) · [Runtime performance](0032-runtime-performance-design.md)

## Acceptance

1. Request deployment, a business-rule check and issue closure. Mark the deployment Todo done and let the scheduler report `finish`. An agent completion request must name the missing evidence and leave the Goal open. Once the checks, issue state and remaining required steps are accounted for, an explicit completion can succeed.
2. Leave a worker waiting for a Background task, disconnect its activity provider and reload the parent. Verify the Goal still shows unfinished work. When observation recovers, the owner can inspect the original result and continue without relaunching the task.
3. Pause the parent while delegated work is running. Deliver a terminal callback and restore the session branch. Verify the parent remains paused, the result is retrievable and authorized resume restores the same objective and Todo.
4. Exhaust a configured budget or the no-progress retry allowance. Verify the recorded reason and outstanding steps survive reload. No elapsed timer, checklist redraw or unrelated session can mark the Goal complete.
5. Try to complete a dependent Todo step while its prerequisite is open. Verify the update is rejected and the prior plan survives reload. Then finish all steps and verify that the Goal still requires its own completion decision.
6. Apply the [v3 acceptance matrix](../plans/goal-progress-and-recovery.md#实施时的验收场景) to the affected entry points. Include renamed or split work, necessary safety fixes, unnecessary test infrastructure, competing admissions, partial waits and recovery after a lost receipt.
