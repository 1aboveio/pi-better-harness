# Installed Embedded stages on Windows

## Hosted Harness check

The existing hosted installed Harness suite invokes `runtime-embedded` without Embedded stage flags. It packs Goal, Sandbox and SSH alongside Harness, Server, Background Tasks and Subagents. It runs the full A/B acceptance checks, repacking the candidate A payloads as the temporary `999.0.0-windows-embedded` B release and checking the registry fetches. This hosted path uses its original 240-second driver and 360-second launcher limits.

## Targeted development stages

Run a targeted stage explicitly from the checkout as the disposable ordinary Windows test user. Supply the exact candidate A and immutable B tarball directories. B needs version-distinct Harness and Server packages with matching dependencies. Each command creates a fresh install and profile. On the same guest you can use one evidence name for separate stage files. Use a fresh evidence name when repeating a stage.

Include the exact tarball for each external first-party dependency pinned by that generation's Harness, including Goal, Sandbox and SSH. Historical Harness packages can retain their original bundled layout. When a dependency uses the same version in both sets, its archive bytes must match. Use distinct versions and matching Harness pins when the bytes differ. Include the tarball digests in the reviewed `inputs.a` or `inputs.b` map for that generation. The fixture registry serves the supplied first-party archives and rejects unknown requests for those packages.

The driver checks each standalone package at the location Harness resolves after npm installs its closure. The public and hidden Windows locks must identify that same package version and archive integrity. Bundled dependencies are covered by the Harness archive digest. For standalone Goal, the locks must identify the fixture's Goal tarball URL, and the resolved `src/permission-hold.ts` must match the bytes from that archive.

```powershell
node scripts/verify-windows-product.mjs A-packs --embedded-next-packs=B-packs --embedded-evidence=embedded-1156 --embedded-stage=worker-readiness
node scripts/verify-windows-product.mjs A-packs --embedded-next-packs=B-packs --embedded-evidence=embedded-1156 --embedded-stage=active-update
node scripts/verify-windows-product.mjs A-packs --embedded-next-packs=B-packs --embedded-evidence=embedded-1156 --embedded-stage=ownership
node scripts/verify-windows-product.mjs A-packs --embedded-next-packs=B-packs --embedded-evidence=embedded-1156 --embedded-stage=cancellation
node scripts/verify-windows-product.mjs A-packs --embedded-next-packs=B-packs --embedded-evidence=embedded-1156 --embedded-stage=result-delivery
```

Readiness checks A and its admitted worker. It validates the exact B packages and dependency pins before installing A, and leaves B uninstalled. Active update keeps A's worker and Background task live while it installs and attests B. Ownership verifies the live worker's replay, output, and sibling refusal. Cancellation and result delivery each recreate the ownership prerequisites and exercise the requested terminal path. The controller holds each model connection until its checks permit release, cancellation closes it, or cleanup aborts it. The functional watchdogs bound the runs. Full runs record twelve `get_state` samples after A's Background payload starts. Those durations are evidence for performance investigation.

## Protected targeted capture

For an operator-approved targeted run, the controller verifies the grant, archive and original `source.json` before launching the ordinary Batch process. The `source.json` is both the immutable stage input member and a protected export member. It contains `stage`, `fixtureRevision`, `candidateRevision`, and `inputs` as defined below. Supply the verified source path, its approved SHA-256, and the matching attempt UUID through the fixed reviewed invocation. Append these flags to the targeted command only after connecting its stdout and stderr to the inherited protected collector pipe.

```powershell
--embedded-protected-pipe --embedded-stage-source=C:\ProtectedIntake\source.json --embedded-stage-source-sha256=APPROVED_SOURCE_SHA256 --embedded-attempt=APPROVED_ATTEMPT_UUID
```

Configure `WindowsCorporateCapture` with `embedded-timeline-live.tsv` in the attempt's protected directory. The inherited pipe projects the permitted Embedded records to the adjacent `embedded-stage.tsv` and labels them `ordinary-untrusted`. The fixture emits one `PI_EMBEDDED_RESULT` record after successful ordered checkpoints and verified fixture cleanup. Its fields after the record name are stage, attempt, source SHA-256, and the ordered comma-separated checkpoint names. The controller verifies the closed capture, semantic result, matched exit, Batch token, and independent cleanup before issuing the original `<attempt>.terminal.json`. Archive `source.json` and `embedded-stage.tsv` as exact top-level members of the original protected `dev-<session>-<attempt>.tar.gz` alongside the other reviewed protected outputs. The controller's terminal receipt binds that archive's SHA-256.

## Full qualification on a clean guest

