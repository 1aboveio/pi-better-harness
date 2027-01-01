# pi-better-harness

Pi Better Harness is a small set of Pi extensions for keeping long-running work
observable while the foreground agent stays responsive.

The npm package `pi-better-harness` is a meta package. Installing it loads the
core extensions:

| Package | Purpose |
| ------- | ------- |
| `pi-better-sandbox` | Confine writes from Pi's built-in `bash`, `write`, and `edit` tools, `!` commands, local background tasks, and subagents to the launch directory. |
| `pi-better-subagents` | Launch detached `pi -p` subagents, inspect their output, and receive completion callbacks. |
| `pi-better-background-tasks` | Run durable shell tasks and command watchers without blocking the current turn. |
| `pi-better-server` | Share a local task runtime and enable remote sessions with `PI_BETTER_SERVER_ENABLE_REMOTE=1`. |
| `pi-better-ssh` | Run short synchronous remote commands over reusable SSH connections. |
| `pi-better-goal` | Track the current objective and keep Pi aware of active background work. |
| Harness Goal & Todo | Display saved session context and checklist progress by default; hooks are opt-in in `/harness-settings`. |

Install `pi-better-model-router` separately to route between DeepSeek and Ollama
Cloud by estimated price. The router package includes the Ollama Cloud provider
and requires Pi's `registerVirtualModel` API.

Isolated subagents resolve the selected model's declared extension dependencies,
including the router's DeepSeek and Ollama Cloud candidates. The launcher follows
package `pi.childDependencies` and `pi.childRequirements` declarations recursively
and checks the resulting model and tool requirements inside the child before its
first request. Missing dependencies, dependency cycles, and configuration changes
fail the launch checks with an explanation. These checks establish registration
and configured authentication; provider connectivity still requires a live request.

`pi-better-read-aloud` lives in this repo but is intentionally not part of the
meta package.

## Install

Install the full harness through Pi:

```sh
pi install npm:pi-better-harness
```

Install only one extension when you do not want the full bundle:

```sh
pi install npm:pi-better-sandbox
pi install npm:pi-better-subagents
pi install npm:pi-better-background-tasks
pi install npm:pi-better-ssh
pi install npm:pi-better-server
pi install npm:pi-better-goal
pi install npm:pi-better-model-router
```

For a temporary one-off run without changing Pi settings:

```sh
pi -e npm:pi-better-harness
```

## Packages

This repository is a private npm workspace. The root package is not published.
The package workspaces are:

| Workspace | npm package | Publish workflow | Included in meta package |
| --------- | ----------- | ---------------- | ------------------------ |
| `packages/pi-better-harness` | `pi-better-harness` | yes | yes |
| `packages/pi-better-subagents` | `pi-better-subagents` | yes | yes |
| `packages/pi-better-background-tasks` | `pi-better-background-tasks` | yes | yes |
| `packages/pi-better-sandbox` | `pi-better-sandbox` | yes | yes |
| `packages/pi-better-ssh` | `pi-better-ssh` | yes | yes |
| `packages/pi-better-goal` | `pi-better-goal` | yes | yes |
| `packages/pi-better-plan` | retired private archive | no | no |
| `packages/pi-better-server` | `pi-better-server` | yes | yes |
| `packages/pi-better-read-aloud` | not configured for publishing | no | no |
| `packages/pi-better-model-router` | `pi-better-model-router` | yes | no |
| `packages/pi-better-ui` | `pi-better-ui` | yes | no |
| `packages/navigator` | internal workspace | no | no |
| `packages/sandbox-core` | internal workspace, vendored into consumers | no | no |
| `packages/sandbox-diagnostics` | internal workspace, vendored into sandbox consumers | no | no |

All publish-configured packages carry the `pi-package` npm keyword. Use `npx pi-better-harness install` to register all six Harness components separately and load the Harness-owned extensions. You can also install the bundle directly. The installer removes an old Plan registration only in the selected scope.

