[CmdletBinding(DefaultParameterSetName='Provision')]
param(
    [Parameter(ParameterSetName='Provision')][string] $Packs,
    [Parameter(ParameterSetName='Provision')][switch] $ParallelEmbeddedBuild,
    [Parameter(ParameterSetName='Provision')][switch] $Product,
    [Parameter(ParameterSetName='Provision')][switch] $CorporateProfile,
    [Parameter(ParameterSetName='Provision')][string] $CorporateEvidenceDirectory,
    [Parameter(ParameterSetName='Provision')][switch] $CorporateBaseline,
    [Parameter(ParameterSetName='Provision')][switch] $DirectOnly,
    [Parameter(ParameterSetName='Provision')][ValidateSet('harness', 'standalone')][string] $DirectSuite,
    [Parameter(ParameterSetName='Provision')][ValidateSet('all', 'direct', 'generation', 'embedded')][string] $HarnessCheck = 'all',
    [Parameter(ParameterSetName='Provision')][ValidateSet('lifecycle', 'policy')][string] $EmbeddedCheck,
    [Parameter(ParameterSetName='Provision')][switch] $SeedNpmCache,
    [Parameter(ParameterSetName='Provision')][switch] $MeasureStartup,
    [Parameter(ParameterSetName='Provision')][switch] $SealedRuntimeProbe,
    [Parameter(Mandatory,ParameterSetName='Peer')][string] $ObservePipeIn
)
$ErrorActionPreference = 'Stop'
if ($CorporateEvidenceDirectory -and (!$Product -or !$CorporateProfile -or
    $CorporateEvidenceDirectory -cne 'C:\ProgramData\PiQualification1146\evidence\candidate-corporate')) {
    throw 'Expected the provisioner-owned corporate evidence directory.'
}
if ($CorporateBaseline -and (!$Product -or !$CorporateProfile)) { throw 'CorporateBaseline requires Product and CorporateProfile.' }
if ($SealedRuntimeProbe -and $Product) { throw 'SealedRuntimeProbe requires the packaged staging fixture.' }
if ($DirectSuite -and (!$Product -or !$DirectOnly -or $CorporateProfile)) { throw 'DirectSuite requires Product and DirectOnly without CorporateProfile.' }
if ($HarnessCheck -ne 'all' -and $DirectSuite -ne 'harness') { throw 'HarnessCheck requires the installed Harness suite.' }
if ($SeedNpmCache -and !$DirectSuite) { throw 'SeedNpmCache requires DirectSuite.' }
if ($PSCmdlet.ParameterSetName -eq 'Provision' -and ([bool]$Packs -eq [bool]$ParallelEmbeddedBuild)) { throw 'Specify Packs or ParallelEmbeddedBuild.' }
if ($ParallelEmbeddedBuild -and ($HarnessCheck -ne 'embedded' -or !$SeedNpmCache -or !$env:RUNNER_TEMP)) {
    throw 'ParallelEmbeddedBuild requires the hosted Embedded check and seeded npm cache.'
}
if ($EmbeddedCheck -and !$ParallelEmbeddedBuild) { throw 'EmbeddedCheck requires ParallelEmbeddedBuild.' }
if ($MeasureStartup -and $DirectSuite -ne 'harness') { throw 'MeasureStartup requires the installed Harness suite.' }

function Test-ForeignPipe([string] $exchange) {
    $endpoint = [IO.File]::ReadAllText("$exchange/pipe.txt")
    if ($endpoint -notmatch '^\\\\\.\\pipe\\pi-better-server-[a-f0-9]{64}$') { throw 'Unexpected pipe path.' }
    $pipeName = $endpoint.Substring(9)
    foreach ($direction in @('InOut','In')) {
        $pipe = [IO.Pipes.NamedPipeClientStream]::new('.', $pipeName, $direction)
        try { $pipe.Connect(3000); throw "Cross-user $direction pipe access was granted." }
        catch [UnauthorizedAccessException] { Write-Host "Windows denied $direction pipe access from the peer account." }
        finally { $pipe.Dispose() }
    }
    New-Item -ItemType File -Path "$exchange/denied" | Out-Null
}

