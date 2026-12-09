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

On a qualified macOS, Linux or native Windows x64 Pi npm installation of Harness, Auto Background Tasks starts an Embedded host inside each foreground Pi. Doctor reports its PID, instance, retained generation, coordination contract, and the process identities recorded for active execution reservations. Compatible Embedded hosts share a private Background namespace. Tasks already owned by a daemon remain in its namespace.

On Windows x64, check `/harness-doctor` inside the affected Pi process for the selected host and any Embedded refusal. This path requires the foreground Node with `node:sqlite`, its Pi SDK, a complete npm installation and verified private code and state on local NTFS. The ordinary-user installed check used Pi 1.7.0 and Node 24.22.3. Embedded opens no transport listener. Doctor can still report Managed cache checks for the separate Daemon path. An incompatible database blocks affected launches, and Doctor reports the observed and supported schema and the migration refusal. Keep the original state for diagnosis and repair the reported trust or compatibility problem before starting a new Pi process. The hosted ACL checks use disposable fixtures under an ordinary account. Corporate policy and access require verification in the target environment.

Embedded supports local process launches and completion callbacks, status, logs, and exact cancellation. Cancellation requires the task's authorized session and branch. The Navigator can read logs and stop owned active Embedded tasks. Use explicit Managed to launch daemon-hosted work, maintain unattended access, and use remote jobs, watches, durable waits, or assignment continuation. Standalone task packages keep their existing Auto daemon startup path. Explicit Direct keeps eligible tasks scoped to their foreground owner and still checks launch policy.

When Auto Subagents selects Embedded, the Subagent tools share task capacity with Background Tasks. The owning session and branches that descend from its launch point can list runs, read full results, request stop, and continue a saved Subagent conversation after a compatible update. Completion callbacks default to on. Set `callback:false` to collect the result on demand. Use the Subagent tools for shared Subagent inspection. Durable workflow assignments, worker waits and nested delegation require Managed.

Reload, new, resume, and fork keep the same host and retained generation in a running Pi process. They replace the session attachment and its delivery scope. When Pi exits, its host closes. On Windows, the guarded Embedded Subagent exits with its execution owner. An already admitted detached Background runner can still finish and write its result, which a later authorized foreground can recover. Retained code stays available while a foreground or worker holds its generation lease. A subsequent startup can reclaim it once those references are gone. Delivery and control need an eligible foreground, and an ambiguous launch is never re-executed during recovery.