Server ships one compressed runtime source payload and a small build header for each supported platform. Subagents and Background Tasks join the matching header to the shared payload and verify the resulting archive against their packaged manifests.

## Development

Use Pi 1.0.0 or newer and Node.js 22.19.0 or newer.

```sh
npm install
# Once per fresh npm cache, fetch the locked dependencies for the historical restart fixture.
node --import tsx packages/operation-coordinator/tests/fixtures/pinned-managed-runtime.ts --prime-cache
npm run verify
```

The fixture checks an upgrade from an archived daemon. It installs that daemon from its own lockfile offline during the tests. See the [Coordinator test setup](../packages/operation-coordinator/README.md) for shallow checkouts.

Useful narrower checks:

```sh
npm run typecheck
npm test
npm run test:cross-session
```

When designing a plugin hook, timer, subscription or render path, identify which component owns the source data and what change should make it read again. [ADR 0032 · Plugin and runtime performance design](adr/0032-runtime-performance-design.md)

### Minimal tool output compatibility

The renderer regression suite covers single-line folded call headers, terminal-width
truncation, expansion, restoration, and reload/reinstall behavior. When the workspace SDK includes a bundled CLI,
it also exercises that CLI's actual renderer and transcript Container. To test a separately installed
bundled Pi build:

```sh
PI_MINIMAL_OUTPUT_HOST_CLI=/absolute/path/to/pi-coding-agent/dist/bundle/cli.js \
  node --import tsx --test scripts/minimal-tool-output.test.mjs
```

The bundled-host case reports a skip when the selected SDK has no bundled CLI.

### Goal & Todo release contract

**Auto-start Goals** is the only Goal control in `/harness-settings` and defaults
to Off. Harness makes the Todo tools available and displays saved work on startup,
including for legacy settings with `enabled: false` or `display: false`. Empty
sessions render no placeholder and write no task state. Test manual pause and
resume with auto-start off, including after reload. Use `/harness-settings todo hide` and
`/harness-settings todo show` to control the panel for the current session branch.

The compact widget has one Todo heading with the caret after Todo, the completion
count on the left, and matching Goal status and its existing active-time clock on
the right. Its outcome is one muted, truncated subtitle. Collapsed view shows up
to five relevant rows, expanded view all rows, and clicks toggle the view. `/harness-settings todo`
reveals the compact Overview when display is on and returns it to automatic
display; the full objective, acceptance criteria, boundaries, and plan remain
available through `get_todo`. Subagent and background-task rows open their
existing navigator details on click; Enter and keyboard controls remain, and
editor input stays passive.
Harness packages do not write to Pi's status bar, including Goal holds, SSH
profiles, navigator hints, and remote connection state. Commands and widgets retain
their state displays; permission checks and pause/resume rules are unchanged.

Goal retains its raw trigger and separate lifecycle. On bridge `inspect`, optional
`display: true` means Harness actually displays the requested `goalId`; only then
is the standalone Goal clock suppressed. `enabled` indicates that Harness owns the task context. Standalone Goal and hidden or unmatched fallback remain available. See
[ADR 0018](adr/0018-harness-outcome-todo.md) for the contract and history.

### Harness settings verification

The focused registry/command tests and recording-provider TUI journey run in
`npm test`. The TUI test requires tmux and uses a private socket, agent directory,
and synthetic provider; it never changes the developer's personal installation
or sends a real model request. Next-prompt inference is deferred under #426.

```sh
node --import tsx --test scripts/harness-settings.test.mjs
node --import tsx --import ./scripts/isolate-registry.mjs --test scripts/harness-settings.tui.e2e.test.mjs
node scripts/smoke-harness-settings-package.mjs
```

The package smoke packs the bundle, installs it in a disposable npm project with
the checkout SDK version and its declared dependencies, then runs the same
terminal journey through installed extension paths and the disposable install's
Pi executable. It requires registry access for installation.

