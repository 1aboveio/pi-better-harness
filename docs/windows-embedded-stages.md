# Installed Embedded stages on Windows

Run the stages as the disposable ordinary Windows test user from the checkout. Use one directory of candidate A tarballs, one directory of immutable B tarballs, and the same evidence name for all commands. B needs version-distinct Harness and Server packages with matching dependencies. Each command creates a fresh install and profile. The receipt binds both pack sets and the fixture code by digest.

```powershell
node scripts/verify-windows-product.mjs A-packs --embedded-next-packs=B-packs --embedded-evidence=embedded-1156 --embedded-stage=worker-readiness
node scripts/verify-windows-product.mjs A-packs --embedded-next-packs=B-packs --embedded-evidence=embedded-1156 --embedded-stage=active-update
node scripts/verify-windows-product.mjs A-packs --embedded-next-packs=B-packs --embedded-evidence=embedded-1156 --embedded-stage=ownership
node scripts/verify-windows-product.mjs A-packs --embedded-next-packs=B-packs --embedded-evidence=embedded-1156 --embedded-stage=cancellation
node scripts/verify-windows-product.mjs A-packs --embedded-next-packs=B-packs --embedded-evidence=embedded-1156 --embedded-stage=result-delivery
```

Readiness checks A and its admitted worker, with no B install. Active update keeps A's worker and Background task live while it installs and attests B. Ownership verifies the live worker's replay, output, and sibling refusal. Cancellation and result delivery each recreate the ownership prerequisites and exercise the requested terminal path. The controller holds each model connection until its checks permit release, cancellation closes it, or cleanup aborts it. The functional watchdogs bound the runs. Startup and update durations are available for performance investigation.

After all five native receipts pass, run the same command with `--embedded-stage=full`. Full also checks incompatibility refusal, sandbox policy, the retained generations, Background cancellation, and final process cleanup. Full requires the same exact pack and fixture digests in all five receipts. The hosted installed Harness suite runs readiness. Receipt files under the evidence directory in the ordinary user's home contain raw executable paths and must remain local. Use a fresh evidence name to collect a replacement set of receipts.
