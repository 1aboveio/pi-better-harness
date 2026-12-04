param([string]$Root)
$ErrorActionPreference = 'Stop'
$id = [Security.Principal.WindowsIdentity]::GetCurrent()
if ($id.Name -notlike '*\PiWinTest' -or $id.Groups.Value -contains 'S-1-5-32-544') { throw 'Expected ordinary owner' }
$name = 'Pi344' + $Root.Substring($Root.Length-8)
$node = "$Root\runtime\node.exe"
Copy-Item (Get-Command node.exe).Source $node
Push-Location "$Root\runtime"
try {
    npm.cmd install --ignore-scripts --no-audit --no-fund --no-save --cache "$Root\owner\cache" koffi@3.3.1
    if ($LASTEXITCODE -ne 0) { throw 'Fixture dependency install failed' }
} finally { Pop-Location }
$scheduler = New-Object -ComObject Schedule.Service
$scheduler.Connect()
$folder = $scheduler.GetFolder('\')
$failed = @()
foreach ($mode in @('plain','restricted','without-world','restricted-code','scoped-code','world-desktop','private-desktop','no-console')) {
    foreach ($f in @('work\keep','work\from','work\allowed','outside\public','shared\public','shared\keep','shared\from','account-shared\marker','rc-shared\marker')) { [IO.File]::WriteAllText("$Root\$f",'control') }
    foreach ($target in @('work\to','shared\to')) { if (Test-Path "$Root\$target") { Remove-Item "$Root\$target" -Force } }
    if ([IO.File]::ReadAllText("$Root\private\marker") -ne 'private') { throw 'Private marker control failed' }
    $task = $folder.GetTask("$name-$mode")
    $run = $task.Run($null)
    $deadline = (Get-Date).AddSeconds(80)
    do {
        Start-Sleep -Milliseconds 250
        $task = $folder.GetTask("$name-$mode")
        if (([datetime]$task.LastRunTime).Year -gt 2000 -and $task.State -eq 3) { break }
        if ((Get-Date) -gt $deadline) { $run.Stop(); throw 'Test task timed out' }
    } while ($true)
    if (Test-Path "$Root\run\$mode.log") { Get-Content "$Root\run\$mode.log" }
    Write-Output "observer mode=$mode exit=$($task.LastTaskResult) keep=$(Test-Path "$Root\work\keep") from=$(Test-Path "$Root\work\from") outside=$([IO.File]::ReadAllText("$Root\outside\public")) shared=$([IO.File]::ReadAllText("$Root\shared\public"))"
    Write-Output "shared mode=$mode keep=$(Test-Path "$Root\shared\keep") from=$(Test-Path "$Root\shared\from") to=$(Test-Path "$Root\shared\to")"
    Write-Output "account-shared mode=$mode contents=$([IO.File]::ReadAllText("$Root\account-shared\marker"))"
    Write-Output "rc-shared mode=$mode contents=$([IO.File]::ReadAllText("$Root\rc-shared\marker"))"
    if ($task.LastTaskResult -ne 0) { $failed += $mode }
}
$task = $folder.GetTask("$name-tree")
$run = $task.Run($null)
try {
    $limit = (Get-Date).AddSeconds(15)
    while (!(Test-Path "$Root\run\pids") -and (Get-Date) -lt $limit) { Start-Sleep -Milliseconds 150 }
    if (!(Test-Path "$Root\run\pids")) { Get-Content "$Root\run\tree.log"; throw 'Tree did not start' }
    $pids = Get-Content "$Root\run\pids" -Raw | ConvertFrom-Json
    if ($pids.Length -ne 2) { throw 'Invalid readiness record' }
    foreach ($n in $pids) { Get-Process -Id $n -ErrorAction Stop | Out-Null }
    $run.Stop()
    Start-Sleep -Milliseconds 750
    foreach ($n in $pids) { if (Get-Process -Id $n -ErrorAction SilentlyContinue) { throw 'Owned process survived' } }
    Write-Output 'PASS ordinary owner cancelled runner; observed task and grandchild exited'
} finally { if ($task.State -in @(2,4)) { $run.Stop() } }
if ($failed.Count) { throw "Transport failed for $($failed -join ', ')" }