Set `PI_HARNESS_SETTINGS_CLI` to another Pi executable to run the terminal
journey against that CLI. The package smoke also accepts
`PI_CODEMODE_TEST_SDK_DIR` to select its disposable installation's SDK version.

### Sandbox diagnostics verification

The opt-in local collector's privacy, integrity, retention, concurrent-writer, and
retry tests run with the workspace suites. The terminal journey uses an isolated
agent directory and tmux socket: enable collection, refuse a real `!` command,
export redacted evidence, reload, and disable collection without deleting history.
It sends no model request and does not modify personal Pi settings.

```sh
npm test -w packages/sandbox-diagnostics
node --test scripts/sandbox-diagnostics.tui.e2e.test.mjs
node scripts/smoke-sandbox-diagnostics-package.mjs
```

The package smoke packs all three standalone consumers and the Harness bundle,
asserts vendored diagnostics are present, installs them in a disposable npm
project, exercises the installed collectors, and runs the terminal journey with
the installed Sandbox and Pi CLI. It requires registry access; its default SDK
is Pi 1.0.4, overridable with `PI_SANDBOX_DIAGNOSTICS_SDK_VERSION`.

### Navigator golden path

`docs/tests/navigator.smoke.manifest.json` defines the navigator's release-blocking
terminal journey and prerequisites. Run it with Node.js 22.19.0 or newer, installed
workspace dependencies, and tmux:

```sh
npm run test:golden:navigator
```

This strict command fails when tmux is missing. The same journey runs in `npm test`
and is required in CI; ordinary local `npm test` may skip it without tmux.
`scripts/navigator-detail.tui.e2e.test.mjs` is the single owner of the end-to-end
flow: inspect the overview, open both providers' details, inspect real
transcript/log output, render long CJK task and subagent titles, preserve every
log character across wrapping at 100 and 80
columns, retain one input frame, and return to a working editor. It seeds only
session-scoped registry/log fixtures; navigation and rendering use the real Pi
TUI in an isolated tmux server, without a model request.

Every launch owns a fresh fixture directory, probe file and tmux server. The
readiness file records its launch, probe and Pi process identity, and the test
refuses state from any other producer. A launch that fails to become ready is
stopped immediately. A controlled late-start regression holds two launches
behind FIFOs and proves that releasing the older Pi cannot create the newer
launch's readiness.

Before the timed journey, import-only setup populates jiti's per-test module
cache with a separate 60-second limit. It does not call extension factories or
session handlers; their first execution remains inside the unchanged 10-second
readiness budget. This separates cold TypeScript loading from interactive
readiness. Linux tests under a half-CPU quota reproduced a first-launch timeout
while Pi was still importing extensions, including on the 0.41.3 release commit.
The dedicated TUI command runs its test files sequentially because simultaneous
Pi startups compete for CPU on the same runner.
For a Node-based `PI_NAVIGATOR_CLI`, setup uses that host's jiti and package
aliases. Compiled Pi binaries keep the existing timed journey without external
preloading because their loader is embedded; setup prints that distinction.

On failure the journey records pane state, process liveness and Pi stderr before
cleanup. Startup timings are available once the SDK finishes loading extensions;
a timeout earlier in loading may have no completed timing report. A vanished
tmux server is reported alongside the original failure rather than replacing it
with a capture error.

The test prints its evidence directory and saves terminal panes plus
`smoke-results.json`. Set `PI_NAVIGATOR_EVIDENCE_DIR` to choose the directory;
CI uploads it as `navigator-golden`, including failure captures. Width/grapheme
edge cases remain in `packages/navigator/index.test.ts`; the background process
lifecycle golden test owns spawning/status/log API behavior. Neither substitutes
for this terminal journey.

### Codex thread move verification

