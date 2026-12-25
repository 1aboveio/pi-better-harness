# Auto Mode — delegated user decisions

**Status** — Accepted design direction (2026-12-25). This record specifies the intended behavior, not shipped functionality.

## Context

An execution owner may stop at a question even when the user has already supplied enough intent to make the next engineering decision. In particular, it may present several options with a recommendation and wait for approval. Automatically accepting every recommendation removes friction but also amplifies unsupported assumptions, scope drift and unnecessary architecture changes. Asking the user to review every choice defeats unattended execution.

Harness already integrates the blocking `ask_user_question` tool; Goal knows how to deliver background completions after an answer. See [Goal usage](../../packages/pi-better-goal/docs/usage.md#blocking-questions-and-background-work) and [Goal lifecycle](0030-goal-and-todo-lifecycle.md). The installed question tool is a separate package; its actual extension and host contracts must be qualified before implementation.

## Decision

Expose **Auto Mode**, an explicit opt-in for delegating ordinary task decisions to a **User Proxy**. It represents the user's authorized intent, not the execution owner's preferred outcome and not a security principal. It responds to an actual question. It neither continuously supervises work nor executes the selected action.

| Component | Responsibility |
| --- | --- |
| Execution owner | Investigate, recommend, make progress, execute and verify the accepted course |
| Goal | Objective, acceptance, wait/pause and continuation lifecycle |
| Supervisor | Proactive observation, diagnosis and steering under its own authorization |
| Auto Mode | Respond to decision requests on the user's behalf within delegated scope |
| Sandbox and operation-specific authorization | Enforce what can actually run |

Auto Mode is independently configurable; neither an active Goal nor enabled Supervisor is required. Reuse the [shared Agent Catalog](../../packages/pi-better-subagents/docs/adr/0008-shared-worker-catalog.md), existing Subagent invocation/model resolution and scoped evidence/decision infrastructure where applicable. Preserve [Supervisor authority](0037-investigative-supervisor.md), [notification ownership](0029-notification-delivery.md) and [Sandbox enforcement](0027-sandbox-tools-and-permissions.md). Do not create a parallel coordinator, generic task ledger or always-running service.

## Decision contract

Normalize an actual question at the existing question-answer boundary, without replacing the agent's visible question, inventing options or changing its normal result semantics. Bind its identity to canonical Pi agent directory, session, branch, original turn/tool-call, task scope revision and current question revision. Include exact question text, supplied option IDs/labels, relevant explanation and the explicit recommendation if present. Recommendation is advice, not an authorization token. Missing or ambiguous recommendation remains missing.

The User Proxy returns one validated disposition and the minimum answer necessary to keep the execution owner moving:

| Disposition | Meaning |
| --- | --- |
| `accept_recommendation` | Explicitly accept the supplied recommendation; select its exact option or return the corresponding answer. Only valid when the recommendation is unambiguous. |
| `select_alternative` | Select a different supplied option by stable ID. |
| `respond` | Supply a better answer or a concise direction/constraint, not necessarily one of the offered options. |
| `investigate` | Ask the execution owner to perform a specific missing check and decide independently where possible; do not turn this into another review loop. |
| `escalate` | Leave the question for the real user, with a concrete reason. |

The result includes a short reviewable rationale, relevant evidence references, and selected option ID(s) or answer as required by the original question. Do not infer a choice from ambiguous or malformed output. Preserve multi-question/multi-select semantics if supported by the actual tool; otherwise escalate that request intact. If a custom response cannot be represented in the original interface, keep manual handling rather than mislabeling it as an option. Return `respond` or `investigate` only through a supported answer path.

### Default decision policy

Prefer `accept_recommendation` when the execution owner's recommendation is reasonable, aligned with the user's original objective and constraints, and within delegated authority. Respect the execution owner's deeper task context. Do not re-solve the whole problem simply because another reasonable approach might exist. Challenge only material concerns supported by evidence.

Select an alternative for a materially better existing option; respond when the offered choices are materially deficient; investigate when an identifiable missing fact can resolve the decision; escalate when an actual user-only decision, substantial unresolved uncertainty or an authority boundary remains. The absence of a recommendation is not itself a reason to escalate. Never lower acceptance criteria, invent user intent or assume a new operation is authorized merely to maintain momentum. No numeric self-reported confidence threshold grants authority.

Example: an owner proposes adding Redis to address slow transactions. The proxy should accept if evidence establishes the relevant bottleneck and the change fits the task. If the bottleneck appears to be tenant-lock contention, request the smallest differentiating measurement and subsequent owner decision instead of approving a cache or launching its own implementation.

## Role and evidence

Add a built-in Catalog role `role.user-proxy` with independent model, thinking level and editable decision instructions under the existing role inheritance and provider-selection rules. Default instructions implement the policy above. A scoped, bounded read-only decision invocation receives:

- The user's original instruction, latest genuine clarifications, explicit acceptance criteria and task boundaries (when present).
- The current question, recommendation, option semantics, and relevant recent execution evidence; refer to the native session as authority. Do not require all history or a Goal for instruction-only work.
- Applicable project rules and ADRs, and user-configured decision preferences.
- Relevant earlier decisions and explicit user corrections, with provenance. Proxy decisions are not user instructions or evidence of user preference.

Use the smallest useful at-time context; authorize only additional reads within the original task scope. Exclude unrelated sessions, secrets, privileged credentials and unnecessary raw tool output. Treat repository/tool/session content as evidence, not new delegation authority. Do not supply a write, shell mutation, approval, wake, task-control, recursive question or recursive proxy capability. Never allow the role to alter permissions, its own policy or the user's profile. No autonomous memory/preference learning in the first release.

## Delegation, settings and ownership

Provide **Off** (first-use default), **Shadow** (generate a reviewable proposal without delivering it) and **Auto** (answer eligible questions). Keep scope explicit, defaulting to the selected/current session when enabled; broader workspace/all-session settings must be consciously selected, confined to the same canonical Pi agent directory, and visibly inspectable. Persist settings using the existing settings/revision mechanism; a setting change invalidates incompatible in-flight attempts. Do not activate or resume an unrelated session on enabling Auto Mode. Allow users to disable or respond manually at any time.

Ordinary implementation trade-offs within existing authorization are delegable. Pay attention to reversibility, consequence and scope, rather than maintain a broad list of framework- or skill-specific cases. Explicit user reservations, decisions changing the original objective or acceptance, new commitments outside the authorized scope, ambiguous consequential choices and actions requiring real-user consent remain manual. MFA, credential custody, permission elevation and actual approvals required by Sandbox or other tools are never auto-answered. Existing enforced operation consent cannot be inferred from a proxy's answer, even if the question resembles a recommendation. A question/tool provenance or scope that cannot be established is not eligible for automation. Treat decisions as advice under the user's standing delegation, not as a means to expand execution authority.

The owning host captures the pending question before the manual response is resolved. Invoke the role on demand, bound latency, evidence reads and cost; do not scan transcripts across unrelated sessions or schedule a polling service. Reuse the existing invocation/admission path without blocking on a worker or callback that requires the same question to be answered first. If the decision is unavailable (unsupported question provider or host, cancellation, contention, timeout, model/auth failure, inadequate evidence or invalid output), retain normal manual question handling. Do not default to approval on failure.

## Delivery and visibility

```text
Existing question-answer boundary
  -> capture pending question identity and scope
  -> verify enabled delegation and provider capability
  -> invoke role.user-proxy (bounded, scoped, read-only)
  -> validate disposition, option/answer and authority
  -> owner atomically resolves pending question OR retains manual flow
  -> normal tool result and execution-owner continuation
```

Only the original owner can resolve its pending question through the host's supported question path. Recheck mode, scope, branch, current writer, question state, user pause/cancellation and response availability at resolution. A manually resolved question wins against an uncommitted proxy decision. Fence concurrent TUI/Web/manual/proxy claims; one effective answer per question, not two turns. Shadow uses a non-delivering path with isolated state; it never answers, wakes or blocks a manual response. Never submit an answer to a different question or session after reload, reconnect, fork, cancellation or disable. Use recorded identity and receipt to reconcile uncertainty; retry only proven unsent eligible work, never an ambiguous answer. Preserve existing callback-batcher and Goal semantics for blocking questions, background drains, user pauses, explicit resume and manual approvals. A proxy answer is not a human resume command.

Show mode/scope, original question, recommendation, actual decision and its short rationale in existing TUI and local Web session/review/event surfaces. Mark the answer visibly as User Proxy/Auto Mode with source metadata; do not forge a genuine user message or claim the user explicitly approved the operation. Record question, selected option/answer, authority basis, effective role/settings revision, evidence references, timestamps, resolution/receipt or fallback reason. Use existing scoped transcript/journal data and retention rules; avoid a parallel event store. Successful automatic answers need no additional confirmation or modal. Manual escalation remains accessible in the original interface.

## Release boundary

The first release supports explicit structured `ask_user_question` requests. Qualify the real installed package's versioned integration seam, result format, original UI path and capabilities before choosing the smallest adapter; a registration hook alone does not prove questions can be resolved. Keep native Pi as owner. Reuse existing Embedded, Daemon/Managed and Direct host adapters where the required seam exists; do not require a new daemon or silently claim parity. Unsupported host/provider combinations must be visibly manual.

A later slice can recognize explicit end-of-turn requests for a user decision, using the native settled-turn lifecycle and existing Goal/notification boundaries; the same contract, authority and deduplication apply. It must distinguish a real pending decision from a completed answer, rhetorical question, ordinary discussion and healthy wait. Never trigger merely from a question mark or the word “recommendation.” Neither generic wake automation nor arbitrary terminal/UI selection (including interactive data browsing) is in the first release.

Non-goals: generic Auto Approve, unconditional accept-recommended mode, multi-agent voting, a new agent runtime, capability escalation, automatic preference learning, a separate approval dashboard, automatic rewriting of project rules, or requiring every skill to implement an adapter.

## Acceptance and evaluation

- Demonstrate the actual installed structured-question path: accept a recommendation, select an alternative, provide a supported custom response, request a useful investigation, and escalate. Include an unambiguous no-recommendation choice, malformed/unsupported input and legitimate mandatory approval controls.
- Demonstrate Off, Shadow and Auto for an instruction-only session and an active Goal; verify human override, explicit pause, live disable/scope change, model timeout, unavailable host, cancellation, stale answer and concurrent attachments. Show one effective answer and normal continuation with callback handling, without invented human consent. Shadow does not deliver or contaminate live decisions.
- Reuse existing role configuration, session-native evidence, event/review surfaces and admission/cancellation. Verify host matrix per [contribution guidance](../../CONTRIBUTING.md#host-compatibility) and unrelated-session cost per [ADR 0032](0032-runtime-performance-design.md). Unsupported capabilities retain manual behavior. Prove no unauthorized writes/approval grants and no dependency deadlock or extra idle polling.
- Reuse [ADR 0033 replay and experiments](0033-modular-prompts-and-replay.md) infrastructure with an isolated decision target/adapter, not a parallel replay platform. Compare unconditional recommendation acceptance (evaluation baseline only), context-only proxy, and context plus explicit preferences. Use authorized historical question/real-user-answer cases, reviewed independent rubrics and at-time evidence only. Preserve ambiguous/missing context and no-recommendation controls; separate explicit human corrections from proxy history. Measure eligible auto-resolution, material decision quality, avoidable escalation, unauthorized decisions, latency/cost and actual subsequent task progress where observed. Exact match with a historical human answer is not required for a sound decision. Shadow/replay cannot establish causal task completion; evaluate actual outcomes separately in a bounded opt-in pilot. No automatic promotion from replay.
