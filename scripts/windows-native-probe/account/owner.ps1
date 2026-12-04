param([string]$Root)
$ErrorActionPreference = 'Stop'
$id = [Security.Principal.WindowsIdentity]::GetCurrent()
if ($id.Name -notlike '*\PiWinTest' -or $id.Groups.Value -contains 'S-1-5-32-544') { throw 'Expected ordinary owner' }
Add-Type -AssemblyName System.Security
$cipher = [IO.File]::ReadAllBytes("$Root\owner\login.bin")
$plain = [Security.Cryptography.ProtectedData]::Unprotect($cipher,$null,'LocalMachine')
$pw = ConvertTo-SecureString ([Text.Encoding]::UTF8.GetString($plain)) -AsPlainText -Force
[Array]::Clear($plain,0,$plain.Length)
$name = 'Pi344' + $Root.Substring($Root.Length-8)
$cred = [pscredential]::new("$env:COMPUTERNAME\$name",$pw)
$node = "$Root\runtime\node.exe"
Copy-Item (Get-Command node.exe).Source $node
Push-Location "$Root\runtime"
try {
    npm.cmd install --ignore-scripts --no-audit --no-fund --no-save --cache "$Root\owner\cache" koffi@3.3.1
    if ($LASTEXITCODE -ne 0) { throw 'Fixture dependency install failed' }
} finally { Pop-Location }
function Start-Runner($mode) {
    $start = New-Object Diagnostics.ProcessStartInfo
    $start.FileName = $node
    $start.Arguments = '"{0}\runtime\entry.cjs" "{0}" {1}' -f $Root,$mode
    $start.WorkingDirectory = $Root
    $start.UseShellExecute = $false
    $start.UserName = $name
    $start.Domain = $env:COMPUTERNAME
    $start.Password = $cred.Password
    $start.LoadUserProfile = $false
    $start.CreateNoWindow = $true
    [Diagnostics.Process]::Start($start)
}
$direct = Start-Runner 'plain'
if (!$direct.WaitForExit(25000)) { $direct.Kill(); throw 'Direct runner timed out' }
Write-Output "direct profile-free logon exit $($direct.ExitCode)"
$scheduler = New-Object -ComObject Schedule.Service
$scheduler.Connect()
$folder = $scheduler.GetFolder('\')
foreach ($mode in @('plain','restricted')) {
    foreach ($f in @('work\keep','work\from','work\allowed','outside\public','shared\public')) { [IO.File]::WriteAllText("$Root\$f",'control') }
    if (Test-Path "$Root\work\to") { Remove-Item "$Root\work\to" -Force }
    if ([IO.File]::ReadAllText("$Root\private\marker") -ne 'private') { throw 'Private marker control failed' }
    $task = $folder.GetTask("$name-$mode")
    $run = $task.Run($null)
    $deadline = (Get-Date).AddSeconds(35)
    do {
        Start-Sleep -Milliseconds 250
        $task = $folder.GetTask("$name-$mode")
        if (([datetime]$task.LastRunTime).Year -gt 2000 -and $task.State -eq 3) { break }
        if ((Get-Date) -gt $deadline) { $run.Stop(); throw 'Test task timed out' }
    } while ($true)
    if (Test-Path "$Root\run\$mode.log") { Get-Content "$Root\run\$mode.log" }
    Write-Output "observer mode=$mode exit=$($task.LastTaskResult) keep=$(Test-Path "$Root\work\keep") from=$(Test-Path "$Root\work\from") outside=$([IO.File]::ReadAllText("$Root\outside\public")) shared=$([IO.File]::ReadAllText("$Root\shared\public"))"
    if ($task.LastTaskResult -ne 0) { throw 'Binary transport control failed' }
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