`packages/pi-better-server/test/codex-move.test.ts` moves a Codex thread between two
real Codex app-servers and attaches the native Codex TUI. It requires codex-cli
0.159.2 on `PATH` (or `PI_CODEX_BIN`); CI installs it with
`npm install --global @openai/codex@0.159.2` next to tmux and bubblewrap. Each host
gets a throwaway `CODEX_HOME` with a placeholder API key, so the test needs no
`codex login` and sends no model request.

### Sandbox compatibility golden paths

`docs/tests/sandbox-compatibility.smoke.manifest.json` curates six release-blocking
journeys: workspace/temp operations, protected paths, runtime identity,
Outside Off isolation, synthetic credential-service retrieval, and the Subagents
default Outside project = Write (user cache written, sibling repository kept).
Run:

```sh
npm run test:golden:sandbox
```

This is a strict real-backend gate, not a platform-skipping unit suite. macOS
requires Seatbelt and `security`; Linux requires Bubblewrap with working user
namespaces plus `dbus-x11`, `gnome-keyring`, and `libsecret-tools`. The credential
journey uses disposable state, never a real account, login keychain, or user bus.

Both platform CI lanes run the gate and upload `sandbox-golden-macos` or
`sandbox-golden-linux`, including failures. `PI_SANDBOX_EVIDENCE_DIR` selects the
evidence directory. `smoke-results.json` records each path; `smoke-verdict.json`
records ALIVE/DEAD, revision, platform, and timestamps. Missing prerequisites,
missing paths, or a driver failure produce DEAD. Old results are removed before
a new run, so a failed launch cannot reuse a previous ALIVE verdict.

### Reload and SSH durability

`scripts/reload-ssh-durability.e2e.test.mjs` runs in `npm test`. It loads the
subagent and background-task extensions into a real Pi `AgentSession` from their
entry files and calls `session.reload()`, the same call `/reload` makes. It
proves that a pending completion callback is delivered once after the reload and
not again after a second one, that incident journals keep their active incidents
and counts, and that result and log cursors issued before the reload continue
after it. Background tasks run through the product's SSH preset; the `ssh` on
`PATH` is a local fake that records its argv and runs the remote command with
`/bin/sh`, so only the network hop is simulated.

The same SSH scenario can run against a real host. It is opt-in because CI has
no SSH target:

```sh
PI_LIVE_SSH_HOST=my-host [PI_LIVE_SSH_USER=me] npm run test:live-ssh
```

The host must accept `ssh -o BatchMode=yes` non-interactively and provide `sh`
and `seq`. The test creates and removes one marker file under the remote `/tmp`.
`test:live-ssh` fails when `PI_LIVE_SSH_HOST` is unset; plain `npm test` skips it.

### Sandbox confinement lanes

The real-kernel sandbox suites skip themselves when the platform backend is
missing, which is right on a laptop and wrong in CI. Set
`PI_SANDBOX_REQUIRE_BACKEND` to the backend a run must prove and the skip becomes
a hard failure:

```sh
# macOS
node --import tsx scripts/require-sandbox-backend.mjs macos-seatbelt
PI_SANDBOX_REQUIRE_BACKEND=macos-seatbelt npm test -w packages/pi-better-sandbox
npm run test:macos-sandbox -w packages/pi-better-subagents

# Linux, after: sudo apt-get install --yes bubblewrap
node --import tsx scripts/require-sandbox-backend.mjs linux-bubblewrap
PI_SANDBOX_REQUIRE_BACKEND=linux-bubblewrap npm test -w packages/pi-better-sandbox
npm run test:linux-sandbox -w packages/pi-better-subagents
```

