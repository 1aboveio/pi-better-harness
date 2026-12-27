# Product

<!-- impeccable:product-schema 1 -->

## Users

Developers and technical operators who run one or many AI agents on infrastructure they control. Pi users remain the primary audience. They need to delegate work, keep foreground sessions responsive, understand which independent agents need attention, and trust long-running execution without repeatedly switching terminal windows.

## Product Purpose

**Better Harness is a local-first Agent Workspace and execution reliability layer.** Its promise: **Your agents. Under control.** Run, supervise, and trust your AI agents.

Success means an operator can start work in their existing terminal or the standalone workspace, immediately understand the state of their authorized agents, investigate an exception conversationally, and intervene with evidence. Supervision must be visible, measurable and only then autonomous.

## Positioning and brand

- **Better Harness** is the user-facing product name for the self-managed desktop and browser workspace as well as the Harness family. Desktop and Web are distribution surfaces of the same product, not separate brands.
- **Pi Better Harness** (`pi-better-harness`) remains the Pi integration and existing package/repository identity. Preserve current installation commands, packages, repository URLs and independently installable extensions. Pi is the initial supported harness; additional integrations (including a possible DeepSeek Harness integration) are future decisions, not current support claims.
- The shared runtime (`pi-better-server`) owns session, execution, coordination and delivery contracts. The proposed `pi-better-ui` is the reusable dynamic agent UI and tool-result rendering capability, not a separate workspace product.
- **[Agentier](https://github.com/1aboveio/agentier)** is the distinct managed agent platform: hosted/managed execution, always-on operation and managed supervision. Better Harness users own or operate their runtime and model/environment configuration; Agentier users can opt into managed infrastructure. An eventual Connect to Agentier integration is a commercial path, not a prerequisite, and not a currently available service claim.

Better Harness is supervision-first, not an IDE or task-orchestration product. Independent agents retain their own goals and task ownership. The Supervisor does not need to create or own a run to observe it. Do not clone a code editor, worktree manager, terminal multiplexer or cross-agent DAG system to deliver the workspace.

## Operating Context

The existing interactive surface runs inside Pi's terminal UI. Operators launch or delegate work, continue in the foreground, and use the Navigator to inspect status, logs, and controls. `/harness-settings` exposes shared controls and opens settings of loaded extensions. Goal tracks an explicit objective and can continue work as background results arrive. [Harness usage](packages/pi-better-harness/README.md)

People can install the full Harness or use individual Pi extensions. Commands and tool results also have headless use cases, while the Navigator and settings hub rely on the interactive host. [Installation and packages](README.md#install-the-whole-harness)

The next product surface is a directly launchable Better Harness Web application, evolving the existing Web Console rather than requiring users to first open Pi and navigate several menus. A native desktop shell is a subsequent distribution option. Users can keep their existing terminal workflow; the workspace is optional. Browser and desktop should share the same frontend, runtime APIs and authorized session registry. Desktop-only integration (system notifications, menu bar/tray, global shortcut, local runtime discovery and safe deep links) should remain a thin shell; Tauri is a candidate pending compatibility and packaging validation, not a final implementation commitment.

## Target workspace experience (roadmap, not shipped functionality)

- Chat-first, inspired by the low-friction work-oriented interaction of ChatGPT Work, rather than a metrics-first admin dashboard. A persistent Supervisor entry is pinned at the top of the sidebar; authorized execution sessions, New session and exception-first Overview are immediately accessible. Pending, Events, Settings and Experiments remain supporting surfaces. Users can directly open the workspace without launching a Pi session first.
- A persistent, interactive native Supervisor Session provides global read-only observation, on-demand independent investigation, and one-way native steering to authorized execution sessions. Terminal and Web attach to the same logical session where supported; retain writer fencing. Supervisor does not need to stay in a model turn or ingest every event. Existing scoped investigators, coordinator, journal and follow-up own unattended work. No agent query/reply protocol, peer mailbox, required worker tool/prompt changes or new task ownership hierarchy.
- Three visibility layers: per-session terminal feedback (status, actionable findings, actual delivery and verification, summary and verbosity); global actionable notifications with cross-process deduplication, safe deep links and no routine spam; an exception-first global Web overview/history with honest coverage and evidence. A compact global terminal entry can reuse the same projection. Global means the currently authorized runtime/agent directory, not unrestricted access across devices or workspaces.
- Preserve default opt-in and authorization. Observation, diagnosis, approval, delivery, consumption, progress and verified recovery are distinct. Shadow is non-mutating. Missing evidence is unknown, not healthy. User pause, scope changes and writer ownership take precedence; no implicit wake, cross-session delivery or permission expansion. Only the execution owner performs recovery.
- Reuse existing runtime, event journal, session transport, callback boundary and review flow. No new polling or parallel supervisor engine; no duplicate per-session notification work. Closing the UI does not stop independently running work; actual unattended supervision depends on a supported live authorized host.

### Delivery priorities

1. P0: native terminal visibility and feedback ([#1364](https://github.com/1aboveio/pi-better-harness/issues/1364)); global actionable notifications; persistent Supervisor Session with scoped tools and one-way steering; standalone Web workspace and global overview using the existing Console.
2. P1: thin desktop shell feasibility, menu bar/tray, native notification integration and global shortcut; prove installation, upgrades, local authentication and shared-session behavior.
3. Later: richer dynamic UI via the proposed Better UI capability and authorized cross-host management. Managed execution is an Agentier product direction, not a requirement for Better Harness.

Real-session Live Shadow, independent evaluation and controlled pilot evidence remain qualification requirements for automatic steering/recovery. A dashboard, delivery receipt or later progress alone is not proof of causal improvement. See [Supervisor ADR](docs/adr/0037-investigative-supervisor.md), [delivery ADR](docs/adr/0029-notification-delivery.md) and [#889](https://github.com/1aboveio/pi-better-harness/issues/889).

## Capabilities and Constraints

- Core capabilities include an opt-in foreground write sandbox, delegated subagents, durable background commands and watches, synchronous SSH commands, Goal continuation, and model routing. Goal & Todo adds optional session and checklist tracking.
- A supervised wait has an observer and an owner. The observer reports evidence. The owner interprets it and decides whether to continue waiting or take action. [Observed wait ownership](docs/adr/0020-observed-waits-retain-an-owner.md)
- The Navigator supports inspecting and controlling tasks from the active conversation. Task status and recent evidence are available before an operator chooses an action.
- Pi provides the terminal theme, keyboard conventions, and extension capabilities. Keep settings and navigation consistent across extensions that share those surfaces.
- Preserve independent terminal/headless use, existing package contracts and local/self-hosted operation without a mandatory managed account, cloud service or desktop process.

## Brand Commitments

Compact, precise, composed. Use Raycast as a reference for dense, immediate, keyboard-first interaction and express those qualities through Pi's terminal conventions; the workspace should remain chat-first and calm, with attention directed to exceptions. Use direct wording for statuses, settings, and actions. [Pi Better Harness logo](docs/images/brand/logo.png)

## Evidence on Hand

The package documentation records available commands, settings, and workflows. The repository includes a real Pi session capture and previews of package surfaces. [Harness usage](packages/pi-better-harness/README.md) · [Real Pi session capture](docs/images/package-gallery/real-session/pi-better-harness.png) · [Package previews](docs/images/package-gallery/). Target workspace and desktop capabilities above require separate implementation and native acceptance; do not market them as shipped.

## Product Principles

1. Keep the foreground session responsive while the operator monitors parallel work.
2. Show status, task identity, elapsed time, and the next available action before exposing detailed logs and process metadata.
3. Report sustained waits with elapsed time and the latest evidence so the owner can decide what to do next.
4. Make stop and other interrupting actions explicit. Confirm consequential actions and keep the interaction keyboard-friendly.
5. Give shared concepts consistent names and controls across the Navigator, settings, individual extensions and workspace.
6. Make supervision visible first, measurable second, autonomous third. Surface uncertainty and distinguish attention from acceptance.
7. Reduce entry friction: terminal for direct execution, Better Harness for the user's agent workspace. Do not force a separate infrastructure or account decision to use local features.

## Accessibility & Inclusion

Support keyboard-only use and make focus visible. Use status text and grouping alongside semantic color. Target WCAG AA contrast where the host theme allows it. Keep state changes stable and predictable, and support reduced-motion preferences.
