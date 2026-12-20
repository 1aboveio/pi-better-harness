# Runtime Doctor

Run the Doctor included with `pi-better-harness` from a shell where your installed npm commands are on `PATH`. Use the same shell environment and account that launch Pi. The CLI needs a working host Node 22 or later. If the npm shim cannot locate Node, fix that launch first.

Inside Pi, `/harness-doctor` opens a color-coded summary with primary blockers first. Press `D` to switch between the summary and all checks. Use the arrow keys to scroll one line or `B` and `F` to move by a page. Press `C` to copy the full text report or `E` to save the full redacted JSON report in the system temporary folder. Pi shows the file path. Run `/harness-doctor --export` to collect and save the report in one step.

```sh
pi-better-doctor
pi-better-doctor --full
pi-better-doctor --json
pi-better-doctor --probe --json
pi-better-doctor --export
```

In an interactive shell, the default output is a short, color-coded summary. Use `--full` to see every check. When stdout is redirected, the default output is the full plain-text report. `--export` prints the path to the JSON file it saved in the system temporary folder.

The default report observes the current machine. It checks packaged build pins and archives, the production cache candidates, existing registration, Windows directory security and, where verified, the existing service's local status handshake. It does not start the runtime, stage code, migrate settings, or upload the report. Windows policy evidence comes from at most 32 recent events per channel over five minutes and matches observed executable paths. A difference in event path representation, an inaccessible log, or no matching event leaves policy unknown.

Doctor reads the saved requested and effective execution modes for Subagents and Background Tasks. `modeSource` identifies a `component` override, the `global` choice, or the product `default`. Inside Pi, Doctor also reports the foreground startup decision, pending or unavailable Managed capability, and which saved settings require a restart. An Auto selection of Direct still requires successful preflight for each launch. See the [startup profile](../../../docs/runtime-startup-profile.md).

`--probe` and `/harness-doctor --probe` opt into disposable storage checks and restricted process launches. The Managed process check runs a verified cached Node with `--version`. The Direct check uses the worker bootstrap with `--version` only when Doctor can identify and verify the SDK launcher. An OS execution refusal stops later launches, including the Windows policy-log reader. Each process check has a three-second deadline. Ctrl+C at the CLI or Esc in Pi cancels collection. Actual launch preflight depends on the requested tools, model, and permissions. Even two successful launcher probes do not establish that a public launch will succeed.

Treat `missing` as a path component or artifact that was absent. Treatments differ by stage. A fresh cache can be absent before the first Managed launch. An absent package pin or archive calls for checking the matching installed package set. `untrusted-allow` indicates that production refused a grant. `ancestor-up-1` identifies the candidate's immediate parent. Share the category, scope, and mask with IT when asking for an approved private cache. Keep registration and durable state separate from the executable cache.

## Shareable reports

Both views use the same redacted report. Paths appear as fixed product-relative components, candidate roles, or ancestor distances. Report data omits account names, SIDs, command lines, credential values and event messages. Footprints are logical bytes and may be partial. On Windows, the CI fixture is a synthetic ordinary-user Windows Server environment. Its results do not describe a particular enterprise Windows 11 machine.

Illustrative excerpt:

```text
Runtime Doctor v1 (passive, redacted)
Primary blockers: cache.configured-cache
[fail] cache.configured-cache (untrusted-allow) Production refused an untrusted Allow ACE. object=ancestor-up-1 principal=untrusted-or-unresolved rightsMask=0x1201bf scope=code-ancestor aceFlags=0x10 inherited=true inheritsToFiles=false inheritsToDirectories=false inheritOnly=false
[pass] direct.mode (mode-resolved) Saved Subagents execution mode. mode=auto source=product-default requestedMode=inherit effectiveMode=auto modeSource=default
[unknown] auto.fallback (no-launch-receipt) Auto can fall back only when Managed fails before submission. Doctor did not observe a public-tool launch receipt.
```

JSON v1 fields:

- `schemaVersion` is `1`. `redacted` is `true`. `mode` is `passive` or `probe`.
- `primaryBlockers` lists check IDs for observed failures. An individual candidate refusal is primary only if all candidates are known to be blocked.
- `checks` contains `id`, `stage`, `status`, `severity`, `confidence`, `reason`, `detail`, `evidence`, and an optional `remedy`. Use `id` and `reason` for programmatic filtering and expect new checks and codes over time. `detail` and `remedy` are for display.
- `status` is `pass`, `fail`, `warn`, `unknown`, or `not-tested`. `severity` is `info`, `warning`, or `error`. `confidence` is `observed`, `inferred`, `unavailable`, or `not-probed`. Each check defines its evidence keys. Values contain only redacted strings, numbers, booleans, null, or arrays of strings.
- The CLI exits successfully when it produces a report, including when that report identifies blockers. It returns `2` for invalid arguments and `1` if it cannot load the report engine or save a requested export.