CI runs both lanes: `ci.yml`'s `macos-sandbox` and `linux-sandbox` jobs install
and probe the backend, then run the confinement suites with that variable set.
`npm test -w packages/sandbox-core` includes `broad-write.test.ts`, the
real-kernel proof of the Write levels ([ADR 0008](adr/0008-write-without-delete.md)).
Its fixture home is created inside the checkout, not temp, because temp is
always removable under Write. On a Linux runner, sibling folders under that
fixture home are expected to be read-only.
`pi-better-subagents` keeps its Linux bubblewrap file outside its `tests/*.test.mjs`
glob, so it is invoked by name through `test:linux-sandbox` rather than by
`npm test`.
Its real-runtime child-intent suite (`tests/child_incidents.test.mjs`) is part of
`npm test` but skips on a runner without a usable backend, so both
`test:macos-sandbox` and `test:linux-sandbox` also run it by name under the
required backend.

## Local Pi Development

Pi can load this repo directly from the root `pi.extensions` manifest:

```sh
pi install .
```

For a temporary run:

```sh
pi -e .
```

You can also install individual workspace directories while iterating:

```sh
pi install ./packages/pi-better-sandbox
pi install ./packages/pi-better-subagents
pi install ./packages/pi-better-background-tasks
pi install ./packages/pi-better-ssh
pi install ./packages/pi-better-goal
pi install ./packages/pi-better-model-router
```

## Release Checklist

When updating the shared runtime, publish `pi-better-server` first, then the pinned Subagents and Background Tasks packages, and finally Harness. Publish the Goal version that recognizes a changed Harness Subagents wrapper before releasing a Harness version that pins it.

Packages are versioned and published independently. A release changes only the
manifest for the package being released. When a component package changes, bump
`pi-better-harness` separately when its dependency pin needs to change. Release
changed components before releasing Harness.

The Harness publish workflow copies the repository's root `README.md` into the
npm package before packing. Edit that file for the GitHub homepage, npm and
pi.dev. Use absolute links for repository files and images so all three sites
can open them. The README in `packages/pi-better-harness/` is the detailed guide
linked from the homepage.

Start from a clean, up-to-date `main` branch:

```sh
git switch main
git pull --ff-only origin main
git status --short
```

Verify the workspace and the package being released:

```sh
npm run verify
npm publish --dry-run -w packages/pi-better-goal --registry=https://registry.npmjs.org/
```

For changes to recurring plugin or runtime work, verify the affected work budget and user-visible result on the release candidate. [ADR 0032 · Plugin and runtime performance design](adr/0032-runtime-performance-design.md)

Vendored shared modules (`shared-sandbox-core.ts`, `shared-ssh-core/`,
`shared-log-utils.ts`, `shared-failure-observations.ts`,
`shared-callback-batcher.ts`, `shared-sandbox-diagnostics.ts`) are regenerated by each consumer's `prepack`, and
the publish workflow asserts they are present in the tarball.
CI and publish use `scripts/verify-runtime-pack.mjs` to check the Subagents and
Background Tasks tarball contents. If a sync script gains a consumer, add its
expected path to the relevant package check.

Harness `prepack` projects only its root entries into an ignored, generated
`packages/pi-better-harness/CHANGELOG.md`, included explicitly in the npm tarball.
Do not maintain a second changelog there. The generated version-only headings
let compatible Pi hosts show Extension Updates using the default changelog path.
Packing fails if the Harness manifest version has no root entry or that entry
contains only whitespace or headings, including for metadata-only releases;
add notes for every new Harness version.

Run `node --test scripts/harness-changelog.test.mjs` for projection edge cases
and a real npm tarball check. To also parse the
extracted changelog with a compatible installed Pi host, set
`PI_CHANGELOG_PARSER` to that host's `dist/utils/changelog.js`. No external host
path is hardcoded in the tests. This bridge was verified with Pi 1.5.1: the
0.42.0 notes parse and are selected as newer than 0.41.3. The Harness workspace
typecheck also passed. These checks do not publish or change package versions.

Add package-scoped notes to `CHANGELOG.md`; independent packages can use the
same semantic version without colliding:

```md
## [pi-better-goal@0.1.15] - 2026-08-02

### Fixed

- Description of the released Goal change.
```