if ($PSCmdlet.ParameterSetName -eq 'Peer') {
    $deadline = (Get-Date).AddMinutes(12)
    while (!(Test-Path "$ObservePipeIn/pipe.txt")) {
        if ((Get-Date) -ge $deadline) { throw 'Timed out waiting for the service pipe.' }
        Start-Sleep -Milliseconds 200
    }
    try { Test-ForeignPipe $ObservePipeIn }
    catch { New-Item -ItemType File -Path "$ObservePipeIn/failed" -Force | Out-Null; throw }
    return
}

# A VM administrator can provision a separate ordinary account for this fixture.
$name = if ($Product) { 'Pi Product Test' } else { 'Pi Runtime Test' }
$password = [Security.SecureString]::new()
foreach ($character in (([guid]::NewGuid().ToString('N')) + 'z9A!').ToCharArray()) { $password.AppendChar($character) }
$password.MakeReadOnly()
$timeline = $null
$temporaryEvidence = $null
$embeddedEvidence = $null
function Write-CorporatePhase([string] $Name, [string] $Phase, [long] $Elapsed = 0) {
    if ($timeline) { [WindowsCorporateCapture]::Owner($timeline, $Name, $Phase, $Elapsed, $null) }
}
function Copy-HostedFixtureTree([string] $Source, [string] $Destination, [int] $Threads = 4) {
    # Copy data and timestamps and let the destination inherit its existing ACLs.
    $watch = [Diagnostics.Stopwatch]::StartNew()
    & "$env:SystemRoot\System32\robocopy.exe" $Source $Destination /E /XJ /COPY:DAT /DCOPY:DA "/MT:$Threads" /R:0 /W:0 /NFL /NDL /NJH /NJS /NP
    $code = $LASTEXITCODE
    Write-Host "Windows fixture copy $([IO.Path]::GetFileName($Source)): $($watch.ElapsedMilliseconds) ms"
    if ($code -ge 8) { throw "Windows fixture copy failed for '$Source' (Robocopy exit $code)." }
}
function Copy-HostedNpmCache([string] $Exchange) {
    # Copy only the content cache into the ordinary user's writable exchange.
    $sourceCache = npm.cmd config get cache
    if ($LASTEXITCODE -ne 0) { throw 'Could not locate the runner npm cache.' }
    $content = Join-Path $sourceCache '_cacache'
    $seed = New-Item -ItemType Directory -Path "$Exchange/npm-cache"
    if (Test-Path -LiteralPath $content) {
        Copy-HostedFixtureTree $content (Join-Path $seed.FullName '_cacache')
    }
}
if ($Product) {
    . "$PSScriptRoot/fixtures/windows-product-launch.ps1"
    if ($DirectSuite -eq 'harness') {
        $embeddedEvidence = Join-Path $env:ProgramFiles ('PiEmbeddedEvidence-' + [guid]::NewGuid())
        $null = New-Item -ItemType Directory -Path $embeddedEvidence
        icacls.exe $embeddedEvidence /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' | Out-Null
        if ($LASTEXITCODE -ne 0) { throw 'Could not protect Embedded fixture evidence.' }
        $timeline = Join-Path $embeddedEvidence 'embedded-timeline-live.tsv'
    }
    if ($CorporateProfile) {
        try {
            $destination = $CorporateEvidenceDirectory
            if (!$destination) {
                $temporaryEvidence = Join-Path $env:ProgramFiles ('PiCorporateEvidence-' + [guid]::NewGuid())
                $null = New-Item -ItemType Directory -Path $temporaryEvidence
                icacls.exe $temporaryEvidence /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' | Out-Null
                if ($LASTEXITCODE -ne 0) { throw 'Could not protect corporate evidence.' }
                $destination = $temporaryEvidence
            }
            $directory = Get-Item -LiteralPath $destination -Force
            if (!$directory.PSIsContainer -or ($directory.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'Unexpected corporate evidence directory.' }
            $timeline = Join-Path $destination 'corporate-timeline-live.tsv'
            $stream = [IO.File]::Open($timeline, 'CreateNew', 'Write', 'ReadWrite')
            $stream.Dispose()
        } catch {
            $timeline = $null
            Write-Host 'Corporate timeline unavailable during provisioner setup.'
        }
    }
    try { $user = New-LocalUser -Name $name -Password $password -Disabled }
    finally { $password.Dispose() }
} else {
    $user = New-LocalUser -Name $name -Password $password
}
$profilePath = $null
$startedAt = [DateTime]::UtcNow
$acceptanceFailed = $false
$packBuilder = $null
$corporateClock = [Diagnostics.Stopwatch]::StartNew()
try {
    Write-CorporatePhase 'profile-and-fixture-staging' 'start'
    # CI checks out and packs on its work volume. Keep the disposable install there too.
    $fixtureVolume = if ($DirectSuite -and $env:RUNNER_TEMP) { $env:RUNNER_TEMP } else { $env:PUBLIC }
    $root = Join-Path $fixtureVolume ("pi-runtime-fixtures-" + [guid]::NewGuid())
    if ($ParallelEmbeddedBuild) {
        $inputDirectory = New-Item -ItemType Directory -Path "$root/candidate-input" -Force
        icacls.exe $inputDirectory.FullName /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' ("*{0}:(OI)(CI)RX" -f $user.SID.Value) | Out-Null
        if ($LASTEXITCODE -ne 0) { throw 'Could not protect the candidate archive handoff.' }
        $null = New-Item -ItemType Directory -Path "$root/exchange"
        # Snapshot the restored npm cache before the build writes to it.
        Copy-HostedNpmCache "$root/exchange"
        $buildScript = Join-Path $PSScriptRoot 'fixtures/build-windows-installed-packs.ps1'
        $buildArgs = '-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "{0}" -Suite harness -Destination "{1}\packs" -ParallelEmbedded' -f $buildScript,$inputDirectory.FullName
        $packBuilder = Start-Process -FilePath "$env:SystemRoot/System32/WindowsPowerShell/v1.0/powershell.exe" -ArgumentList $buildArgs `
            -WorkingDirectory (Join-Path $PSScriptRoot '..') -PassThru -NoNewWindow `
            -RedirectStandardOutput "$root/candidate-build.stdout.log" -RedirectStandardError "$root/candidate-build.stderr.log"
        # Windows PowerShell needs a retained process handle to read ExitCode after exit.
        $null = $packBuilder.Handle
    }
    if ($Product) {
        $users = Get-LocalGroup -SID 'S-1-5-32-545'
        if (!(Get-LocalGroupMember $users | Where-Object SID -eq $user.SID)) { Add-LocalGroupMember -Group $users -Member $user }
        # Create the exact SID's profile without a preliminary secondary logon that can leave the hive loaded.
        $profilePath = [WindowsProductFixtureAccount]::InitializeProfile($user.SID.Value, $name)
        if (!$profilePath) { throw 'Missing dedicated ordinary profile.' }
        if (((Get-Item -LiteralPath $profilePath).Attributes -band [IO.FileAttributes]::ReparsePoint) -or
            ([IO.DriveInfo]::new([IO.Path]::GetPathRoot($profilePath))).DriveFormat -ne 'NTFS') { throw 'Expected a dedicated local NTFS profile.' }
    }
    $scripts = New-Item -ItemType Directory -Path "$root/scripts" -Force
    Copy-Item "$PSScriptRoot/verify-windows-managed-artifact.mjs" $scripts.FullName
    if (!$ParallelEmbeddedBuild) { Copy-Item $Packs "$root/packs" -Recurse }
    Copy-Item (Get-Command node.exe).Source "$root/node.exe"
    Copy-Item "$PSScriptRoot/verify-windows-runtime-service.mjs" $scripts.FullName
    $exchange = New-Item -ItemType Directory -Path "$root/exchange" -Force
    if ($Product) {
        icacls.exe $root /grant ("*{0}:(OI)(CI)RX" -f $user.SID.Value) | Out-Null
        if ($LASTEXITCODE -ne 0) { throw 'Could not grant read access to the disposable fixture.' }
    }
    icacls.exe $exchange.FullName /grant ("*{0}:(OI)(CI)M" -f $user.SID.Value) | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'Could not create the test rendezvous.' }
    $modules = New-Item -ItemType Directory -Path "$root/node_modules"
    $npm = Join-Path (Split-Path (Get-Command npm.cmd).Source) 'node_modules/npm'
    if ($SeedNpmCache) {
        Copy-HostedFixtureTree $npm (Join-Path $modules.FullName 'npm') -Threads 16
        if (!$ParallelEmbeddedBuild) { Copy-HostedNpmCache $exchange.FullName }
    } else {
        Copy-Item $npm "$($modules.FullName)/npm" -Recurse
    }
    if ($Product) {
        $productArgs = @('scripts/verify-windows-product.mjs','packs')
        if ($ParallelEmbeddedBuild) { $productArgs = @('scripts/verify-windows-product.mjs','candidate-input/packs','--await-candidate-packs') }
        if ($CorporateProfile) {
            Write-CorporatePhase 'profile-and-fixture-staging' 'end' $corporateClock.ElapsedMilliseconds
            $corporateClock.Restart()
            Write-CorporatePhase 'volume-and-policy-staging' 'start'
            $image = Join-Path $env:TEMP ("pi-runtime-" + [guid]::NewGuid() + ".vhdx")
            $diskScript = $image + '.txt'
            @("create vdisk file=`"$image`" maximum=6144 type=expandable","attach vdisk") | Set-Content -Encoding ASCII $diskScript
            diskpart.exe /s $diskScript
            if ($LASTEXITCODE -ne 0) { throw 'Could not create disposable test disk.' }
            $disk = Get-DiskImage -ImagePath $image | Get-Disk
            if (!$disk -or $disk.IsBoot -or $disk.IsSystem -or $disk.PartitionStyle -ne 'RAW') { throw 'Expected an empty test disk.' }
            $partition = $disk | Initialize-Disk -PartitionStyle GPT -PassThru | New-Partition -UseMaximumSize -AssignDriveLetter
            $volume = $partition | Format-Volume -FileSystem NTFS -Confirm:$false
            if (!$volume.DriveLetter -or $partition.DiskNumber -ne $disk.Number) { throw 'Missing isolated test volume.' }
            $volumeRoot = "$($volume.DriveLetter):\"
            $volumeAcl = [Security.AccessControl.DirectorySecurity]::new()
            $volumeAcl.SetAccessRuleProtection($true,$false)
            foreach ($principal in @('S-1-5-32-544','S-1-5-18',$user.SID.Value)) {
                $id = [Security.Principal.SecurityIdentifier]::new($principal)
                $volumeAcl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($id,'FullControl','ContainerInherit,ObjectInherit','None','Allow'))
            }
            $volumeAcl.SetOwner([Security.Principal.SecurityIdentifier]::new('S-1-5-32-544'))
            Set-Acl -LiteralPath $volumeRoot -AclObject $volumeAcl
            [IO.File]::WriteAllText("$root/corporate-cache.txt",(Join-Path $volumeRoot 'runtime'))
            # Apply corporate controls to the dedicated profile before the product task logs on.
            $policy = New-Item -ItemType Directory -Path "$profilePath\managed-policy-fixture"
            $acl = Get-Acl $policy.FullName
            $acl.SetAccessRuleProtection($true,$false)
            $admins = [Security.Principal.SecurityIdentifier]::new('S-1-5-32-544')
            $acl.SetOwner($admins)
            foreach ($principal in @($admins,[Security.Principal.SecurityIdentifier]::new('S-1-5-18'))) {
                $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($principal,'FullControl','ContainerInherit,ObjectInherit','None','Allow'))
            }
            $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($user.SID,'ReadAndExecute,Write','Allow'))
            $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($user.SID,'FullControl','ContainerInherit,ObjectInherit','InheritOnly','Allow'))
            $unknown = [Security.Principal.SecurityIdentifier]::new('S-1-5-21-111111111-222222222-333333333-5555')
            $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($unknown,'ReadAndExecute,Write','Allow'))
            Set-Acl -LiteralPath $policy.FullName -AclObject $acl
            $before = (Get-Acl $policy.FullName).Sddl
            $autoPolicy = New-Item -ItemType Directory -Path "$profilePath\managed-auto-policy-fixture"
            $acl.PurgeAccessRules($unknown)
            $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($unknown,'ReadAndExecute,Write','ContainerInherit,ObjectInherit','None','Allow'))
            Set-Acl -LiteralPath $autoPolicy.FullName -AclObject $acl
            $autoBefore = (Get-Acl $autoPolicy.FullName).Sddl
            Write-CorporatePhase 'volume-and-policy-staging' 'end' $corporateClock.ElapsedMilliseconds
            $productArgs += '--corporate-profile','--batch-session','--corporate-timeline'
            if ($CorporateBaseline) { $productArgs += '--baseline' }
        }
        Copy-Item "$PSScriptRoot/verify-windows-product.mjs" $scripts.FullName
        $fixtures = New-Item -ItemType Directory -Path "$scripts/fixtures"
        $support = New-Item -ItemType Directory -Path "$root/packages/pi-better-server/test/support" -Force
        Copy-Item "$PSScriptRoot/fixtures/windows-public-tools.mjs","$PSScriptRoot/fixtures/direct-background-tools.mjs","$PSScriptRoot/fixtures/subagent-console.ps1" $fixtures.FullName
        Copy-Item "$PSScriptRoot/fixtures/windows-public-recovery-probe.mjs","$PSScriptRoot/fixtures/windows-corporate-timeline.mjs" $fixtures.FullName
        Copy-Item "$PSScriptRoot/fixtures/windows-auto-subagents.mjs" $fixtures.FullName
        Copy-Item "$PSScriptRoot/fixtures/startup-runtime-profile.mjs" $fixtures.FullName
        Copy-Item "$PSScriptRoot/fixtures/windows-runtime-generation.mjs" $fixtures.FullName
        Copy-Item "$PSScriptRoot/../packages/pi-better-server/test/support/installed-embedded-stages.mjs" $support.FullName
        if ($DirectSuite -eq 'harness') {
            $productArgs += '--embedded-protected-pipe'
            Copy-Item "$PSScriptRoot/fixtures/windows-startup-timing.mjs" $fixtures.FullName
            # Enable the opt-in sample on the existing Windows lane for this diagnostic branch.
            if ($MeasureStartup -or ($env:GITHUB_ACTIONS -eq 'true' -and $env:GITHUB_HEAD_REF -eq 'feat/runtime-1146')) {
                $productArgs += '--measure-startup'
            }
            $serverTests = "$PSScriptRoot/../packages/pi-better-server/test"
            $targetTests = New-Item -ItemType Directory -Path "$root/packages/pi-better-server/test/fixtures/agent/extensions" -Force
            Copy-Item "$serverTests/fixtures/agent/extensions/fake.ts" $targetTests.FullName
            Copy-Item "$serverTests/installed-embedded.acceptance.mjs" "$root/packages/pi-better-server/test"
            Copy-Item "$serverTests/support/installed-embedded-reload.ts" $support.FullName
        }
        Copy-Item "$PSScriptRoot/fixtures/windows-doctor-policy.mjs","$PSScriptRoot/fixtures/windows-doctor-policy.installed.mjs" $fixtures.FullName
        Copy-Item "$PSScriptRoot/../packages/pi-better-server/test/support/subagent-offline-model.ts" $support.FullName
        Copy-Item "$PSScriptRoot/smoke-subagent-bootstrap.mjs" $scripts.FullName
        Copy-Item "$PSScriptRoot/smoke-direct-subagents.mjs" $scripts.FullName
        Copy-Item "$PSScriptRoot/fixtures/subagent-console.mjs" $fixtures.FullName
        Copy-Item "$PSScriptRoot/../packages/pi-better-server/package.json" "$root/packages/pi-better-server"
        if ($DirectOnly) { $productArgs += '--direct-only' }
        if ($DirectSuite) { $productArgs += "--direct-suite=$DirectSuite" }
        if ($HarnessCheck -ne 'all') { $productArgs += "--harness-check=$HarnessCheck" }
        if ($EmbeddedCheck) { $productArgs += "--hosted-embedded-check=$EmbeddedCheck" }
        if ($SeedNpmCache) { $productArgs += '--seeded-npm-cache' }
        $timeoutSeconds = if ($CorporateProfile) { 2100 } else { 900 }
        if ($DirectSuite) { Write-Host "Windows fixture profile and staging: $($corporateClock.ElapsedMilliseconds) ms" }
        $corporateClock.Restart()
        Write-CorporatePhase 'ordinary-launcher' 'start'
        try { $exitCode = Invoke-WindowsProductFixture $root $user.SID.Value $profilePath $productArgs $timeoutSeconds $timeline }
        finally { if ($DirectSuite) { Write-Host "Windows fixture ordinary launcher: $($corporateClock.ElapsedMilliseconds) ms" } }
        if ($packBuilder -and $packBuilder.HasExited) {
            $packBuilder.WaitForExit()
            $builderExit = $packBuilder.ExitCode
            if ($null -eq $builderExit) { throw 'Windows Embedded candidate build exit status unavailable.' }
            if ($builderExit -ne 0) { throw "Windows Embedded candidate build exited $builderExit. See the build output below." }
        }
        if ($packBuilder -and $exitCode -eq 0 -and !$packBuilder.HasExited) { throw 'Windows Embedded candidate build did not exit after publication.' }
        Write-CorporatePhase 'ordinary-launcher' 'end' $corporateClock.ElapsedMilliseconds
        if ($CorporateProfile) {
            $autoAfter = (Get-Acl $autoPolicy.FullName).Sddl
            if ($autoAfter -ne $autoBefore -or (Get-Acl $policy.FullName).Sddl -ne $before) {
                if ($exitCode -ne 0) { Write-Host "Installed Windows public tools first failed with exit $exitCode." }
                throw 'Corporate fixture ACL changed.'
            }
        }
        if ($exitCode -ne 0) { throw "Installed Windows public tools exited $exitCode." }
        return
    }
    $artifactArgs = @('scripts/verify-windows-managed-artifact.mjs','packs')
    if ($SealedRuntimeProbe) {
        Copy-Item "$PSScriptRoot/fixtures/sealed-runtime-probe.mjs" $scripts.FullName
        $artifactArgs += '--sealed-runtime-probe'
    }
    $credential = [pscredential]::new("$env:COMPUTERNAME\$name", $password)
    $child = Start-Process "$root/node.exe" -Credential $credential -LoadUserProfile -WorkingDirectory $root -PassThru `
        -ArgumentList $artifactArgs -RedirectStandardOutput "$root/out.log" -RedirectStandardError "$root/err.log"
    $null = $child.Handle
    $deadline = (Get-Date).AddMinutes(7)
    while (!$child.HasExited -and !(Test-Path "$exchange/pipe.txt") -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 100 }
    if (Test-Path "$exchange/pipe.txt") {
        Test-ForeignPipe $exchange.FullName
    }
    if (!$child.WaitForExit(90000)) { throw 'Windows service verification timed out.' }
    if ($child.ExitCode -ne 0) { throw "Ordinary-user Windows runtime test exited $($child.ExitCode)." }
} catch {
    $acceptanceFailed = $true
    Write-Host ("Windows acceptance failed: " + $_.Exception.Message)
    throw
} finally {
    if ($child) {
        if (!$child.HasExited) {
            New-Item -ItemType File -Path "$exchange/failed" -Force | Out-Null
            if (!$child.WaitForExit(60000)) { $child.Kill($true); $child.WaitForExit() }
        }
        $child.Dispose()
    }
    if (!$CorporateProfile) {
        if (Test-Path "$root/out.log") { Get-Content "$root/out.log" }
        if (Test-Path "$root/err.log") { Get-Content "$root/err.log" }
    }
    $corporateClock.Restart()
    Write-CorporatePhase 'provisioner-cleanup' 'start'
    $cleanupErrors = @()
    if ($packBuilder) {
        try {
            if (!$packBuilder.HasExited) {
                $stop = & "$env:SystemRoot/System32/taskkill.exe" /PID $packBuilder.Id /T /F 2>&1
                if ($LASTEXITCODE -ne 0 -and !$packBuilder.HasExited) { throw "Candidate pack process tree could not be stopped: $stop" }
            }
            $packBuilder.WaitForExit()
        } catch { $cleanupErrors += $_.Exception.Message }
        try {
            foreach ($file in @("$root/candidate-build.stdout.log", "$root/candidate-build.stderr.log")) {
                if (Test-Path -LiteralPath $file) { Get-Content -LiteralPath $file -Tail 100 | Write-Host }
            }
        } catch { $cleanupErrors += $_.Exception.Message }
        finally { $packBuilder.Dispose() }
    }
    try {
        if ($Product -and (Get-LocalUser -SID $user.SID).Enabled) { Disable-LocalUser -SID $user.SID }
    } catch { $cleanupErrors += $_.Exception.Message }
    try {
        if ($image -and (Test-Path -LiteralPath $image)) {
            if ((Get-DiskImage -ImagePath $image).Attached) { Dismount-DiskImage -ImagePath $image }
            Remove-Item -LiteralPath $image
        }
        if ($diskScript -and (Test-Path -LiteralPath $diskScript)) { Remove-Item -LiteralPath $diskScript }
    } catch { $cleanupErrors += $_.Exception.Message }
    $profileRemoved = !$Product
    if ($Product) {
        try {
            Remove-WindowsProductProfile $user.SID.Value $profilePath $startedAt
            $profileRemoved = $true
        } catch {
            $cleanupErrors += $_.Exception.Message
            Write-Host "Retained fixture SID $($user.SID.Value) for reconciliation of profile '$profilePath'."
        }
    }
    if ($profileRemoved) {
        try {
            Remove-LocalUser -SID $user.SID
            if (Get-LocalUser -SID $user.SID -ErrorAction SilentlyContinue) { throw 'Disposable ordinary account survived cleanup.' }
            if ($Product) { Write-Host 'Verified disposable ordinary account removal.' }
        } catch { $cleanupErrors += $_.Exception.Message }
    }
    try {
        if ($root -and (Test-Path -LiteralPath $root)) { Remove-Item -LiteralPath $root -Recurse -Force }
    } catch { $cleanupErrors += $_.Exception.Message }
    if (!$Product) { $password.Dispose() }
    Write-CorporatePhase 'provisioner-cleanup' $(if ($cleanupErrors.Count) { 'failed' } else { 'end' }) $corporateClock.ElapsedMilliseconds
    if ($DirectSuite) { Write-Host "Windows fixture cleanup: $($corporateClock.ElapsedMilliseconds) ms" }
    if ($temporaryEvidence) {
        try {
            if ($timeline) { Get-Content -LiteralPath $timeline | Write-Host }
        } catch { Write-Host 'Corporate timeline could not be printed.' }
        finally { Remove-Item -LiteralPath $temporaryEvidence -Recurse -Force -ErrorAction SilentlyContinue }
    }
    if ($embeddedEvidence) {
        if (!$acceptanceFailed -and !$cleanupErrors.Count) {
            try {
                # Emit only fixed phase names and durations written by the profile owner.
                $phasePattern = '\Aprivileged\t[^\t]+\t(batch-logon|profile-load|ordinary-process|job-drain-and-profile-release)\tend\t([0-9]{1,10})\t(?:0)?\z'
                Select-String -LiteralPath $timeline -Pattern $phasePattern -CaseSensitive | Select-Object -First 4 | ForEach-Object {
                    $fields = $_.Matches[0].Groups
                    Write-Host "Windows fixture $($fields[1].Value): $($fields[2].Value) ms"
                }
            } catch { Write-Host 'Windows fixture profile owner timings could not be read.' }
            try {
                $rpcSummary = [WindowsCorporateCapture]::ReadEmbeddedRpcSummary($timeline)
                if ($rpcSummary) { Write-Host $rpcSummary }
            } catch { Write-Host 'Embedded active RPC timing could not be read.' }
        }
        try {
            $launch = [WindowsCorporateCapture]::ReadEmbeddedLaunch($timeline)
            if ($launch) {
                $fields = $launch.Split("`t")
                Write-Host "Windows Embedded initial launch: result=$($fields[1]) elapsedMs=$($fields[2])"
            }
            $drain = [WindowsCorporateCapture]::ReadEmbeddedDrain($timeline)
            if ($drain) {
                $fields = $drain.Split("`t")
                Write-Host "Windows Embedded release: before=$($fields[1]) firstSampleRemaining=$($fields[2]) new=$($fields[3]) exitedMs=$($fields[4]) sampledMs=$($fields[5])"
            }
            $phases = [WindowsCorporateCapture]::ReadEmbeddedPhaseSummary($timeline)
            if ($phases) {
                $ms = $phases.Split("`t")
                $installLabel = if ($EmbeddedCheck -eq 'policy') { 'install B' } else { 'install A' }
                $driverLabel = if ($EmbeddedCheck -eq 'policy') { 'policy' } else { 'lifecycle' }
                Write-Host "Windows Embedded timings (ms): SDK install=$($ms[1]), registry preparation=$($ms[2]), $installLabel=$($ms[3]), $driverLabel=$($ms[4])"
            }
            $driver = [WindowsCorporateCapture]::ReadEmbeddedDriverSummary($timeline)
            if ($driver) {
                $ms = $driver.Split("`t")
                $detail = if ($EmbeddedCheck -ne 'policy') { ", SessionManager import=$($ms[5]), update=$($ms[6])" }
                Write-Host "Windows Embedded driver (ms): process inventory=$($ms[2]) ($($ms[1]) queries), endpoint inventory=$($ms[4]) ($($ms[3]) queries)$detail"
                $labels = @('A', 'B', 'sibling', 'reclaim', 'direct', 'restricted', 'ACL refusal', 'degraded', 'degraded Direct')
                $indices = switch ($EmbeddedCheck) { lifecycle { 0..3 } policy { 4..8 } default { 0..8 } }
                $times = foreach ($i in $indices) { "$($labels[$i])=$($ms[7 + 2 * $i])/$($ms[8 + 2 * $i])" }
                Write-Host "Windows Embedded foregrounds (first reply/lifetime ms): $($times -join ', ')"
            }
        } catch { Write-Host 'Embedded timing unavailable.' }
        if (($acceptanceFailed -or $cleanupErrors.Count) -and $HarnessCheck -eq 'direct') {
            try {
                $diagnostic = [WindowsCorporateCapture]::ReadProductDiagnostic($timeline)
                if ($diagnostic) { Write-Host "Windows installed Direct diagnostic (ordinary): $diagnostic" }
                else { Write-Host 'Windows installed Direct diagnostic unavailable.' }
            } catch { Write-Host 'Windows installed Direct diagnostic unavailable.' }
        } elseif ($acceptanceFailed -or $cleanupErrors.Count) {
            try {
                $diagnostics = @([WindowsCorporateCapture]::ReadEmbeddedDiagnostics($timeline))
                if (!$diagnostics.Count) { Write-Host 'Windows Embedded diagnostic unavailable.' }
                foreach ($row in $diagnostics) {
                    $fields = $row.Split("`t")
                    if ($fields[3] -ceq 'progress') { Write-Host "Windows Embedded last driver stage: $($fields[2])" }
                    else { Write-Host "Windows Embedded $($fields[1]) failure: stage=$($fields[2]) kind=$($fields[3]) line=$($fields[4]) column=$($fields[5]) status=$($fields[6])" }
                }
            } catch { Write-Host 'Windows Embedded diagnostic unavailable.' }
        }
        if ($acceptanceFailed -or $cleanupErrors.Count) { Write-Host "Protected Embedded diagnostics: $embeddedEvidence" }
        else { Remove-Item -LiteralPath $embeddedEvidence -Recurse -Force }
    }
    if ($cleanupErrors.Count) {
        $cleanupMessage = 'Windows acceptance cleanup failed: ' + ($cleanupErrors -join ' | ')
        if (!$Product -or !$acceptanceFailed) { throw $cleanupMessage }
        Write-Host $cleanupMessage
    }
}
