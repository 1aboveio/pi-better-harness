# TAT starts this launcher as SYSTEM. Only Task Scheduler runs the supplied
# script, with a limited local user's token and a separate Windows profile.
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object Text.UTF8Encoding($false)
$name = 'PiWinVM-' + [guid]::NewGuid().ToString('N')
$job = Join-Path 'C:\Program Files\PiWinVM' $name
$script = Join-Path $job 'user.ps1'
$output = Join-Path $job 'output.log'
$registered = $false
$stream = $null
$seconds = [int]'__SECONDS__'
$exitCode = 1
New-Item -ItemType Directory -Path $job | Out-Null
try {
    [IO.File]::WriteAllBytes($script, [Convert]::FromBase64String('__PAYLOAD__'))
    [IO.File]::WriteAllBytes($output, [byte[]]@())
    $stream = [IO.File]::Open($output, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::ReadWrite)
    $user = Get-LocalUser -Name PiWinTest
    icacls.exe $output /grant ("*{0}:(W)" -f $user.SID.Value) | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'Could not grant the test user access to command output.' }
    $protected = Get-Content -LiteralPath 'C:\Program Files\PiWinVM\service\batch.xml' | ConvertTo-SecureString
    $credential = New-Object PSCredential("$env:COMPUTERNAME\PiWinTest", $protected)
    $powershell = "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe"
    $argsLine = '/d /s /c ""{0}" -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "{1}" >> "{2}" 2>&1"' -f $powershell, $script, $output
    $action = New-ScheduledTaskAction -Execute "$env:SystemRoot\System32\cmd.exe" -Argument $argsLine -WorkingDirectory '__CWD__'
    $settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit (New-TimeSpan -Seconds $seconds)
    Register-ScheduledTask -TaskName $name -User $credential.UserName -Password $credential.GetNetworkCredential().Password -RunLevel Limited -Action $action -Settings $settings -ErrorAction Stop | Out-Null
    $registered = $true
    Start-ScheduledTask -TaskName $name -ErrorAction Stop
    $watch = [Diagnostics.Stopwatch]::StartNew()
    do {
        Start-Sleep -Milliseconds 300
        $task = Get-ScheduledTask -TaskName $name
        $info = $task | Get-ScheduledTaskInfo
        if ($info.LastRunTime.Year -gt 2000 -and $task.State -eq 'Ready') { break }
        if ($watch.Elapsed.TotalSeconds -ge $seconds) { throw 'Windows command timed out.' }
    } while ($true)
    if ($stream.Length -gt 65536) { throw 'Command output exceeds 64 KiB. Redirect it to a workspace file and pull it.' }
    $reader = New-Object IO.StreamReader($stream, [Text.Encoding]::UTF8)
    [Console]::Write($reader.ReadToEnd())
    $exitCode = $info.LastTaskResult
} finally {
    if ($registered) {
        Stop-ScheduledTask -TaskName $name
        Unregister-ScheduledTask -TaskName $name -Confirm:$false
    }
    if ($stream) { $stream.Dispose() }
    Remove-Item -LiteralPath $script, $output -Force -ErrorAction SilentlyContinue
    [IO.Directory]::Delete($job)
}
[Environment]::Exit([int]$exitCode)
