if (!('WindowsProductFixtureAccount' -as [type])) {
    Add-Type -Path (Join-Path $PSScriptRoot 'windows-product-account.cs')
}

function Get-WindowsProductProfileState([string] $Sid, $Profile) {
    # Enumerate names from HKU. Do not open the profile's keys while waiting for unload.
    $mounted = [Microsoft.Win32.Registry]::Users.GetSubKeyNames()
    [ordered]@{
        registered = $null -ne $Profile
        loaded = $Profile.Loaded
        refCount = $Profile.RefCount
        userHive = $mounted -contains $Sid
        classesHive = $mounted -contains "${Sid}_Classes"
    }
}

function Write-WindowsProductProfileOwners([string] $Sid, [DateTime] $StartedAt) {
    try {
        $processes = @()
        $unknown = 0
        $watch = [Diagnostics.Stopwatch]::StartNew()
        $probed = 0
        foreach ($process in Get-CimInstance Win32_Process -OperationTimeoutSec 5) {
            if ($watch.Elapsed.TotalSeconds -ge 5) { break }
            $probed++
            try {
                $owner = Invoke-CimMethod -InputObject $process -MethodName GetOwnerSid -OperationTimeoutSec 2
                if ($owner.ReturnValue -ne 0) { $unknown++; continue }
                if ($owner.Sid -eq $Sid) {
                    $processes += @{ pid=$process.ProcessId; image=$process.Name; session=$process.SessionId }
                }
            } catch { $unknown++ }
        }
        # User Profile Service event 1530 reports processes holding registry handles at logoff.
        $prefix = [regex]::Escape("\REGISTRY\USER\$Sid") + '(?![0-9-])'
        $events = @(Get-WinEvent -FilterHashtable @{ LogName='Application'; ProviderName='Microsoft-Windows-User Profiles Service'; Id=1530; StartTime=$StartedAt } -MaxEvents 30 -ErrorAction SilentlyContinue |
            Where-Object { $_.ToXml() -match $prefix } |
            ForEach-Object { @{ at=$_.TimeCreated; record=$_.RecordId; message=$_.Message } })
        [ordered]@{ check='ordinary-profile-owners'; sid=$Sid; exactSidProcesses=$processes; processProbes=$probed; unknownOwners=$unknown; boundedScan=$watch.Elapsed.TotalSeconds -ge 5; profileServiceEvents=$events } |
            ConvertTo-Json -Depth 5 -Compress | Write-Host
    } catch { Write-Host "Ordinary profile owner diagnostics unavailable: $($_.Exception.Message)" }
}

function Remove-WindowsProductProfile([string] $Sid, [string] $ExpectedPath, [DateTime] $StartedAt) {
    $deadline = [DateTime]::UtcNow.AddSeconds(60)
    $previous = $null
    do {
        $profile = Get-CimInstance Win32_UserProfile -Filter "SID = '$Sid'"
        if ($profile -and ($profile.Special -or !$ExpectedPath -or $profile.LocalPath -ne $ExpectedPath)) { throw 'Unexpected disposable profile registration.' }
        $state = Get-WindowsProductProfileState $Sid $profile
        $summary = $state | ConvertTo-Json -Compress
        if ($summary -ne $previous) {
            Write-Host "Disposable ordinary profile state: $summary"
            $previous = $summary
        }
        if (!$state.loaded -and !$state.refCount -and !$state.userHive -and !$state.classesHive) { break }
        if ([DateTime]::UtcNow -ge $deadline) {
            Write-WindowsProductProfileOwners $Sid $StartedAt
            throw "Disposable ordinary profile still loaded after the batch task was removed: $summary"
        }
        Start-Sleep -Seconds 1
    } while ($true)
    if ($profile) { $profile | Remove-CimInstance }
    $after = Get-WindowsProductProfileState $Sid (Get-CimInstance Win32_UserProfile -Filter "SID = '$Sid'")
    if ($after.registered -or $after.userHive -or $after.classesHive -or
        ($ExpectedPath -and (Test-Path -LiteralPath $ExpectedPath))) {
        throw 'Disposable ordinary profile survived cleanup.'
    }
    Write-Host 'Verified disposable ordinary profile removal.'
}