The coordinator verifies each original controller terminal receipt and its immutable `dev-<session>-<attempt>.tar.gz` protected export. Verify the reviewed input archive and `source.json`, the bound stage and candidate, the semantic stage result from the protected capture, the controller exit status, and cleanup. Treat prior ordinary-user reports only as local diagnostics. They carry no approval authority.

After all five stages pass for the same inputs, the coordinator approves a JSON manifest with these fields.

- `schema` is `1` and `scenario` is `"full"`.
- `fixture` and `candidate` are the 40-character lowercase hexadecimal revisions shared by all five controller receipts.
- `inputs` is the exact object recomputed by the fixture. `a` and `b` map tarball basenames to SHA-256 digests. `fixture` contains the SHA-256 digests of `windows-runtime-generation.mjs`, `installed-embedded-stages.mjs`, `installed-embedded.acceptance.mjs`, `subagent-offline-model.ts`, `installed-embedded-reload.ts`, and `fake.ts`, in that order. `pi` and `node` are the Pi manifest version and `process.version`.
- `entries` contains one entry per targeted stage, each with a distinct `attempt` UUID. Each entry includes `stage`, `attempt`, `terminalSha256` for the original terminal receipt bytes, and the controller's `archiveSha256`, `sourceSha256`, `bindingSha256`, and `evidenceSha256`.

Place the approved manifest, all five original `<attempt>.terminal.json` files, and their original protected `dev-<session>-<attempt>.tar.gz` exports together in protected intake on the clean guest. Pass the independently approved manifest digest through the reviewed controller invocation. Substitute the protected manifest path and the actual 64-character lowercase SHA-256 in this PowerShell command. Append `--embedded-protected-pipe` when the clean guest's controller has connected the protected collector for diagnostics.

```powershell
node scripts/verify-windows-product.mjs A-packs --embedded-next-packs=B-packs --embedded-evidence=embedded-1156-full --embedded-stage=full '--embedded-approval=C:\ProtectedIntake\full-approval.json' '--embedded-approval-sha256=APPROVED_MANIFEST_SHA256'
```

The fixture recomputes the input digest object from the staged fixture, installed SDK, and pack files. It checks the manifest and receipt hashes and the original protected export hash. From each export it reads the exact `source.json` bytes pinned by `sourceSha256`, checks the stage and revisions and compares `inputs` against the clean guest's recomputed values. It verifies the single ordered result row against that stage, attempt, and source digest. Admission requires an ordinary Batch run with verified protected capture, `status: "exited"`, `exitCode: 0`, `reusable: true`, and no recorded failure. The receipt's `cleanup` object must set `ordinaryProfileRemoved`, `ordinaryAccountRemoved`, `jobsAndProcessesGone`, `schedulerTasksAbsent`, `holdsClosed`, `generationLeasesClosed`, `databaseAndSidecarsRemoved`, `attemptSecretsRemoved`, and `transportQuiescent` to `true`. The prior guest's SID and home directory are unnecessary. Full also checks incompatibility refusal, sandbox policy, retained generations, Background cancellation, and final process cleanup.

## Local diagnostics and cleanup

Find each `<stage>.json` report in the owner-only evidence directory under the ordinary user's home. `windowsIdentities[].rows` contains sampled A, B, and worker PIDs with untruncated `expected` and `actual` executable paths. `failureIdentities` records the known PIDs again before teardown when a check fails. Inspect `firstFailure` and the identity status to distinguish missing, inaccessible, and mismatched executables. Keep these raw paths local and out of the approval manifest.

The protected sidecar retains `PI_EMBEDDED_FAILURE` and `PI_EMBEDDED_IDENTITY` records after profile removal. Each identity row has role, PID, status, parent PID, start token, expected path, and actual path after the record name. Decode the last two fields as Base64 UTF-8, where `-` means unavailable. When a final query cannot read a PID, an earlier captured path remains available in a separate row. The collector accepts bounded complete rows through the pipe and never opens an ordinary-supplied pathname. Keep the sidecar in protected evidence and out of the public transcript. The hosted Harness path retains the protected evidence directory on failure.

Replay the collector locally with `pwsh -NoProfile -NonInteractive -File scripts/fixtures/windows-corporate-capture.test.ps1`. The replay removes the simulated ordinary directory before decoding the exact protected paths. After verifying the real protected export digest, read the sidecar with `tar -xOzf <protected-export> embedded-stage.tsv` in a private console.

Cleanup aborts outstanding holds, closes the offline model and foreground processes, and checks the Windows process, listener, and pipe inventory. The driver tracks observed PIDs with creation identity across teardown. An original process that remains live or cannot be distinguished from a reused PID fails fixture cleanup. Inspect `exits`, `windowsCleanup`, and `cleanupFailure` in the local report. The controller verifies cleanup independently before publishing a terminal receipt. A failed check or unverified cleanup cannot qualify a stage for full admission.