```json
{
  "schemaVersion": 1,
  "redacted": true,
  "mode": "passive",
  "primaryBlockers": [],
  "checks": [
    {
      "id": "probe",
      "stage": "probe",
      "status": "not-tested",
      "severity": "info",
      "confidence": "not-probed",
      "reason": "opt-in-required",
      "detail": "Active checks require an explicit --probe.",
      "evidence": {}
    }
  ]
}
```

## Embedded Execution

On a qualified macOS or Linux Pi npm installation, Auto starts an Embedded Background host inside each foreground Pi. Doctor reports its PID, instance, retained generation, coordination contract, and the process identities recorded for active execution reservations. Compatible Embedded hosts share a private Background namespace. Tasks already owned by a daemon remain in its namespace.

Before publication, `prepack` builds JavaScript for the Subagents, Background Tasks, Sandbox, Goal, SSH, Server and Supervisor entrypoints used by Harness. Each package ships its own files under `dist/extensions`. The Harness `postinstall` checks the source and output hashes. It skips valid files and tries to rebuild missing or outdated ones. If compilation fails, Pi can load the original TypeScript. The startup path reads the prepared entrypoints without scanning source files. Some other extensions still load TypeScript.

For a local checkout, `npm install` prepares the same files after synchronizing the runtime sources. Run `npm run postinstall` at the repository root after changing extension sources to refresh the local build.

Two Pi processes can report the same retained generation. Auto uses the matching immutable Server release under `managed-runtime/releases/<contentId>` when available. Each Pi process runs its own Embedded host using the host Node. If background installation has not finished or scripts were skipped, Auto can use an offline copy of the required packages. A verified handoff can also stage an immutable offline copy of the newly installed build.

After `pi update`, participating foregrounds observe npm's commit and share the package checks for that installation. The shared Embedded coordinator records the candidate and advisory decision and sends a scoped wake to participating windows. A foreground also reads the coordinator's current record on session resume. Package preparation does not ask for input. Each foreground checks its own Node ABI, Pi SDK, required capabilities, policy, live owners and durable coordinator compatibility. A failed or unknown required check blocks that foreground. An interrupted install leaves its serving build in place. Complete or explicitly reinstall the packages if Doctor reports `install-unverified`.

The `execution.embedded.upgrade` check shows the verified installed build, the build serving this foreground and whether it needs a restart. The `execution.embedded.upgrade.*` checks explain per-window results. Run `/harness-doctor` in the window you are diagnosing. A shell report can inspect installed packages but cannot speak for an open Pi window's handoff.

A clean candidate switches without approval in a handoff-capable window. A busy window reports `deferred` and retries independently after its pending runtime operations settle. A window that switches reports `switched`. New Embedded work uses the new build while already admitted work keeps its original owner and control rights. Pi keeps the same session, including open SSH connections and existing watch schedules.

If an optional feature could be affected, one interactive window asks for the shared decision. Decline or no answer keeps the current host in place. A new npm commit requires its own decision. A foreground with preflight but without live handoff reports `restart-required` when it has a verified, approved update. Start a new Pi process to use that build.

When investigating startup or idle cost, record the effective backend and retained generation from `/harness-doctor` before interpreting process counters. `prepared` means the Embedded capability can open on demand. `active` means it is currently open, which can happen at startup when a session has pending work. If Doctor reports a refusal, use its stage and observed schema to distinguish a startup capability problem from a task submission problem. Keep the original store intact for investigation. [Installed runtime evidence and measurement limits](../../../docs/evidence/1161/README.md)

Embedded supports local process launches and completion callbacks, status, logs, and exact cancellation. Cancellation requires the task's authorized session and branch. The Navigator can read logs and stop owned active Embedded tasks. Use explicit Managed to launch daemon-hosted work, remote jobs, watches, durable waits, and assignment continuation. Explicit Direct keeps tasks scoped to the live foreground session. Doctor reports the observed and supported schema and the migration refusal when an incompatible database prevents Embedded startup.

When Auto Subagents selects Embedded, the Subagent tools share task capacity with Background Tasks. The owning session and branches that descend from its launch point can list runs, read full results, request stop, and continue a saved Subagent conversation after a compatible update. Completion callbacks default to on. Set `callback:false` to collect the result on demand. Use the Subagent tools for shared Subagent inspection. Durable workflow assignments, worker waits and nested delegation require Managed.

Reload, new, resume, and fork replace the session attachment and its delivery scope and recheck committed update evidence. When Pi exits, its host closes. An already admitted detached local runner can still finish and write its result. A compatible foreground can reconcile the exact runner evidence after the original owner has gone. Delivery and control need an eligible foreground, and an ambiguous launch is never re-executed during recovery.
