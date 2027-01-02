# Try npm packages on `next` before promoting them to `latest`

**Status** — Accepted design direction, 2027-01-02. [Epic #1487](https://github.com/1aboveio/pi-better-harness/issues/1487) tracks implementation. The [current release checklist](../development-and-release.md#release-checklist) applies until cutover.

## Decision

Keep the existing per-package [Publish workflow](../../.github/workflows/publish.yml) and GitHub Actions OIDC. Publish qualified archives under `next`. After trying an exact set of versions, a maintainer starts **Promote** once in GitHub Actions. The workflow moves `latest` to those versions in dependency order, then creates the normal Git tags and GitHub releases. No second build, upload, stored npm token or interactive npm challenge is part of promotion.

The candidate is **public immediately**. Default installs follow `latest`, while anyone can request `@next` or an exact version. A normal version may also satisfy a dependency range. This decision protects the default channel and accepts public opt-in access. npm reserves a [published name and version](https://docs.npmjs.com/cli/v11/commands/npm-publish/) permanently. Use the intended final version from the manifest. Changing a tag cannot turn a prerelease version such as `0.88.0-rc.1` into `0.88.0`.

For example, if `latest` points to `0.87.3`, publishing `0.88.0` under `next` leaves `latest` unchanged. If the trial succeeds, move `latest` to `0.88.0`. If it fails, leave `latest` at `0.87.3` and fix forward with a new version.

## Reuse the release path

[ADR 0042](0042-post-merge-runtime-qualification.md) and [#1425](https://github.com/1aboveio/pi-better-harness/issues/1425) own green qualification. [#1447](https://github.com/1aboveio/pi-better-harness/issues/1447) owns evidence, package integrity and provenance checks. Verify qualification and the final archive before upload, check registry integrity and provenance after upload, and repeat those checks before promotion. This decision changes the destination and timing of step 6 of ADR 0042. Step 5 still reads exact dependency versions from npm.

| Existing step | Change at cutover |
| --- | --- |
| Select `green/<full-sha>` and dispatch `publish.yml` with `package` and optional `harness_docs_base` | Keep the inputs. The normal dispatch creates a candidate. Merging to main never publishes automatically. |
| Check pins, prepare and verify the release tarball | Keep the Server archive and SSH checks, compact Background Tasks, generated files, changelog and docs-only equivalence checks. |
| Upload, wait for visibility and verify provenance | Run `npm publish "$RELEASE_TARBALL" --tag next` against the official registry. Verify the exact version, digest and source SHA. Check the tag result and that the stable baseline is unchanged. |
| Create the package Git tag and GitHub release | Reuse this code after the full promotion succeeds. Keep the original package SHA and release notes. |

### Publish candidates in the existing order

The [session recovery fix](https://github.com/1aboveio/pi-better-harness/issues/1412) touched Server, both task clients and Harness. Publish changed Server first, then its clients, then Harness. Respect the other [pinned prerequisites](../development-and-release.md#release-checklist), including SSH and Goal. Every changed component uses `next`, including standalone packages. Unchanged pins use their existing verified versions. Read each dependency by exact version as the workflow does today. No private registry or local dependency substitution is needed.

Extend the job outputs and summary with package, version, integrity, selected SHA, qualifying run and attempt, publication run, exact internal pins and prior `next` and `latest` targets. Assemble a small immutable release record from these results for the selected root. A standalone package can be the root. Keep each component's own verified SHA when packages were published in separate runs. Reject missing pins, mismatches or partial sets. On retry verify an existing version and never overwrite a newer `next` selection. The record identifies what to try and promote even if another candidate arrives.

## Try and return to stable

Use a separate Pi profile and keep the working stable installation available. For discovery, use `pi install npm:pi-better-harness@next`. For a release decision, install the **exact** version shown in the summary, for example `pi install npm:pi-better-harness@0.88.0`. Verify the loaded component versions and runtime builds against the record. Check the [installer](../../packages/pi-better-harness/lib/cli.mjs) separately, including Sandbox, which currently has no explicit installer pin. Reuse the existing Pi and npm commands. No dedicated trial CLI, background monitor or new Pi startup work is required.

Exercise a clean install and an upgrade from a disposable stable profile. Isolate package registrations, sockets, runtime state and task data. Return to the untouched stable profile offline or explicitly reinstall the recorded known-good version. A local rollback makes no registry changes. Preserve failed trial data and active work.

Record the candidate ID, trial window, platform, Pi version, checks, exceptions and verdict in the release issue or maintainer checklist. Keep prompts and credentials private. Use the highest applicable risk across the set.

| Change | Trial before promotion |
| --- | --- |
| Documentation-only repack | Verify runtime equivalence, package contents and digest. No waiting period. |
| Ordinary fix | Exercise the affected path over half a working day. |
| Feature or TUI | One working day including the changed interaction. |
| Runtime, Supervisor or Subagents | At least 24 hours of daily use. Plan for 48 hours when recovery or persistence changes. |
| Urgent incident | Document the reason to expedite, reproduce the fault, pass a focused regression and run an installed smoke trial. Retain qualification and manual dispatch. |

For runtime changes, cover concurrent parents, Subagents, Background Tasks, resume, restart, `/reload`, cancellation, callbacks and Supervisor continuation. Check idle CPU, memory and leftover workers after work settles. Keep applicable [Windows acceptance](../winvm.md#accept-a-windows-release-candidate). No CI runner waits for the trial. Maintainers may try candidates daily and group routine stable releases once or twice a week.

## Promote a verified set

1. Add an explicit Promote operation to the existing manual workflow. One authorized dispatch selects the release record and confirms a successful trial. Load trusted evidence for that exact set. Check eligibility, versions, digests, provenance, baseline and pins before any tag write. Requalify expired evidence on the same SHA. Block failed or incomplete trials and superseded stable baselines. Never resolve a moving `next` tag to choose the release.
2. Serialize overlapping promotions. For each changed dependency and finally the root, check the expected prior tag, run `npm dist-tag add <package>@<verified-version> latest` via OIDC and read back the result. Use the explicit official registry throughout. A newer candidate on `next` must remain untouched. An unchanged dependency needs no tag write.
3. Dist-tag writes are independent. On interruption, reconcile actual tags and verified bytes. Skip proven successes, stop on unexpected versions and resume the same record. Bound retries for registry lag. Finish release metadata only after the entire set verifies. Retrying metadata must never upload or retag packages.
4. On rejection, record the failed version and leave stable alone. If `next` still points to that version, a guarded recovery can restore its prior good target. Never reuse a version number. For a defect already promoted, ship a corrective release. Moving a tag cannot repair installed copies.

## Permissions and rollout

Pin a tested npm 11.x release at or above 11.21.0 in place of 11.19.0. Enable [Allow npm dist-tag](https://docs.npmjs.com/trusted-publishers/#managing-dist-tags-with-trusted-publishing) once for the participating packages. That permission is separate from publish access. Keep the protected `npm-publish` environment and restrict OIDC to the final write job of each operation. Build and trial jobs need no release credentials. Keep account 2FA enabled. Restrict workflow inputs and legacy refs so normal publishes cannot set `latest` and promotion cannot upload packages. See [npm distribution tags](https://docs.npmjs.com/cli/v11/commands/npm-dist-tag/).

Use offline fixtures to demonstrate unchanged default installs, an advancing `next`, a rejected version, a stale report, a mixed set, an interrupted promotion and a metadata retry. Enable after #1447 enforces real evidence and the existing workflow passes both paths in dry runs. Verify live permissions and provenance during the first separately authorized release. No test publish, scheduled soak job or new runner is required.
