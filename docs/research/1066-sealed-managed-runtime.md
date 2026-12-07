# #1066 evidence for a sealed Windows managed runtime

**No-Go for changing code-ancestor ACL admission with A, B, C1 or C2 today. Go for a C1 proof of concept under the current strict policy.** B's minimal hook leaves two externally influenced resolution APIs observable on the pinned Node. C1 is the smaller recurring download when the verified Node pin is already cached and removes host-side npm from staging. C2 is worth qualifying if a single offline package has material deployment value. The C artifacts below measure preassembly, and neither has demonstrated a sealed runtime. Product Manager owns the delivery decision. [Issue #1066](https://github.com/1aboveio/pi-better-harness/issues/1066)

## Evidence boundaries and trust

- **NTFS.** The reported `0x4` grants directory creation. The delta from `0x1200a9` to `0x1201bf` is `0x116`, covering create-file, create-subdirectory, write extended attributes and write attributes on a directory. The code-ancestor mask excludes these because Node can consult ancestor metadata and `node_modules`. Effective access still depends on the entire chain, inheritance, the owner and the particular access token. Protect each selected child and its contents, including credentials and state. Validate deletion and replacement rights, `WRITE_DAC`, `WRITE_OWNER`, reparse handling and validation-to-use races separately from resolution. These tests concern another ordinary local principal. Machine administrators, the running user, OS application control, and explicitly authorized extensions and tasks have separate trust assumptions. [Microsoft file rights](https://learn.microsoft.com/en-us/windows/win32/fileio/file-access-rights-constants) · [Windows reparse points](https://learn.microsoft.com/en-us/windows/win32/fileio/reparse-points) · [ADR 0034](../adr/0034-windows-managed-runtime-directory.md) · [Mask definition](https://github.com/1aboveio/pi-better-harness/blob/989ac98b5088f94aa0feb589d90bee9863df1cd6/packages/pi-better-server/src/runtime/windows-directory.ts#L70)
- **Distribution and staging.** The checkout pins Node `24.14.1`, Pi SDK `1.7.0`, and Windows Koffi `3.4.0`. Node archive and executable checksums identify those inputs. `npm ci --ignore-scripts` freezes installation to the lock and suppresses lifecycle scripts. The installer still executes npm and separately verifies SDK and Server imports. An inventory can identify a changed tree only when the expected inventory and the paths used during verification and launch are trusted. A prepared closure moves npm to the release builder and needs a release-pinned manifest, including native resources and executable identity, protected atomic publication, and revalidation of selected cache and rollback artifacts. [Node pins](https://github.com/1aboveio/pi-better-harness/blob/989ac98b5088f94aa0feb589d90bee9863df1cd6/packages/pi-better-server/scripts/private-runtime/format.ts#L5) · [SDK pins](https://github.com/1aboveio/pi-better-harness/blob/989ac98b5088f94aa0feb589d90bee9863df1cd6/packages/pi-better-server/scripts/private-runtime/package.json) · [Installer reference supplied by the issue](https://github.com/1aboveio/pi-better-harness/blob/989ac98b5088f94aa0feb589d90bee9863df1cd6/packages/pi-better-server/scripts/private-runtime/installer.ts) · [npm ci](https://docs.npmjs.com/cli/v11/commands/npm-ci)
- **JavaScript.** `--no-global-search-paths` disables global paths such as `NODE_PATH`. The ordinary ancestor walk still occurs. A load hook or a check of the final resolved URL occurs after default resolution can consult metadata (`type`, `main`, `exports`, `imports`, self-reference). A fixed map can short-circuit supported lookups before this walk. It must preserve conditions and module formats, address both resolution-only APIs below, and account for preloads, explicit `.mjs`/`.cjs` boundaries and package scopes, dynamic loading, JSON and TS, generated entrypoints, and in-memory and disk compile caches. Node documents that `findPackageJSON()` uses the default resolver and that synchronous hooks registered programmatically are thread-local. Flag-based preloads can carry into worker threads via `execArgv`; each trusted subprocess still needs its own verified executable, entrypoint, options, environment and CWD. [Pinned Node module API](https://nodejs.org/dist/v24.14.1/docs/api/module.html) · [CLI](https://nodejs.org/dist/v24.14.1/docs/api/cli.html) · [CommonJS](https://nodejs.org/dist/v24.14.1/docs/api/modules.html) · [Packages](https://nodejs.org/dist/v24.14.1/docs/api/packages.html) · [Worker threads](https://nodejs.org/dist/v24.14.1/docs/api/worker_threads.html) · [Child processes](https://nodejs.org/dist/v24.14.1/docs/api/child_process.html)
- **Native code.** Windows loads the executable's native dependencies before JS bootstrap. The pinned Node source calls libuv for addons, and the Windows implementation uses `LoadLibraryExW` with `LOAD_WITH_ALTERED_SEARCH_PATH`. A full addon path still allows dependent DLLs to be searched by module name. Microsoft documents that the altered search can include CWD and PATH. Koffi's own dynamic library calls also require independent evidence. Trace loaded image paths and relevant failed lookups for actual signed/pinned artifacts on Windows. Static import tables are a starting point. [Pinned Node native binding](https://github.com/nodejs/node/blob/v24.14.1/src/node_binding.cc#L378) · [Pinned libuv](https://github.com/nodejs/node/blob/v24.14.1/deps/uv/src/win/dl.c) · [Microsoft DLL search order](https://learn.microsoft.com/en-us/windows/win32/dlls/dynamic-link-library-search-order)
- **Codex precedent.** The Windows installer selects a platform archive, verifies a SHA-256 digest, and checks for the executable and packaged helpers. Daemon bootstrap can copy a complete package or reuse a dedicated installation. Eligible implicit local-daemon attachment can fall back to an embedded backend. The Rust package offers a distribution precedent. The corporate ACL and Node addon questions remain open. Node 24.14.1 SEA embeds a CommonJS script and its documented addon path writes a native asset to disk before `dlopen()`. SEA adds a separate signing and qualification question with no demonstrated advantage for this spike. [Codex Windows installer](https://github.com/openai/codex/blob/2fd2a392ed1b78ed4e812b60ae1179c865b8a9f0/scripts/install/install.ps1) · [Codex daemon](https://github.com/openai/codex/blob/2fd2a392ed1b78ed4e812b60ae1179c865b8a9f0/codex-rs/app-server-daemon/README.md) · [Codex TUI](https://github.com/openai/codex/blob/2fd2a392ed1b78ed4e812b60ae1179c865b8a9f0/codex-rs/tui/src/lib.rs) · [Pinned Node SEA](https://nodejs.org/dist/v24.14.1/docs/api/single-executable-applications.html)

### Benign resolution result

Pinned macOS arm64 Node. Both locations held only researcher-created JSON markers. `exports` addressed the ancestor marker, and a local `imports` alias addressed the inside marker. The same fresh process exercised each mode with `--no-global-search-paths`.

| Mode | `require.resolve` from `createRequire` | `import.meta.resolve` | `findPackageJSON` | CJS `require` / ESM `import()` of outside data | Inside alias and builtin |
| --- | --- | --- | --- | --- | --- |
| Stock resolver | `marker.json` | `marker.json` | `package.json` | Both returned marker | Pass |
| Load hook | `marker.json` | `marker.json` | `package.json` | Both rejected | Pass |
| Resolve hook with one fixed mapping | `marker.json` | Rejected | `package.json` | Both rejected | Pass |

The initial assertion that the resolve hook would also reject `require.resolve()` failed. The observed distinction agrees with the pinned CJS helper, which calls `_resolveFilename` directly for `.resolve()`. A closed graph could exclude or replace these call sites, but the tested hook does not enforce that. The experiment establishes resolver behavior for literal JSON and a builtin. Static ESM, ordinary CJS script entry, TS, package-scope reads before registration, cache behavior, worker inheritance and real application launch remain unqualified. [Pinned CJS helper](https://github.com/nodejs/node/blob/v24.14.1/lib/internal/modules/helpers.js#L161) · [Pinned CJS hook dispatch](https://github.com/nodejs/node/blob/v24.14.1/lib/internal/modules/cjs/loader.js#L1110)

## Canonical lifecycle inventory

This inventory follows the current Windows managed-runtime implementation from the installed client through each trusted launch boundary. The paths are canonical source locations or, where indicated, the generated modules that the staged runtime uses. These are source observations. The Windows lane below exercises selected paths under A's strict policy. B, C1 and C2 are unqualified at every lifecycle boundary.

| Trusted phase | Current path and inputs | Qualification status |
| --- | --- | --- |
| Installed client and artifact selection | `ensureRuntimeInBackground` starts `startup-worker.mjs` with the client module URL and explicit `execArgv`. `ensureRuntime` resolves the installed Server package with `createRequire().resolve()`, reads the client platform record and Server source/build archives, decodes and checks identity. It queries the registered owner before staging on an absent socket. The Pi host and installed client are trusted inputs outside the staged release. [Client](../../packages/pi-better-server/src/runtime/client.ts#L68) · [Startup worker](../../packages/pi-better-server/src/runtime/startup-worker.mjs) · [Artifact format](../../packages/pi-better-server/src/startup/artifact.ts#L66) | Historical packaging and live-owner controls. Installed-client resolution is outside the JSON probe. |
| Initial stage and cache reuse | `stageLocalRuntime` checks the cache, creates private scratch, verifies the payload, writes the installer and format modules, and either extracts the checked distribution with System32 `tar.exe` or copies the checked cached executable. It hashes Node before starting the scratch installer with a stage-local CWD, Node-only PATH and explicit environment. The cache selection and OS extractor precede any candidate JS loader. [Local staging](../../packages/pi-better-server/src/startup/stage-local.ts#L129) | Historical strict cold stage, concurrent offline reuse, cancellation and junction refusal. No changed-ancestor proof. |
| npm, SDK verification and publication | The installer validates the payload and Node/platform, serializes per build, and runs pinned npm with the copied lock and configuration in isolated scratch. It then uses a separate Node process to check SDK version and import Server with the candidate as CWD. Publication records file hashes and renames the prepared release; reuse validates inventory and payload files. Verification runs application imports before the release is published. [Private installer](../../packages/pi-better-server/scripts/private-runtime/installer.ts#L135) | Historical strict staging and cache tamper checks, plus macOS SDK/Server import. Neither B's installer boundary nor C's preassembly publication is qualified. |
| Server bootstrap and guardian | Cold `ensureRuntime` launches the staged `node` and `src/cli.ts` with service-state CWD and inherited environment minus `NODE_OPTIONS` and activation/rollback variables. The CLI checks the transport and startup admission, then enters the guardian. The guardian launches the guarded CLI and handles restart; the server can rebind a missing guardian. Guardian subprocess calls carry `process.execArgv`. The guarded CLI imports `server.ts`; the daemon independently checks state and claims the service owner. [Client launch](../../packages/pi-better-server/src/runtime/client.ts#L183) · [CLI](../../packages/pi-better-server/src/cli.ts#L73) · [Guardian](../../packages/pi-better-server/src/runtime/guardian.ts) · [Daemon](../../packages/pi-better-server/src/server.ts) | Historical installed service smoke. The new image probe observes one staged process, with no guardian or restart claim. |
| Activation, upgrade and rollback | The installed entry runs staged `cli.ts activate`. The CLI reads the runtime manifest and the activation coordinator invokes `cli.ts activation-worker` as a separate process. Candidate launch selects the request's Node and entrypoint, inherits environment with activation variables rewritten, and uses the service-state CWD. Registration changes and pre-adoption rollback are governed by owner identity, durable journals and rollback permits. The legacy `ensureDaemon` path also has a separate launch. [Installed activation](../../packages/pi-better-server/src/startup/install-local.ts) · [Activation](../../packages/pi-better-server/src/startup/activation.ts#L225) · [Startup admission](../../packages/pi-better-server/src/startup/admission.ts#L45) · [Legacy ensure](../../packages/pi-better-server/src/startup/ensure.ts#L67) | Candidate launch, upgrade and rollback are unqualified. Each transition needs its own resolver and image evidence. |
| Detached background runner | The supervisor spawns the emitted `generated/runner.mjs` via the current Node by default, using the task CWD and inherited environment plus launch overrides. The runner is trusted code even in the task CWD. Its Windows ownership path loads Koffi and can start a Node job wrapper before the authorized task executable. [Invocation](../../packages/pi-better-server/src/runtime/domain/background-service/supervisor/invocation.ts) · [Spawn](../../packages/pi-better-server/src/runtime/domain/background-service/supervisor/supervisor.ts#L307) · [Runner](../../packages/pi-better-server/src/runtime/domain/background-service/supervisor/runner.ts#L290) | Generated closure, task CWD and wrapper entrypoints need candidate qualification. |
| Managed subagent and SDK | Server `subagent-launch.ts` imports the generated launch host. The host supplies `process.execPath` and the emitted `managed-worker.mjs`. `spawn.domain.mjs` starts the worker with its selected environment and CWD. `managed-launch-bootstrap.mjs` fences the attempt using the journal, lease and preflight/policy digests before SDK task code. `managed-worker.mjs` calls `import.meta.resolve()` for the SDK and imports the sibling CLI `main.js`, including the trusted preflight extension factory. [Server entry](../../packages/pi-better-server/src/runtime/subagent-launch.ts) · [Launch host](../../packages/pi-better-server/src/runtime/domain/subagents/managed-launch-host.domain.mjs#L384) · [Spawn](../../packages/pi-better-server/src/runtime/domain/subagents/spawn.domain.mjs#L50) · [Worker](../../packages/pi-better-server/src/runtime/domain/subagents/managed-worker.mjs) · [Bootstrap](../../packages/pi-better-server/src/runtime/domain/subagents/managed-launch-bootstrap.mjs) | The historical Windows worker-tree fixture exercises `child-runtime.mjs` and process identity. It does not qualify the managed SDK launch or recovery. |
| Worker threads and remaining child launches | The client startup worker loads a module URL from `workerData`. The daemon query worker uses `execArgv: []` on initial start and on replacement. Managed launch host cleanup/failure threads and the subagent workspace-preparation thread also have explicit argument arrays. An entrypoint-local hook does not cover these threads. The detached runner and managed subagent have their own subprocess argument construction. [Startup worker](../../packages/pi-better-server/src/runtime/startup-worker.mjs) · [Query worker and recovery](../../packages/pi-better-server/src/runtime/query-executor.ts#L139) · [Cleanup and failure workers](../../packages/pi-better-server/src/runtime/domain/subagents/managed-launch-host.domain.mjs#L349) · [Workspace preparation](../../packages/pi-better-server/src/runtime/domain/subagents/index.domain.mjs#L2068) | Candidate thread startup and restart, and preload/option propagation on each child, are untested. |

The staged SDK, generated internal extensions and task-launch wrappers are part of the trusted closure. Hosted sessions use `DefaultResourceLoader` with session CWD, agent directory and settings, and managed subagents can receive authorized `--extension` paths. Task executable, task CWD, workspace resources and operator-selected extensions follow their existing admission and permission model. A release manifest can establish provenance for trusted runtime code. It cannot establish the trustworthiness of arbitrary operator code once admitted. [Hosted session loader](../../packages/pi-better-server/src/registry.ts#L399) · [Subagent extension arguments](../../packages/pi-better-server/src/runtime/domain/subagents/index.domain.mjs#L3399)

## Candidate comparison

| Option | Cold stage and offline implications | Upgrade and maintenance implications | Evidence decision |
| --- | --- | --- | --- |
| A | Current source, pinned Node distribution and lockfile install. A fresh install needs Node and registry artifacts or a complete verified offline supply. | Current supply chain and rollback. Use as the strict-policy control. | Historical synthetic profile refusal on Windows. |
| B | Same layout, downloads and install phases as A, plus a bootstrap or resolution map. Staging and launch each need protection. | A fixed map must follow changes in dependency conditions, dynamic paths, API usage and all launch entrypoints. Runtime path checks add work per resolution and should be measured on cold graph load and cached reuse. | Minimal hook fails the tested resolution boundary. An explicit map integrated at all relevant call sites is still unproven. |
| C1 | Verified, platform-specific preassembled Server closure plus separately pinned Node. Offline staging requires both inputs available. | Content-addressed Node reuse avoids sending the same executable on each Server upgrade. Rebuild the closure on SDK or dependency fixes. Verify both pins before selection and retain the pair for rollback. | Best next PoC. Verify native resource and JS closure before expanding scope. |
| C2 | One platform artifact includes the same closure and pinned Node executable. | One acquisition simplifies offline transfer, but each changed package contains Node again unless transport provides deduplication. Requalify each platform's artifact on Node or dependency fixes. | Useful distribution comparison. Test bootstrap, native policy and rollback before treating it as deployable. |

Use the existing release and provenance flow for any later packaging experiment. Keep platform downloads outside the main Harness tarball. Repeat clean builds and normalize archive ordering and metadata for reproducibility. Record payload hashes and preserve license notices. Actual proxy behavior, offline provisioning, update/rollback and repeatable build hashes remain open. [Release workflow](../../.github/workflows/publish.yml) · [Release guide](../development-and-release.md) · [Performance ADR](../adr/0032-runtime-performance-design.md)

### Measured footprint and timing

Host was macOS 15.6.1 arm64 on APFS, with verified Node 24.14.1, bundled npm 11.11.0, and BSD tar 3.5.3. All Node archive and executable pairs were checked against the repository pins. Cross-target npm `--os`/`--cpu` selects dependencies for measurement. It still does not produce native Windows launch evidence or exact NTFS allocation, and the Windows tree uses Unix npm bin links in this probe. Size data and timings are reproducible using the commands below. [Node download checksums](https://nodejs.org/dist/v24.14.1/SHASUMS256.txt)

The published [Harness 0.68.4](https://www.npmjs.com/package/pi-better-harness/v/0.68.4) tarball is 1,680,631 bytes compressed and 7,061,502 bytes unpacked. [Server 0.11.13](https://www.npmjs.com/package/pi-better-server/v/0.11.13) is 7,066,014 and 16,499,400 bytes respectively. Server contains a 4,334,967-byte shared `source.gz` and five platform build records of 304–306 bytes. `source.gz` SHA-256 is `87cb4c24b64a0a719ae85408703f9d2f9ad7980fc8115217fe55dabbd1d7c3e0`. Its 849 decoded files total 11,897,633 bytes, and its embedded runtime lock SHA-256 matches the checkout (`a73c77db3b9069efbd71e39eeae0decd0f413f5578556a0297e458f31454a586`). A separate platform artifact adds no platform payload bytes to the main Harness tarball in this model. Final manifest or client changes have no measured size.

All sizes below are decimal MB. A/B transfer excludes the base npm packages and uses the observed npm content-cache bytes as a proxy. C1 cold includes the separately acquired upstream Node archive.

| Target | Node archive | npm content blobs | A/B cold proxy | C1 with Node cached | C1 cold total | C2 one archive |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| darwin-arm64 | 51.19 | 26.87 | 78.07 | 34.05 | 85.24 | 72.44 |
| darwin-x64 | 52.37 | 26.87 | 79.25 | 34.03 | 86.40 | 73.63 |
| linux-arm64 | 56.10 | 26.85 | 82.95 | 34.02 | 90.12 | 77.34 |
| linux-x64 | 56.32 | 26.85 | 83.17 | 34.01 | 90.33 | 77.61 |
| win32-x64 | 36.36 | 27.29 | 63.65 | 34.48 | 70.84 | 68.64 |

| Target | Node distro / executable, logical MB | Staged dependencies, logical MB / allocated KiB | npm cache, allocated KiB | A/B `npm ci` / C1 extract / C2 extract, seconds |
| --- | ---: | ---: | ---: | ---: |
| darwin-arm64 | 190.08 / 119.17 | 125.15 / 168,732 | 27,068 | 16.65 / 7.16 / 8.40 |
| darwin-x64 | 192.41 / 121.49 | 125.15 / 169,680 | 29,828 | 13.69 / 5.88 / 6.84 |
| linux-arm64 | 190.79 / 119.88 | 124.97 / 169,588 | 29,252 | 28.06 / 5.82 / 6.77 |
| linux-x64 | 193.42 / 122.50 | 124.97 / 169,188 | 29,732 | 20.78 / 5.81 / 7.25 |
| win32-x64 | 103.28 / 91.43 | 126.28 / 171,516 | 29,768 | 12.58 / 5.43 / 6.27 |

`npm ci` used an empty per-target cache. The first batch timed out during the Windows-target run, and a fresh Windows-target retry completed the row. C2 extraction overlaid the C1 tree. These are local trial durations for isolated stages, with C2 verification, ACL checks and service startup still to measure. The Windows-target components are approximately 246 MB logical for A/B (full Node distro, dependencies, decoded source and one retained source/build payload) and 230 MB for a C2 executable-only layout (with decoded source and without a retained archive). Those are component sums. Final installed and peak staging totals depend on manifest, cache retention, rollback and native file-system layout.

The C1 archive contains the source/build records and preassembled dependency tree. C2 adds only the official Node executable and license. Both retain the full locked dependency tree, including Pi TUI prebuilds for multiple platforms. npm cache content bytes exclude headers, metadata, retries and possible repeated transfers. With the same Node pin, a Windows-target C1 update transfers 34.48 MB, versus 68.64 MB for the tested C2 layout. A cold C2 copy is 2.20 MB smaller than C1 with the full upstream Node ZIP. The C2 size advantage on a cold cache comes from excluding the npm distribution and other files that ship with upstream Node. A separately pinned executable-only C1 asset could narrow this cold-start difference. Its format and compatibility still need verification. Add the actual base npm package transfer separately for a full installation comparison.

On darwin arm64, five SDK import processes took 3.65 seconds on the first run and 0.34–0.39 seconds on the next four. On the extracted C measurement layout, SDK import took 0.35–0.36 seconds for the four repeated C1-style runs with the separate Node binary, and 0.32–0.36 seconds for the four repeated C2-style runs with the included binary. First observations there were 0.69 and 1.61 seconds respectively. Both used the same prepared tree and binary contents. The incumbent import check (`SDK.VERSION` plus `src/server.ts`) passed against decoded published source in that tree at 0.70, 0.43 and 0.41 seconds. These observations measure process/import time on a shared host. End-to-end cold download, offline staging and native warm Server readiness remain unmeasured. There is no integrated B, C1 or C2 runtime performance result.

## Native Windows verification

The [existing `windows-corporate` run](https://github.com/1aboveio/pi-better-harness/actions/runs/47572889417) completed on Windows Server 2025 x64 at `65d207bcf8dfe875ab7f22d38e2ef4af65e63533`. The installed-package lane ran under a disposable ordinary account and logged an inheritable `0x1201bf` on the synthetic profile fixture before and after the run. Doctor and Managed showed strict-policy refusal, Auto used Direct, and the separate packaged staging/concurrent-reuse/IPC step passed. The hosted workflow's launcher uses Node 22 and the artifact pin is Node 24.14.1. The disposable NTFS volume in that fixture has trusted full-control grants and provides a strict-compatible positive control. It does not exercise the isolated untrusted `0x4` volume-root case. [Workflow](../../.github/workflows/ci.yml#L25) · [Fixture](../../scripts/verify-windows-runtime-user.ps1#L58)

The opt-in `windows-corporate` job now enables `-SealedRuntimeProbe` on its existing packaged staging step. The verifier checks that its account is an ordinary user and verifies the staged executable digest. It then runs the three JSON modes in separate pinned Node processes. In a separate probe process it uses the staged Windows binding for a read-only process creation-time query, checks Koffi package metadata, and reports the actual Node, Koffi, `kernel32`, `advapi32` and `ntdll` image paths. Node's report implementation enumerates loaded Windows modules with `EnumProcessModules` and `GetModuleFileNameW`. The log is a point-in-time snapshot of selected loaded images. DLL lookup history, bootstrap image closure and other native call sites still need qualification. [Corporate CI step](../../.github/workflows/ci.yml#L70) · [Ordinary-user verifier](../../scripts/verify-windows-managed-artifact.mjs) · [Node Windows image enumeration](https://github.com/nodejs/node/blob/v24.14.1/src/debug_utils.cc#L470)

The [native rerun](https://github.com/1aboveio/pi-better-harness/actions/runs/47615340571) passed at `5b1f8293ad80b4440c311bc2c867f50556c8867f`. The ordinary-account verifier observed both hooks block the external JSON load and permit the internal one. The `load-only` hook still returned external paths from ESM and CommonJS resolution and metadata lookup. The `resolve-allowlist` hook blocked ESM resolution, while CommonJS resolution and metadata lookup still returned external paths. The staged Node 24.14.1 and Koffi 3.4.0 images matched the selected release. The three observed Windows DLLs matched System32. The same job passed packaged staging, concurrent offline reuse, junction and cache integrity checks, and denied a distinct peer account access to both tested pipe directions. These results apply to the incumbent strict layout and the separate JSON probe. [Job log](https://github.com/1aboveio/pi-better-harness/actions/runs/47615340571/job/145974092841)

To repeat the test, dispatch the opt-in workflow on a remote research ref. The `windows_corporate_baseline` switch selects the old #1044 revision.

```bash
gh workflow view ci.yml --repo 1aboveio/pi-better-harness
gh run view 47615340571 --repo 1aboveio/pi-better-harness --json jobs,headSha,headBranch
gh run view 47615340571 --repo 1aboveio/pi-better-harness --log
gh workflow run ci.yml --repo 1aboveio/pi-better-harness --ref "$RESEARCH_REF" \
  -f windows_corporate=true -f windows_corporate_baseline=false
```

| Required evidence | Status and follow-up |
| --- | --- |
| Current strict-policy control and safe fixed NTFS volume | Native passes on the historical baseline and research ref above. Repeat when testing an integrated candidate. Capture runner image, OS build, file system, Node archive/executable digests and effective user/token. |
| Protected child below corporate OI/CI `0x1201bf` and fixed-volume-root `0x4` | Corporate strict refusal observed. Both candidate positive cases and exact `0x4` strict refusal remain untested. Reuse the isolated VHDX and ordinary account, with distinct peer identity and production policy unchanged. Capture redacted SDDL and effective rights before and after. |
| Negative ACL and integrity controls | Require evidence for untrusted modify, delete or replace rights, owner/DACL changes, unsafe inheritance, reparse/substitution, stale or tampered state/code and concurrent publication. Use only disposable fixture paths and deterministic data. |
| Resolver, package metadata and native images | JSON probe results match on macOS and Windows. The pinned Windows probe verified five selected image paths. Candidate preloads, static and TS loading, package scopes, cache handling and the rest of the native load graph remain untested. Capture image loads and relevant failed lookups with a native trace such as [Microsoft Process Monitor](https://learn.microsoft.com/en-us/sysinternals/downloads/procmon). |
| Trusted runtime lifecycle and compatibility | Use the inventory above to qualify install, cold and cached launch, activation and rollback, guardian restart, detached runners, managed subagents and replacement threads. Capture a deterministic provider/worker run on the reviewed candidate. |

A native Windows Server run can qualify fixture behavior on that build. Corporate Windows 11 application control, endpoint controls and proxies remain separately unverified. Reopen the ACL admission question only after both target cases and adverse controls pass for the full trusted lifecycle on Windows x64 under the ordinary account. Preserve the runtime identity and owner fencing throughout upgrade and rollback. Coordinate follow-up with the Runtime Doctor and candidate-selection owners from #1049 and #1045. [Issue acceptance criteria](https://github.com/1aboveio/pi-better-harness/issues/1066)

## C1 experiment on both reported ACLs

**No-Go for admitting these cache paths with the tested C1 design.** The artifact verifies and preassembles the Server tree, while the pinned Node resolver can still read data from its ancestors. Keep the production ACL policy. The result applies to this layout and bootstrap, and leaves a different, demonstrably closed loader design open for future evaluation.

The [native Windows run](https://github.com/1aboveio/pi-better-harness/actions/runs/47656067837/job/146102635748) passed on Windows Server 2025 x64, build `10.0.26100`, at `8c0f23736dc9ca5c02797dc2cd65b8d828868215`. Two builds from the same verified runtime produced manifest SHA-256 `2ab71bd26ac533367af8f57e15614273f941933ec82a984103bf584394ac02d6`. An ordinary user verified and staged that closure in all three locations, with the same separately pinned Node `24.14.1` executable on the approved volume.

| Cache ancestry | C1 stage and import probe | Unchanged Managed control |
| --- | --- | --- |
| Strict-compatible NTFS | Staged and imported. Node resolved and read the ancestor JSON marker. | Installed tools started Managed, ran deterministic tasks and recovered results offline. |
| Fixed NTFS volume root with a live peer's non-inheriting `0x4` | Staged and imported. Node resolved and read the volume-root JSON marker. | Doctor reported the exact `0x4`, and Managed refused the configured path and exhausted the blocked alternatives. |
| Profile ancestor with inheritable `0x1201bf` and a protected child | Staged and imported. Node resolved and read the profile-ancestor JSON marker. | Managed refused the cache and Auto selected Direct. |

In every case, CommonJS and ESM resolved and read the outside JSON marker, and `findPackageJSON()` returned its outside metadata path. The in-tree and missing-package controls also behaved as expected. A separate guarded import phase observed 1,775 in-tree loads, imported Server and SDK `1.7.0`, and used the in-tree Koffi `3.4.0` for a process identity query. Snapshots matched the pinned Node, candidate Koffi, and the three expected System32 images. The TUI native image and DLL lookup history were not observed. Both exact ancestor ACEs and the protected child ACLs were unchanged. Local artifact checks also refused a changed manifest, changed files, extra entries and links.

The fixture created the benign marker. It did not demonstrate a peer supplying a dependency to a real Managed launch. The experiment imported a verified C1 tree and exercised the existing Managed lifecycle separately with the incumbent artifact. C1 Managed launch, Guardian restart, workers, activation and rollback remain unqualified. A successor design must close ancestor lookup before a lifecycle pass can support any change in cache admission.

## Does a closed loader require a preassembled release?

C1 becomes optional if the current installer (A) can assemble the release in a trusted location available to the ordinary user, and a verified bootstrap closes module, metadata and native loading before the installed tree runs. A currently runs the pinned installer, npm and the SDK/Server import check under the selected cache ancestry. Changing the runtime loader alone leaves that earlier boundary in place. Separate the trusted assembly location from the destination in any A experiment, verify the destination copy against the assembly inventory, and retain the existing destination-local publication and rollback checks. C1 moves npm off the host and uses the same destination verification and launch requirements. [Local staging](../../packages/pi-better-server/src/startup/stage-local.ts#L129) · [Pinned installer](../../packages/pi-better-server/scripts/private-runtime/installer.ts#L145)

The [loader comparison](../../scripts/experiments/loader-boundary-comparison.mjs) ran against inert JSON packages on macOS arm64 and on [native Windows x64 as an ordinary user](https://github.com/1aboveio/pi-better-harness/actions/runs/47669035526/job/146143594634), using Node `24.14.1`. The Windows revision was `e89afaff33f76e1c37b13a109e709367ada0bc07`. All modes disabled global module search, and the in-tree package loaded through CommonJS and ESM in each mode.

| Mode | External JSON via CommonJS and ESM | External `require.resolve()` | External `findPackageJSON()` | Direct `fs` read of external JSON |
| --- | --- | --- | --- | --- |
| Stock | Loaded | Returned path | Returned path | Read |
| `--permission` with read access only to the fixture tree | Denied | Denied | Returned path | Denied |
| Targeted synchronous resolver map for the two fixture names | Denied | Returned path | Returned path | Read |

The metadata column records a returned path. It does not establish that an actual Managed worker consumed that metadata. Neither tested mechanism qualifies as a complete loader boundary. The comparison used a disposable temporary tree, and the same Windows job separately reran the exact-ACL C1 staging and strict-policy controls. It did not run the new constraints throughout Managed or validate trusted scratch availability on the affected machines.

For the next experiment, qualify a trusted bootstrap on the three existing ACL fixtures. Require the outside package and metadata controls to pass before testing the full Managed lifecycle. If local trusted assembly is also available without IT changes, keep A as the simpler distribution. If local npm assembly is the remaining blocker, use C1 for the same verified launch contract. Keep current admission until the destination, native loading and lifecycle checks pass.

## Trusted bootstrap integration checks

The [native Windows job](https://github.com/1aboveio/pi-better-harness/actions/runs/47676555164/job/146167594903) passed at `693f620e672b5bc22e05f5497d5ab56a4149c60c` on pinned Node `24.14.1` as an ordinary user. It ran [the probe](../../scripts/experiments/trusted-bootstrap-probe.mjs) twice in each layout: the strict-compatible NTFS control, the fixed volume root with `0x4`, and the protected child below the inheritable `0x1201bf` profile ancestor.

In all three pairs, changing only the synthetic ancestor package's `exports` from `./marker.json` to `./package.json` changed the path selected by CommonJS, ESM and the explicit JSON consumer of the path returned by `findPackageJSON()`. The test application using one verified absolute input refused the unlisted paths and returned identical data before and after the change. Its input SHA-256 was `6be6ac8d1d998114f7374378c312bf1732006d45c08d5655ef48045929c95849` in all six observations. The fixture confirmed both ancestor ACEs and the tested child ACLs were unchanged. The incumbent Managed control still refused `0x4`, and offline recovery passed on the approved cache.

This qualifies the single-input graph with a fixture-protected first script and pinned Node. It does not establish whole-process isolation, absence of pre-entry file lookups, DLL search isolation or a Managed launch on either affected layout. The changed data selection occurred only in the inert control, with no external executable code. Production admission remains unchanged.

The current Managed graph needs separate integration work before a bootstrap can cover it. The startup worker, query worker, and managed failure worker explicitly choose empty `execArgv` arrays. They would need explicit bootstrap entry points. Managed worker startup resolves the SDK by package name, and the Koffi fallback calls `require.resolve()` before the native load. Include those entry points when qualifying a candidate. [Startup worker](../../packages/pi-better-server/src/runtime/client.ts#L88) · [Query worker](../../packages/pi-better-server/src/runtime/query-executor.ts#L152) · [Failure worker](../../packages/pi-better-server/src/runtime/domain/subagents/managed-launch-host.domain.mjs#L572) · [SDK worker](../../packages/pi-better-server/src/runtime/domain/subagents/managed-worker.mjs#L11) · [Native binding](../../packages/pi-better-server/src/runtime/windows-native.ts#L17)

## Real Managed entry and separate code and state

The [native Windows run](https://github.com/1aboveio/pi-better-harness/actions/runs/47682238374/job/146185733581) passed at `69f330fd0715b9156e95d829be0361533dd6ce2f`. A guarded import selected the verified SDK and Koffi files in each of the three layouts, rejected the inert outside import, and reported the expected native process identity and loaded images. This guard observes module loads after it starts. It does not close earlier resolution or metadata lookups.

Under the unmodified production code-cache check, the C1 tree in the strict NTFS layout passed admission. The actual Server CLI reached readiness, proved both process owners, and recorded a clean idle stop. The `0x4` and `0x1201bf` C1 code paths were refused for their exact ancestor ACEs before the CLI was launched.

The same installed Harness completed Managed Background Tasks, Managed Subagents, and fresh-process offline result recovery with private state below each of the two target ACLs. Both tests used the approved code cache on the separate strict-compatible volume and asserted Managed execution rather than Auto fallback. Both ACEs and the tested child ACLs remained unchanged. This supports existing split placement on computers with an approved code root and leaves computers without such a root unqualified.

## System-protected placement with a signed MSIX

The first [native MSIX experiment](https://github.com/1aboveio/pi-better-harness/actions/runs/47686072195/job/146197763525) ran at `58750639` on Windows Server build `10.0.26100`. The disposable runner administrator provisioned a temporary signing certificate. The ordinary user then registered the signed package without development mode and observed a healthy deployment under `Program Files\WindowsApps`. The installed Node `24.14.1` matched the pinned SHA-256. The account could read packaged metadata and write separate user state. Windows denied modification of all three checked package files and creation of both a file and a directory in the package. The fixture removed the registration, signing trust and test account without cleanup errors.

Launching the packaged `node.exe` directly from the unpackaged PowerShell session failed with `Access is denied`. The installed package showed a conditional execute ACE bound to its package identity. This run establishes protected placement and per-user registration with preprovisioned signing trust. It does not establish deployability under enterprise device policies, execution with a package identity, or child-process and named-pipe operation. The next experiment uses a documented Windows package activation entry while keeping the direct launch refusal as a control.

The [AUMID activation experiment](https://github.com/1aboveio/pi-better-harness/actions/runs/47735308378/job/146353863816) reproduced registration and direct execution refusal at `8bc41fbe`. In the ordinary alternate-credential session (`sessionId: 2`, no input desktop reported), `CoCreateInstance(ApplicationActivationManager)` returned `0x80070005` before the fixture could invoke `ActivateApplication`. Neither the launcher nor the Node child ran. Cleanup passed. This observation leaves launch in an ordinary interactive session and command-line package activation unqualified. Do not modify COM or device policy to change this result.

The [command-line alias experiment](https://github.com/1aboveio/pi-better-harness/actions/runs/47736751930/job/146358467991) passed at `1dad70c8`. Windows registered the pretrusted signed package for the ordinary user and created the per-user execution alias. Invoking that alias started the launcher and pinned Node with the expected package identity. Node launched a child from the same installed executable and completed a native named-pipe challenge and response. Direct `node.exe` execution still returned Win32 error `5`, the COM activation control still returned `0x80070005`, and fixture cleanup passed. This qualifies the packaged command-line entry on the hosted Windows image. Full Managed startup, separate client IPC, workers, and offline recovery with state below each exact ACE remain to be exercised through this entry.

### Managed lifecycle from the signed package

The [native Managed experiment](https://github.com/1aboveio/pi-better-harness/actions/runs/47748769398/job/146396538075) passed at `071b0cffac62f3ac949a5787bf0fbc40e5ccc6d3`. A disposable ordinary account registered the pretrusted package and started the Server through its Windows execution alias. The ordinary unpackaged Pi foreground attached through the existing named pipe. The strict control, fixed NTFS root with `0x4`, and protected child under inheritable `0x1201bf` all completed a Managed background task and a Managed subagent with a deterministic loopback model. Each case stopped cleanly, restarted with a different verified owner, recovered both retained results offline, and stopped cleanly again. Offline recovery did not run the subagent again.

In all six launches, the verified daemon held the expected package identity. The fixture observed the CLI, Server, SDK and Koffi from the installed package and checked the pinned Node and selected System32 images. The inert marker resolved from the writable state directory, while the same lookup anchored to the installed code returned `MODULE_NOT_FOUND`. The existing code-cache check still refused the two affected paths for their exact masks. The configured cache stayed empty in all three runs. Fixture ACEs were unchanged and cleanup reported zero errors.

**Go for the tested Windows deployment model when signed MSIX installation is allowed.** Windows protects the installed code, ordinary users keep writable state in private children, and no approved writable code cache was used at runtime. Building the package still used trusted scratch on the release side. Enterprise signing and deployment policy, production distribution and client integration, upgrade and rollback, abrupt crash recovery, and the complete native lookup graph remain unqualified. This experiment does not support relaxing production code-cache ACL admission.

## Reproduction

From the checkout root on macOS arm64, run the footprint probe in Bash. It stages only released artifacts and the checked-in dependency lock into a fresh temporary directory. `curl`, `jq`, `rg`, `shasum`, `unzip` and BSD `tar` are required. To retry a single target after an interruption, use a fresh measurement directory and restrict the `for target` loop to that target. For Windows qualification, use the pinned Windows executable and native npm behavior.

```bash
set -euo pipefail
repo=$PWD
spike=$(mktemp -d /tmp/pi-1066.XXXXXXXX)
cd "$spike"
base=https://nodejs.org/dist/v24.14.1
curl -fsSLO "$base/SHASUMS256.txt"
asset=node-v24.14.1-darwin-arm64.tar.gz
curl -fsSLO "$base/$asset"
rg "  $asset$" SHASUMS256.txt | shasum -c -a 256
tar -xzf "$asset"
node="$spike/node-v24.14.1-darwin-arm64/bin/node"
printf '%s  %s\n' 35d4bc736bbe4161f0c074aa140ddb74586e46969bc2ad63d32c838bec4463ff "$node" | shasum -c -a 256
npm="$spike/node-v24.14.1-darwin-arm64/lib/node_modules/npm/bin/npm-cli.js"
"$node" --version
"$node" "$npm" --version
mkdir packs published-server
"$node" "$npm" pack --ignore-scripts --json --registry=https://registry.npmjs.org \
  --cache "$spike/pack-cache" --pack-destination packs \
  pi-better-server@0.11.13 pi-better-harness@0.68.4 > pack.json
jq -r '.[] | [.filename,.size,.unpackedSize,.integrity] | @tsv' pack.json
tar -xzf packs/pi-better-server-0.11.13.tgz -C published-server
src="$spike/published-server/package/runtime-artifacts"
wc -c "$src"/*.gz
format="$repo/packages/pi-better-server/scripts/private-runtime/format.ts"
for target in darwin-arm64 darwin-x64 linux-arm64 linux-x64 win32-x64; do
  dist=$("$node" --input-type=module -e 'const {nodeDistribution}=await import(process.argv[1]); console.log(JSON.stringify(nodeDistribution(process.argv[2])))' "$format" "$target")
  url=$(jq -r .url <<< "$dist")
  asset=${url##*/}
  dir=$(jq -r .directory <<< "$dist")
  exe=$(jq -r .executable <<< "$dist")
  if [ ! -f "$asset" ]; then curl -fsSLO "$url"; fi
  printf '%s  %s\n' "$(jq -r .archiveSha256 <<< "$dist")" "$asset" | shasum -c -a 256
  if [ "$target" = win32-x64 ]; then
    unzip -qo "$asset"
  elif [ "$target" != darwin-arm64 ]; then
    tar -xzf "$asset"
  fi
  printf '%s  %s\n' "$(jq -r .executableSha256 <<< "$dist")" "$exe" | shasum -c -a 256
  mkdir "closure-$target" "extract-$target"
  cp "$repo"/packages/pi-better-server/scripts/private-runtime/package{,-lock}.json "closure-$target/"
  (
    cd "closure-$target"
    : > empty.npmrc
    /usr/bin/time -p "$node" "$npm" ci --ignore-scripts --no-audit --no-fund \
      --update-notifier=false --registry=https://registry.npmjs.org --cache "$spike/cache-$target" \
      --userconfig "$PWD/empty.npmrc" --globalconfig /dev/null \
      --os="${target%-*}" --cpu="${target##*-}" --libc=glibc
  )
  /usr/bin/time -p tar -czf "C1-inputs-$target.tgz" -C "closure-$target" \
    package.json package-lock.json node_modules -C "$src" source.gz "$target.build.gz"
  /usr/bin/time -p tar -czf "C2-inputs-$target.tgz" -C "closure-$target" \
    package.json package-lock.json node_modules -C "$src" source.gz "$target.build.gz" \
    -C "$spike/$dir" "${exe#*/}" LICENSE
  wc -c "$asset" "$exe" "C1-inputs-$target.tgz" "C2-inputs-$target.tgz"
  du -sk "$dir" "closure-$target/node_modules" "cache-$target"
  for tree in "$dir" "closure-$target/node_modules" "cache-$target/_cacache/content-v2"; do
    find "$tree" -type f -exec stat -f '%z' {} + |
      awk -v tree="$tree" '{sum+=$1; count++} END {printf "%s %.0f bytes %d files\n",tree,sum,count}'
  done
  find "closure-$target/node_modules" -type f -name '*.node' | sort
  /usr/bin/time -p tar -xzf "C1-inputs-$target.tgz" -C "extract-$target"
  /usr/bin/time -p tar -xzf "C2-inputs-$target.tgz" -C "extract-$target"
done
(
  cd "$spike/closure-darwin-arm64"
  mkdir -p agent
  for i in 1 2 3 4 5; do
    PI_CODING_AGENT_DIR="$PWD/agent" /usr/bin/time -p "$node" \
      --no-global-search-paths --no-compilation-cache --input-type=module \
      -e 'const sdk=await import("@earendil-works/pi-coding-agent"); if(sdk.VERSION!=="1.7.0") throw new Error(sdk.VERSION)'
  done
)
```

For the static Windows image inspection, append the following in the same shell. The PE import directory evidence for `node.exe` includes `CRYPT32.dll`, `dbghelp.dll`, `USERENV.dll` and `KERNEL32.dll`. Koffi's 1,299,968-byte addon has `KERNEL32.dll` and `ADVAPI32.dll` in its regular imports and a nonempty delay-import directory. Pi TUI's 8,704-byte Windows x64 addon imports `KERNEL32.dll` and `USER32.dll`. These names do not establish which images Windows loaded or which additional dynamic loads occurred.

```bash
cd "$spike"
for binary in node-v24.14.1-win-x64/node.exe \
  closure-win32-x64/node_modules/@koromix/koffi-win32-x64/win32_x64/koffi.node \
  closure-win32-x64/node_modules/@earendil-works/pi-tui/native/win32/prebuilds/win32-x64/win32-platform.node; do
  stat -f '%z %N' "$binary"
  xcrun llvm-objdump -p "$binary" | rg -i 'DLL Name:|Delay Import Directory'
done
```

The following commands reproduce the SDK measurements on the extracted layout and the Server import check. They verify and decode only the published source and write into the local measurement tree.

```bash
cd "$spike/extract-darwin-arm64"
mkdir -p agent
code='const sdk=await import("@earendil-works/pi-coding-agent"); if(sdk.VERSION!=="1.7.0") throw new Error(sdk.VERSION)'
for engine in "$node" "$PWD/bin/node"; do
  for i in 1 2 3 4 5; do
    PI_CODING_AGENT_DIR="$PWD/agent" /usr/bin/time -p "$engine" --no-global-search-paths \
      --no-compilation-cache --input-type=module -e "$code"
  done
done
"$node" --input-type=module - <<'JS'
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { resolve, dirname, sep } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';
const raw = readFileSync('source.gz');
if (createHash('sha256').update(raw).digest('hex') !== '87cb4c24b64a0a719ae85408703f9d2f9ad7980fc8115217fe55dabbd1d7c3e0') throw new Error('source mismatch');
const payload = JSON.parse('{"metadataProbe":null' + gunzipSync(raw).toString());
for (const file of payload.files) {
  const output = resolve(file.path);
  if (!output.startsWith(process.cwd() + sep)) throw new Error('outside extraction');
  if (file.path === 'package.json') continue;
  mkdirSync(dirname(output), { recursive: true });
  writeFileSync(output, Buffer.from(file.data, 'base64'), { flag: 'wx' });
}
JS
for i in 1 2 3; do
  PI_CODING_AGENT_DIR="$PWD/agent" PI_SERVER_DIR="$PWD/server-state" /usr/bin/time -p \
    "$node" --input-type=module -e "$code; await import('./src/server.ts');"
done
```

Run the [checked-in probe](../../scripts/fixtures/sealed-runtime-probe.mjs) from the repo root with the verified Node 24.14.1 executable for your platform. Use the same `repo` and `node` variables to run it after the footprint probe above. It creates its own temporary JSON fixture and runs each mode in a fresh process. The optional Windows observation argument is supplied by the packaged staging verifier.

```bash
"$node" "$repo/scripts/fixtures/sealed-runtime-probe.mjs"
```
