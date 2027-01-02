# Trying Harness packages before public npm release

**Status** — Accepted design direction, 2027-01-02. [Epic #1487](https://github.com/1aboveio/pi-better-harness/issues/1487) tracks implementation. The [current release checklist](../development-and-release.md#release-checklist) remains in effect until cutover.

## Decision

Keep merging work on `main`. A maintainer selects a qualified commit, stages the final npm archives, uses them in real Pi sessions and decides whether to make them public. The stable installation stays available throughout. A new merge, a green check or the passage of time can never approve a release.

[ADR 0042](0042-post-merge-runtime-qualification.md) and [#1425](https://github.com/1aboveio/pi-better-harness/issues/1425) own automated qualification. [#1447](https://github.com/1aboveio/pi-better-harness/issues/1447) owns the checks that bind a green tag to its evidence and the final bytes. This decision adds a human trial after those checks. At cutover it replaces the public dependency prerequisite in step 5 and the final job's direct publication authority in step 6 of ADR 0042. Keep the other checks, including package order, provenance and recovery of the last qualified commit.

## What a maintainer releases

The [session recovery failure](https://github.com/1aboveio/pi-better-harness/issues/1412) required coordinated changes to Server, Background Tasks, Subagents and Harness. Publishing Server first just to build the client would expose users who install Server independently. A public `@next` tag would also make an untried version installable. Use [npm staged publishing](https://docs.npmjs.com/staged-publishing/) for the whole change. A standalone release can have one member.

| State | Evidence and effect |
| --- | --- |
| Green | The selected full merge SHA and its qualifying run pass the active policy. No npm write. |
| Candidate | The changed packages have final versions and verified tarballs. npm holds a pending stage for each. The maintainer installs the complete set locally. Public npm installs and updates keep their existing versions. |
| Partly published | Some packages are public. Verify them before approving their dependents. Keep the remaining stages pending. |
| Stable | Every intended package is public with the expected tag, integrity and provenance. The release record identifies the exact set. |

### Build once and stage the set

1. Select an immutable `green/<full-sha>` explicitly. Reuse the authorization check from #1447. Require real reports from the selected run and attempt. Legacy green tags and synthetic dry runs cannot authorize a stage.
2. Assemble a versioned manifest for that SHA. Include the policy and evidence references, package names, versions, target tags, archive digests, runtime inputs and exact internal dependency edges. Resolve unchanged pins from verified npm archives and new pins from this set. Build in dependency order, including the Server runtime payload and SSH checks. Preserve the existing [packaging rules](../development-and-release.md#release-checklist). Reject missing pins, cycles or changes to qualified inputs until the affected work qualifies again.
3. Identify the candidate by the manifest digest. The protected `npm-publish` job receives only [stage permission through OIDC](https://docs.npmjs.com/trusted-publishers/). Submit the verified tarballs with `npm stage publish`, targeting `latest` on approval. Keep package code and lifecycle scripts out of this job. Record each stage ID against the manifest and package digest. Missing or ambiguous stages block the trial. A retry reconciles existing stages first.
4. Preserve the selected bytes through the trial. Never rebuild at approval. A changed set requires a new trial. A replacement stage requires fresh verification and explicit acceptance. Keep approval credentials on the maintainer's machine. End the CI run before the trial starts.

## Daily use and rollback

The following commands describe the planned maintainer interface. They run on demand, outside the Pi startup and session paths.

- `harness-release try <candidate>` downloads the staged tarballs with the maintainer's npm session, verifies the complete set, installs it in a separate profile and reports the loaded versions and runtime builds. Resolve every changed internal pin locally. Exercise both a clean install and an upgrade from a disposable copy of stable. Keep settings, extensions, runtime registrations, sockets, temporary registries and durable task state separate from the working stable installation. Keep npm and GitHub release credentials out of the trial process and reports.
- `harness-release rollback` returns to the untouched stable profile even offline. Preserve trial data for diagnosis. Never move a public tag or downgrade a live daemon in place. Refuse destructive cleanup while trial work is active.
- Reject a failed candidate with `npm stage reject` for its pending stages. Record the failing case and fix it through a new qualified commit. Local rollback and npm rejection are independent actions.

### Evidence for a decision

Use the highest applicable risk across the set. Only an explicitly expedited incident may shorten the ordinary window. Record the candidate ID, maintainer, trial window, platform, Pi version, checks performed, blockers and verdict. Keep session contents and credentials private. A known blocking regression prevents promotion. These windows are release policy for maintainers, with no long-running CI job.

| Change | Minimum trial before approval |
| --- | --- |
| Verified documentation-only repack | Prove runtime equivalence, check package contents and the new digest. No waiting period. |
| Ordinary fix | Half a working day with the affected path exercised. |
| Feature or TUI change | One working day including the changed interaction. |
| Runtime, Supervisor or Subagents | At least 24 hours with the coverage below. Plan for 48 hours when recovery or persistence changes. |
| Urgent incident fix | Record the incident and reason for expediting. Reproduce the failure, pass a focused regression and perform an installed smoke trial. Keep all automated checks and human approval. |

For runtime changes, use concurrent sessions, Subagents and Background Tasks. Check resume, restart, `/reload`, Supervisor continuation, cancellation and callbacks. Check idle CPU, memory and leftover workers after work settles. Preserve applicable [Windows acceptance](../winvm.md#accept-a-windows-release-candidate). A maintainer can try a candidate daily and group routine stable releases once or twice a week.

## Approve and recover

`harness-release promote <candidate>` runs from a trusted maintainer checkout. Verify the trial verdict, current policy, tag, qualifying reports, stage IDs, downloaded digests and dependency graph again. Requalify the same SHA if evidence expired. Require fresh acceptance of renewed evidence. Stop if another release overtook the candidate or the public dependencies changed. Display the exact plan before the maintainer approves each stage with npm 2FA. A maintainer can also approve directly on npm, so the trial checklist remains a human responsibility. CI cannot grant that approval.

Follow the dependency graph and [release order](../development-and-release.md#release-checklist). After each approval, use the verifier from #1447 to check the public tarball, dist-tag and provenance against its digest and source SHA before proceeding to dependents. Approve Harness last when present. npm [batch actions are independent](https://docs.npmjs.com/staged-publishing/#monitor-progress-and-handle-failures). Never assume an atomic rollout.

On an interrupted approval, reconcile public versions and pending stages first. Skip verified successes, stop on conflicts and resume only the remaining approved plan. Retry a delayed registry read within a bounded window. A public defect calls for a corrective release. Local rollback cannot undo a public upload. Create package Git tags and GitHub releases only after verification. A metadata retry must never upload a package.

## Rollout

Develop against offline registry fixtures alongside #1447. Before switching, rehearse rejection, stale evidence, conflicting bytes, a missing stage, partial publication and recovery. Confirm the effective trusted publisher permissions for every affected package, retire direct CI publication including old reruns and document the operator steps. Enable only after #1447 enforces real evidence. Use the first authorized release to verify live attestations. Do not publish a test version or introduce a public beta, nightly job, soak test or self-hosted runner.