Commit the manifest, lockfile, and changelog changes through a reviewed pull
request. After merge, `release-green.yml` checks the required PR results and tags
the resulting `main` commit as `green/<full-sha>`. List recent green commits,
choose the one containing the intended manifest version and changelog, and dispatch
the publish workflow at its tag:

```sh
gh run list --workflow release-green.yml --branch main --event push --status success \
  --limit 10 --json createdAt,headSha,displayTitle
gh workflow run publish.yml --ref "green/$sha" -f package=pi-better-harness
```

Set `sha` to the full commit SHA you selected. Dispatching from `main` also
works when its commit already has a successful green run. The publish workflow
checks that run before packing and publishing the selected workspace. Once
that version is visible on npm and its provenance matches the release commit, the
workflow creates a package-scoped tag and GitHub release such as `pi-better-goal@0.1.15`.

Monitor a dispatched GitHub run with the state-based helper in a background task:

```sh
node scripts/watch-github-run.mjs --repo 1aboveio/pi-better-harness --run <run-id>
```

It emits the active steps only when provider state changes, keeps polling while
that state stays the same, and exits with an error for failed runs or unreadable
provider state. It omits terminal redraws and display clocks, so repeated status
refreshes cannot keep resetting the background task's progress clock. The normal
quiet and suspected-stall observations remain available while a phase is unchanged.
A suspected stall is an observation to inspect, not proof that CI is hung.

For an active Harness Outcome, enable **Supervisor mode** and select **CI observation recovery**
under **Supervisor scenarios** to diagnose an interrupted local Background task observing a GitHub.com run.
Pass an explicit repository and run ID through `shell: false` argv. Supported
forms are `gh run watch` or the helper above through `bg_task_spawn`, and
`gh run view --json` through `bg_task_watch`. The daemon checks that the
original attempt is still active (attempt 1 unless the watch pins `--attempt`).
It does not dispatch or rerun a build. Only the original owner receives the
suggestion to resume observation. Use `supervisor_consult` with the local
watcher's Background task ID to request the same diagnosis explicitly.

Confirm that package is visible:

```sh
npm view pi-better-goal version --registry=https://registry.npmjs.org/
```

The explicit registry flag matters on machines whose npm registry is configured
to a mirror.

Smoke-test the released package's install path:

```sh
pi install npm:pi-better-goal
```

Pi's package gallery discovers npm packages tagged with the `pi-package` keyword.
After npm publish, every independently published package carrying that keyword
is eligible to appear there.

The publish workflow creates the package-scoped Git tag and GitHub release after
npm verification succeeds.

### Post-merge qualification dry run

`release-qualification.yml` runs separately from green marking and publishing.
Each protected `main` push submits its exact merge SHA. GitHub keeps one
automatic run active and one pending. A newer pending request replaces the
previous pending request, and the active run can finish. If A is active when
B and C arrive in order, B can be replaced without ever producing a report.

To exercise a missed SHA, use **Release qualification dry run** in GitHub
Actions, select the protected `main` branch, and enter the full merge SHA as
`candidate_sha`. GitHub requires repository write access to dispatch. This
run has its own concurrency group. If `main` is at C and you enter B, the
workflow code comes from C and the candidate checkout comes from B. The
selector requires one original PR merged at B into this repository's `main`,
B's membership in current main history, and successful results from the active
main ruleset on that PR's head before merge. It checks pinned app IDs and the
originating PR run for GitHub Actions checks.

Find the result in `qualification-synthetic-<candidate-sha>-<run-id>-<attempt>`
for up to seven days. It records both revisions, the PR and check IDs, and
the run and attempt. Every report has `evidenceKind: synthetic` and
`releaseAuthorization: false`. The green marker and publisher use their
existing release rules. For a rerun, use **Re-run all jobs** so selection and
workload both bind to the new attempt. A job-only rerun that receives a request
from a previous attempt fails. To repeat an automatic request that was replaced,
dispatch its full SHA from protected `main`.

