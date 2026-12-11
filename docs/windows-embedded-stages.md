# Installed Embedded stages on Windows

## Hosted Harness check

The existing hosted installed Harness suite invokes `runtime-embedded` without Embedded stage flags. It runs the full A/B acceptance checks, repacking the candidate A payloads as the temporary `999.0.0-windows-embedded` B release and checking the registry fetches. This hosted path uses its original 240-second driver and 360-second launcher limits.

## Targeted development stages

Run a targeted stage explicitly from the checkout as the disposable ordinary Windows test user. Supply the exact candidate A and immutable B tarball directories. B needs version-distinct Harness and Server packages with matching dependencies. Each command creates a fresh install and profile. On the same guest you can use one evidence name for separate stage files. Use a fresh evidence name when repeating a stage.

```powershell
node scripts/verify-windows-product.mjs A-packs --embedded-next-packs=B-packs --embedded-evidence=embedded-1156 --embedded-stage=worker-readiness
node scripts/verify-windows-product.mjs A-packs --embedded-next-packs=B-packs --embedded-evidence=embedded-1156 --embedded-stage=active-update
node scripts/verify-windows-product.mjs A-packs --embedded-next-packs=B-packs --embedded-evidence=embedded-1156 --embedded-stage=ownership
node scripts/verify-windows-product.mjs A-packs --embedded-next-packs=B-packs --embedded-evidence=embedded-1156 --embedded-stage=cancellation
node scripts/verify-windows-product.mjs A-packs --embedded-next-packs=B-packs --embedded-evidence=embedded-1156 --embedded-stage=result-delivery
```

Readiness checks A and its admitted worker, with no B install. Active update keeps A's worker and Background task live while it installs and attests B. Ownership verifies the live worker's replay, output, and sibling refusal. Cancellation and result delivery each recreate the ownership prerequisites and exercise the requested terminal path. The controller holds each model connection until its checks permit release, cancellation closes it, or cleanup aborts it. The functional watchdogs bound the runs. Startup and update durations are available for performance investigation.

## Full qualification on a clean guest

The coordinator verifies each original controller terminal receipt and its immutable `dev-<session>-<attempt>.tar.gz` protected export. Verify the reviewed input archive and `source.json`, the bound stage and candidate, the semantic stage result from the protected capture, the controller exit status, and cleanup. Treat prior ordinary-user reports only as local diagnostics. They carry no approval authority.

After all five stages pass for the same inputs, the coordinator approves a JSON manifest with these fields.

- `schema` is `1` and `scenario` is `"full"`.
- `fixture` and `candidate` are the 40-character lowercase hexadecimal revisions shared by all five controller receipts.
- `inputs` is the exact object recomputed by the fixture. `a` and `b` map tarball basenames to SHA-256 digests. `fixture` contains the SHA-256 digests of `windows-runtime-generation.mjs`, `installed-embedded-stages.mjs`, `installed-embedded.acceptance.mjs`, `subagent-offline-model.ts`, `installed-embedded-reload.ts`, and `fake.ts`, in that order. `pi` and `node` are the Pi manifest version and `process.version`.
- `entries` contains one entry per targeted stage, each with a distinct `attempt` UUID. Each entry includes `stage`, `attempt`, `terminalSha256` for the original terminal receipt bytes, and the controller's `archiveSha256`, `sourceSha256`, `bindingSha256`, and `evidenceSha256`.

Place the approved manifest and all five original `<attempt>.terminal.json` files together in protected intake on the clean guest. Keep the original protected export archives with the coordinator. Pass the independently approved manifest digest through the reviewed controller invocation. Substitute the protected manifest path and the actual 64-character lowercase SHA-256 in this PowerShell command.

```powershell
node scripts/verify-windows-product.mjs A-packs --embedded-next-packs=B-packs --embedded-evidence=embedded-1156-full --embedded-stage=full '--embedded-approval=C:\ProtectedIntake\full-approval.json' '--embedded-approval-sha256=APPROVED_MANIFEST_SHA256'
```

The fixture checks the manifest and receipt hashes, the input digest object, and each receipt's stage, attempt, revisions, and controller digests. Admission requires an ordinary Batch run with verified protected capture, `status: "exited"`, `exitCode: 0`, `reusable: true`, and no recorded failure. The receipt's `cleanup` object must set `ordinaryProfileRemoved`, `ordinaryAccountRemoved`, `jobsAndProcessesGone`, `schedulerTasksAbsent`, `holdsClosed`, `generationLeasesClosed`, `databaseAndSidecarsRemoved`, `attemptSecretsRemoved`, and `transportQuiescent` to `true`. The prior guest's SID and home directory are unnecessary. Full also checks incompatibility refusal, sandbox policy, retained generations, Background cancellation, and final process cleanup.

## Local diagnostics and cleanup

Find each `<stage>.json` report in the owner-only evidence directory under the ordinary user's home. `windowsIdentities[].rows` contains sampled A, B, and worker PIDs with untruncated `expected` and `actual` executable paths. `failureIdentities` records the known PIDs again before teardown when a check fails. Inspect `firstFailure` and the identity status to distinguish missing, inaccessible, and mismatched executables. Keep these raw paths local and out of the approval manifest.

Cleanup aborts outstanding holds, closes the offline model and foreground processes, and checks the Windows process, listener, and pipe inventory. Inspect `exits`, `windowsCleanup`, and `cleanupFailure` in the local report. The controller verifies cleanup independently before publishing a terminal receipt. A failed check or unverified cleanup cannot qualify a stage for full admission.
