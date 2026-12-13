param(
    [Parameter(Mandatory)][ValidateSet('harness', 'standalone')][string] $Suite,
    [Parameter(Mandatory)][string] $Destination,
    [switch] $ParallelEmbedded
)
$ErrorActionPreference = 'Stop'
$destinationPath = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Destination)
$output = if ($ParallelEmbedded) { "$destinationPath-staging" } else { $destinationPath }
$clock = [Diagnostics.Stopwatch]::StartNew()
try {
    if ($ParallelEmbedded) {
        if ($Suite -ne 'harness') { throw 'Parallel Embedded packing requires the Harness suite.' }
        npm.cmd ci --prefer-offline --no-audit --no-fund --include-workspace-root --workspace=pi-better-server --workspace=pi-better-subagents --workspace=pi-better-background-tasks --workspace=pi-better-goal --workspace=pi-better-sandbox --workspace=pi-better-ssh --workspace=pi-better-harness
        if ($LASTEXITCODE -ne 0) { throw "Locked dependencies for Windows candidate packs failed (exit $LASTEXITCODE)." }
    }
    node scripts/sync-operation-coordinator.mjs
    if ($LASTEXITCODE -ne 0) { throw "Operation coordinator sync failed (exit $LASTEXITCODE)." }
    node scripts/sync-task-sandbox.mjs
    if ($LASTEXITCODE -ne 0) { throw "Task sandbox sync failed (exit $LASTEXITCODE)." }
    New-Item -ItemType Directory -Path $output | Out-Null
    npm.cmd pack --quiet -w pi-better-server -w pi-better-subagents --pack-destination $output
    if ($LASTEXITCODE -ne 0) { throw "Server and Subagents packing failed (exit $LASTEXITCODE)." }
    npm.cmd run pack:compact-background -- $output
    if ($LASTEXITCODE -ne 0) { throw "Background packing failed (exit $LASTEXITCODE)." }
    if ($Suite -eq 'harness') {
        npm.cmd pack --quiet -w pi-better-goal -w pi-better-sandbox -w pi-better-ssh -w pi-better-harness --pack-destination $output
        if ($LASTEXITCODE -ne 0) { throw "Goal, Sandbox, SSH and Harness packing failed (exit $LASTEXITCODE)." }
    }
    if ($ParallelEmbedded) {
        # Publish the complete archive set with one same-volume rename.
        [IO.Directory]::Move($output, $destinationPath)
        Write-Host "Windows Embedded candidate build and handoff: $($clock.ElapsedMilliseconds) ms"
    }
} catch {
    if ($ParallelEmbedded) {
        try { [IO.File]::WriteAllText("$destinationPath.failed", '') }
        catch { Write-Warning "Could not signal the candidate pack failure: $($_.Exception.Message)" }
    }
    throw
}