Replay offline from the repository root with Node and Git:

```sh
node --test scripts/release-qualification.test.mjs
actionlint .github/workflows/release-qualification.yml
```

The replay models GitHub's pending slot and uses the actual selection code
with offline API fixtures. It exercises the workload command against real Git
checkouts for A, B and C, including B selected from C and a failed C checkout.

The installed suite can attach after the `select` job using its `candidate_sha`
and JSON `request` outputs. Keep the trusted workflow checkout and candidate
checkout separate and verify both revisions before installation. Carry the
request's candidate, PR, check, workflow, run and attempt identity into the
versioned suite report alongside the real policy revision, manifest, measured
cases, and candidate and dependency digests. The dry run records its synthetic
manifest and request digests and the Git tree ID. Production marking and
publication switch together after the installed suite and report validation
are available. The release gate must obtain the authorized workflow run and
attempt from GitHub and verify the report against that identity. [ADR 0042](adr/0042-post-merge-runtime-qualification.md)

### Publishing a package for the first time

`publish.yml` authenticates with npm trusted publishing (OIDC) and holds no npm
token. npm accepts an OIDC publish only for a package that already has a trusted
publisher configured, so **the workflow cannot publish a package name that has
never been published**. Dispatching it for a new package fails with:

```text
npm error code E404
npm error 404 Not Found - PUT https://registry.npmjs.org/<package>
```

That 404 means "no permission", not "npm is down" — and it looks identical
whether the package is missing or merely unconfigured.

A new package therefore needs two one-time steps, both requiring your npm
credentials and 2FA:

```sh
# 1. Publish once by hand, so the package exists.
npm login --registry=https://registry.npmjs.org/
npm whoami --registry=https://registry.npmjs.org/     # must print your username
npm publish -w packages/<package> --registry=https://registry.npmjs.org/

# 2. Hand the package to CI.
npm trust github <package> \
  --repo 1aboveio/pi-better-harness \
  --file publish.yml \
  --env npm-publish \
  --allow-publish \
  --registry=https://registry.npmjs.org/
```

The `npm trust` command and permission flags require npm 11.15.0 or newer.

Pass `--registry` on every one of these. This repository's contributors commonly
have `registry=https://registry.npmmirror.com/` in `~/.npmrc`, and a bare
`npm login` then authenticates against the mirror while `npm publish` targets
npmjs.org — which fails with the same misleading 404.

Check the result with `npm trust list <package>`, comparing against a package
that already publishes from CI.

After that, dispatch `publish.yml` normally for every subsequent version.

**The hand-published version carries no provenance.** npm generates provenance
attestations during an OIDC publish, so a manual one has none:

```sh
curl -s -o /dev/null -w '%{http_code}\n' \
  https://registry.npmjs.org/-/npm/v1/attestations/<package>@<version>
# 200 = CI-published, 404 = no attestation
```

The workflow's `Verify existing package provenance` step refuses to tag or
release a version whose attestation does not tie back to the CI commit, so a
hand-published version gets no Git tag and no GitHub release. That guard is
deliberate. The fix is to release a follow-up patch version through CI and
deprecate the unattested one — not to relax the check.

### npm version skew between CI and publish

`publish.yml` pins Node 24.14.1 and npm 11.19.0.
The Node pin matches the managed-runtime tests; the npm pin supports trusted
publishing without depending on a changing `npm@latest`. CI checks Pi startup
and the Harness installer on Node 22.19.0. The full host compatibility suites
use the latest Node 22 patch release.

When updating either pin, verify the release workflow as well as ordinary CI.
The lanes have historically used different npm majors, and a change in npm's
output can pass CI and still break a release.

This has happened once: npm 12 changed `npm pack --json` from an array of packed
results to an object keyed by package name, which broke four pack assertions that
`ci` never exercised. Use `selectPackedResult` or `packedResults` in
`scripts/npm-pack-result.mjs` to read both output shapes.