function Invoke-WindowsProductFixture(
    [string] $Root, [string] $Sid, [pscredential] $Credential, [string] $ProfilePath,
    [string[]] $ProductArguments, [int] $TimeoutSeconds
) {
    if (@([WindowsProductFixtureAccount]::Rights($Sid)).Count) { throw 'Unexpected explicit rights for the disposable product SID.' }
    $name = 'PiProductFixture-' + [guid]::NewGuid()
    $launch = Join-Path $Root 'ordinary-launch'
    New-Item -ItemType Directory -Path $launch | Out-Null
    icacls.exe $launch /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' ("*{0}:(OI)(CI)RX" -f $Sid) | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'Could not protect the ordinary fixture launcher.' }
    $script = Join-Path $launch 'windows-product-child.ps1'
    Copy-Item -LiteralPath "$PSScriptRoot/windows-product-child.ps1" -Destination $script
    @{ sid=$Sid; profile=$ProfilePath; path=$env:Path; arguments=$ProductArguments } | ConvertTo-Json -Depth 4 |
        Set-Content -LiteralPath (Join-Path $launch 'launch.json') -Encoding UTF8
    foreach ($file in @("$Root/out.log", "$Root/err.log")) {
        [IO.File]::WriteAllBytes($file, [byte[]]@())
        icacls.exe $file /grant ("*{0}:W" -f $Sid) | Out-Null
        if ($LASTEXITCODE -ne 0) { throw 'Could not grant ordinary fixture output access.' }
    }

    $registered = $false
    try {
        [WindowsProductFixtureAccount]::SetBatchLogon($Sid, $true)
        if (([WindowsProductFixtureAccount]::Rights($Sid) -join ',') -ne 'SeBatchLogonRight') { throw 'Unexpected batch-logon grant.' }
        $scheduler = New-Object -ComObject 'Schedule.Service'
        $scheduler.Connect()
        $folder = $scheduler.GetFolder('\')
        $definition = $scheduler.NewTask(0)
        $definition.Principal.RunLevel = 0 # TASK_RUNLEVEL_LUA
        $definition.Settings.ExecutionTimeLimit = "PT${TimeoutSeconds}S"
        $action = $definition.Actions.Create(0)
        $action.Path = "$env:SystemRoot\System32\cmd.exe"
        $shell = "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe"
        $action.Arguments = '/d /s /c ""{0}" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "{1}" > "{2}\out.log" 2> "{2}\err.log""' -f $shell,$script,$Root
        $action.WorkingDirectory = $Root
        # TASK_CREATE and TASK_LOGON_PASSWORD. Keep the password out of process arguments and cmdlet logs.
        $task = $folder.RegisterTaskDefinition($name,$definition,2,$Credential.UserName,$Credential.GetNetworkCredential().Password,1,$null)
        $registered = $true
        $null = $task.Run($null)
        $watch = [Diagnostics.Stopwatch]::StartNew()
        do {
            Start-Sleep -Milliseconds 300
            $state = Get-ScheduledTask -TaskName $name
            $info = $state | Get-ScheduledTaskInfo
            if ($state.State -eq 'Ready' -and $info.LastRunTime.Year -gt 2000) { break }
            if ($watch.Elapsed.TotalSeconds -ge $TimeoutSeconds) { throw 'Ordinary Windows product task timed out.' }
        } while ($true)
        $bits = [uint32]([int64]$info.LastTaskResult -band 0xffffffffL)
        $exitCode = [BitConverter]::ToInt32([BitConverter]::GetBytes($bits),0)
        if ($exitCode -ne 0) { Write-Host "Ordinary Windows product task first exited $exitCode." }
        return $exitCode
    } finally {
        try {
            if ($registered) {
                if ((Get-ScheduledTask -TaskName $name).State -ne 'Ready') { Stop-ScheduledTask -TaskName $name }
                Unregister-ScheduledTask -TaskName $name -Confirm:$false
                if (Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue) { throw 'Ordinary product task survived cleanup.' }
                Write-Host 'Verified disposable ordinary task removal.'
            }
        } finally {
            if ([WindowsProductFixtureAccount]::Rights($Sid) -contains 'SeBatchLogonRight') {
                [WindowsProductFixtureAccount]::SetBatchLogon($Sid, $false)
            }
            if (@([WindowsProductFixtureAccount]::Rights($Sid)).Count) { throw 'Disposable ordinary SID rights were not restored.' }
            Write-Host 'Verified disposable ordinary SID rights restoration.'
        }
    }
}
