param([switch] $RunProfileOwner)

if (!('WindowsProductFixtureAccount' -as [type])) {
    Add-Type -Path @((Join-Path $PSScriptRoot 'windows-product-account.cs'), (Join-Path $PSScriptRoot 'windows-corporate-capture.cs'))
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
            throw "Disposable ordinary profile still loaded after the profile owner exited: $summary"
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
    [string] $Root, [string] $Sid, [string] $ProfilePath,
    [string[]] $ProductArguments, [int] $TimeoutSeconds, [string] $Timeline
) {
    if (@([WindowsProductFixtureAccount]::Rights($Sid)).Count) { throw 'Unexpected explicit rights for the disposable product SID.' }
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

    $result = $null
    $cleanupErrors = @()
    try {
        [WindowsProductFixtureAccount]::SetBatchLogon($Sid, $true)
        if (([WindowsProductFixtureAccount]::Rights($Sid) -join ',') -ne 'SeBatchLogonRight') { throw 'Unexpected batch-logon grant.' }
        $result = Invoke-WindowsProductProfileOwner $Root $Sid $TimeoutSeconds $Timeline
    } catch {
        $result = @{ Failure=$_.Exception.Message }
    } finally {
        try {
            if ([WindowsProductFixtureAccount]::Rights($Sid) -contains 'SeBatchLogonRight') {
                [WindowsProductFixtureAccount]::SetBatchLogon($Sid, $false)
            }
            if (@([WindowsProductFixtureAccount]::Rights($Sid)).Count) { throw 'Disposable ordinary SID rights were not restored.' }
            Write-Host 'Verified disposable ordinary SID rights restoration.'
        } catch { $cleanupErrors += $_.Exception.Message }
    }
    if ($result.CleanupFailure) { $cleanupErrors += $result.CleanupFailure }
    if ($null -ne $result.ExitCode -and $result.ExitCode -ne 0) { Write-Host "Ordinary Windows product process first exited $($result.ExitCode)." }
    if ($result.Failure) { Write-Host "Ordinary Windows product launcher failed: $($result.Failure)" }
    if ($result.ProfileReleased) { Write-Host 'Verified owned ordinary profile release.' }
    if ($cleanupErrors.Count) { Write-Host ('Ordinary Windows profile owner cleanup failed: ' + ($cleanupErrors -join ' | ')) }
    if ($result.Failure) { throw $result.Failure }
    if ($null -ne $result.ExitCode -and $result.ExitCode -ne 0) { return $result.ExitCode }
    if ($cleanupErrors.Count) { throw ('Ordinary Windows profile owner cleanup failed: ' + ($cleanupErrors -join ' | ')) }
    if (!$result.ProfileReleased -or $null -eq $result.ExitCode) { throw 'Incomplete ordinary profile owner result.' }
    return $result.ExitCode
}

function Invoke-WindowsProductProfileOwner([string] $Root, [string] $Sid, [int] $TimeoutSeconds, [string] $Timeline) {
    # Task Scheduler supplies launch privileges to this helper. It never logs on as the ordinary account.
    $name = 'PiProductProfileOwner-' + [guid]::NewGuid()
    $private = Join-Path $env:ProgramFiles $name
    $registered = $false
    $result = $null
    $failure = $null
    $cleanupErrors = @()
    # Preserve the fixture workload deadline and the existing 60-second cleanup allowance.
    $cleanupSeconds = 60
    $taskReady = 3 # TASK_STATE_READY
    # The outer watchdog must leave time for the owner to drain its job and release the profile.
    $ownerDeadline = $TimeoutSeconds + 2*$cleanupSeconds
    try {
        New-Item -ItemType Directory -Path $private | Out-Null
        icacls.exe $private /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' | Out-Null
        if ($LASTEXITCODE -ne 0) { throw 'Could not protect the privileged fixture launcher.' }
        Copy-Item -LiteralPath $PSCommandPath,"$PSScriptRoot/windows-product-account.cs","$PSScriptRoot/windows-corporate-capture.cs" -Destination $private
        @{ root=$Root; sid=$Sid; timeoutMs=1000*$TimeoutSeconds; cleanupMs=1000*$cleanupSeconds; timeline=$Timeline } | ConvertTo-Json -Compress |
            Set-Content -LiteralPath "$private/input.json" -Encoding UTF8
        $scheduler = New-Object -ComObject 'Schedule.Service'
        $scheduler.Connect()
        $folder = $scheduler.GetFolder('\')
        $definition = $scheduler.NewTask(0)
        $definition.Settings.ExecutionTimeLimit = "PT${ownerDeadline}S"
        $action = $definition.Actions.Create(0)
        $action.Path = "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe"
        $action.Arguments = '-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "{0}\windows-product-launch.ps1" -RunProfileOwner' -f $private
        $action.WorkingDirectory = $private
        # TASK_CREATE and TASK_LOGON_SERVICE_ACCOUNT.
        $task = $folder.RegisterTaskDefinition($name,$definition,2,'S-1-5-18',$null,5,$null)
        $registered = $true
        $null = $task.Run($null)
        $watch = [Diagnostics.Stopwatch]::StartNew()
        do {
            Start-Sleep -Milliseconds 300
            # Query the exact registered task directly. A CIM lookup failure
            # here would stop the live owner before it can unload the profile.
            if ($task.State -eq $taskReady -and $task.LastRunTime.Year -gt 2000) { break }
            if ($watch.Elapsed.TotalSeconds -ge $ownerDeadline) { throw 'Windows product profile owner exceeded the fixture deadline.' }
        } while ($true)
        $lastTaskResult = $task.LastTaskResult
        if ($lastTaskResult -ne 0 -or !(Test-Path -LiteralPath "$private/result.json")) {
            throw ('Profile owner did not return a result (task status 0x{0:x8}).' -f $lastTaskResult)
        }
        $result = Get-Content -LiteralPath "$private/result.json" -Raw | ConvertFrom-Json
    } catch { $failure = $_.Exception.Message }
    finally {
        try {
            if ($registered) {
                try {
                    if ($task.State -ne $taskReady) { $null = $task.Stop(0) }
                } catch { $cleanupErrors += $_.Exception.Message }
                Unregister-ScheduledTask -TaskName $name -Confirm:$false
                if (Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue) { throw 'Profile owner task survived cleanup.' }
                Write-Host 'Verified disposable profile owner task removal.'
            }
        } catch { $cleanupErrors += $_.Exception.Message }
        try {
            if (Test-Path -LiteralPath $private) { Remove-Item -LiteralPath $private -Recurse -Force }
        } catch { $cleanupErrors += $_.Exception.Message }
    }
    if ($failure) { return @{ Failure=$failure; CleanupFailure=($cleanupErrors -join ' | ') } }
    if ($result.CleanupFailure) { $cleanupErrors = @($result.CleanupFailure) + $cleanupErrors }
    $result.CleanupFailure = $cleanupErrors -join ' | '
    return $result
}

if ($RunProfileOwner) {
    $ErrorActionPreference = 'Stop'
    try {
        if ([Security.Principal.WindowsIdentity]::GetCurrent().User.Value -ne 'S-1-5-18') {
            throw 'Expected LocalSystem for the profile owner.'
        }
        $request = Get-Content -LiteralPath "$PSScriptRoot/input.json" -Raw | ConvertFrom-Json
        $account = Get-LocalUser -SID $request.sid
        if ($account.Enabled -or $account.Name -ne 'Pi Product Test') { throw 'Expected the dedicated disabled product account.' }
        $password = [Security.SecureString]::new()
        try {
            foreach ($character in (([guid]::NewGuid().ToString('N')) + 'z9A!').ToCharArray()) { $password.AppendChar($character) }
            $password.MakeReadOnly()
            Set-LocalUser -SID $account.SID -Password $password
            Enable-LocalUser -SID $account.SID
            $result = [WindowsProductFixtureAccount]::RunProduct($account.Name, $env:COMPUTERNAME, $request.sid,
                $password, $request.root, $request.timeoutMs, $request.cleanupMs, $request.timeline)
        } finally { $password.Dispose() }
    } catch { $result = @{ Failure=$_.Exception.Message } }
    $result | ConvertTo-Json -Compress | Set-Content -LiteralPath "$PSScriptRoot/result.json" -Encoding UTF8
    exit 0
}
