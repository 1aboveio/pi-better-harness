[CmdletBinding(DefaultParameterSetName='Provision')]
param(
    [Parameter(Mandatory,ParameterSetName='Provision')][string] $Packs,
    [Parameter(ParameterSetName='Provision')][switch] $Product,
    [Parameter(ParameterSetName='Provision')][switch] $CorporateProfile,
    [Parameter(ParameterSetName='Provision')][switch] $CorporateBaseline,
    [Parameter(ParameterSetName='Provision')][switch] $DirectOnly,
    [Parameter(ParameterSetName='Provision')][switch] $SealedRuntimeProbe,
    [Parameter(ParameterSetName='Provision')][switch] $C1Experiment,
    [Parameter(Mandatory,ParameterSetName='Peer')][string] $ObservePipeIn
)
$ErrorActionPreference = 'Stop'
if ($CorporateBaseline -and (!$Product -or !$CorporateProfile)) { throw 'CorporateBaseline requires Product and CorporateProfile.' }
if ($SealedRuntimeProbe -and $Product) { throw 'SealedRuntimeProbe requires the packaged staging fixture.' }
if ($C1Experiment -and (!$Product -or !$CorporateProfile -or $CorporateBaseline -or $DirectOnly)) { throw 'C1Experiment requires the current corporate product fixture.' }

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

function Initialize-FixtureVolume([string] $image) {
    $disk = Get-DiskImage -ImagePath $image | Get-Disk
    if (!$disk -or $disk.IsBoot -or $disk.IsSystem -or $disk.PartitionStyle -ne 'RAW') { throw 'Expected an empty test disk.' }
    $partition = $disk | Initialize-Disk -PartitionStyle GPT -PassThru | New-Partition -UseMaximumSize -AssignDriveLetter
    if (!$partition -or $partition.DiskNumber -ne $disk.Number) { throw 'Missing partition on the disposable test disk.' }
    $volume = $partition | Format-Volume -FileSystem NTFS -Confirm:$false
    if (!$volume.DriveLetter) { throw 'Missing isolated test volume drive letter.' }
    return "$($volume.DriveLetter):\"
}

function Read-FixtureAllowAce([string] $path, [Security.Principal.SecurityIdentifier] $sid, [int] $mask,
    [Security.AccessControl.AceFlags] $flags, [string] $label) {
    $sddl = (Get-Acl -LiteralPath $path).Sddl
    $descriptor = [Security.AccessControl.RawSecurityDescriptor]::new($sddl)
    $entries = @($descriptor.DiscretionaryAcl | Where-Object SecurityIdentifier -eq $sid)
    if ($entries.Count -ne 1 -or $entries[0].AceType -ne 'AccessAllowed' -or
        $entries[0].AccessMask -ne $mask -or $entries[0].AceFlags -ne $flags) {
        $observed = ($entries | ForEach-Object { '{0} mask=0x{1:x} flags=0x{2:x}' -f $_.AceType,$_.AccessMask,([int]$_.AceFlags) }) -join ', '
        throw ('{0}: expected one Allow ACE mask=0x{1:x} flags=0x{2:x}, found {3} [{4}].' -f $label,$mask,([int]$flags),$entries.Count,$observed)
    }
    Write-Host ('{0}: Allow mask=0x{1:x} flags=0x{2:x}' -f $label,$entries[0].AccessMask,([int]$entries[0].AceFlags))
    return $sddl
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
$password = ConvertTo-SecureString (([guid]::NewGuid().ToString('N')) + 'z9A!') -AsPlainText -Force
$user = New-LocalUser -Name $name -Password $password
$images = @()
$diskScript = $null
$peer = $null
$failure = $null
try {
    $root = Join-Path $env:PUBLIC ("pi-runtime-fixtures-" + [guid]::NewGuid())
    $scripts = New-Item -ItemType Directory -Path "$root/scripts" -Force
    Copy-Item "$PSScriptRoot/verify-windows-managed-artifact.mjs" $scripts.FullName
    Copy-Item $Packs "$root/packs" -Recurse
    Copy-Item (Get-Command node.exe).Source "$root/node.exe"
    Copy-Item "$PSScriptRoot/verify-windows-runtime-service.mjs" $scripts.FullName
    $exchange = New-Item -ItemType Directory -Path "$root/exchange"
    icacls.exe $exchange.FullName /grant ("*{0}:(OI)(CI)M" -f $user.SID.Value) | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'Could not create the test rendezvous.' }
    $credential = [pscredential]::new("$env:COMPUTERNAME\$name", $password)
    $modules = New-Item -ItemType Directory -Path "$root/node_modules"
    $npm = Join-Path (Split-Path (Get-Command npm.cmd).Source) 'node_modules/npm'
    Copy-Item $npm "$($modules.FullName)/npm" -Recurse
    if ($Product) {
        $productArgs = @('scripts/verify-windows-product.mjs','packs')
        if ($CorporateProfile) {
            $compareVolumeRoot = !$CorporateBaseline -and !$DirectOnly
            $image = Join-Path $env:TEMP ("pi-runtime-" + [guid]::NewGuid() + ".vhdx")
            $images += $image
            $commands = @("create vdisk file=`"$image`" maximum=6144 type=expandable",'attach vdisk')
            if ($compareVolumeRoot) {
                $rejectImage = Join-Path $env:TEMP ("pi-runtime-" + [guid]::NewGuid() + ".vhdx")
                $images += $rejectImage
                $commands += "create vdisk file=`"$rejectImage`" maximum=256 type=expandable",'attach vdisk'
            }
            $diskScript = $image + '.txt'
            $commands | Set-Content -Encoding ASCII $diskScript
            diskpart.exe /s $diskScript
            if ($LASTEXITCODE -ne 0) { throw 'Could not create disposable test disks.' }
            $volumeRoot = Initialize-FixtureVolume $image
            $volumeAcl = [Security.AccessControl.DirectorySecurity]::new()
            $volumeAcl.SetAccessRuleProtection($true,$false)
            foreach ($principal in @('S-1-5-32-544','S-1-5-18',$user.SID.Value)) {
                $id = [Security.Principal.SecurityIdentifier]::new($principal)
                $volumeAcl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($id,'FullControl','ContainerInherit,ObjectInherit','None','Allow'))
            }
            $volumeAcl.SetOwner([Security.Principal.SecurityIdentifier]::new('S-1-5-32-544'))
            Set-Acl -LiteralPath $volumeRoot -AclObject $volumeAcl
            [IO.File]::WriteAllText("$root/corporate-cache.txt",(Join-Path $volumeRoot 'runtime'))
            if ($compareVolumeRoot) {
                $rejectRoot = Initialize-FixtureVolume $rejectImage
                $drive = [IO.DriveInfo]::new($rejectRoot)
                if ($rejectRoot -eq $volumeRoot -or $drive.DriveType -ne 'Fixed' -or $drive.DriveFormat -ne 'NTFS') {
                    throw 'Expected a separate fixed NTFS volume for the untrusted volume-root ACE.'
                }
                $peerPassword = ConvertTo-SecureString (([guid]::NewGuid().ToString('N')) + 'z9A!') -AsPlainText -Force
                $peer = New-LocalUser -Name 'Pi ACL Peer Test' -Password $peerPassword
                # FileSystemAccessRule adds SYNCHRONIZE to Allow rules. Insert the exact mask in the raw DACL.
                $descriptor = [Security.AccessControl.RawSecurityDescriptor]::new((Get-Acl -LiteralPath $volumeRoot).Sddl)
                $ace = [Security.AccessControl.CommonAce]::new('None','AccessAllowed',0x4,$peer.SID,$false,$null)
                $descriptor.DiscretionaryAcl.InsertAce($descriptor.DiscretionaryAcl.Count,$ace)
                $rejectAcl = [Security.AccessControl.DirectorySecurity]::new()
                $rejectAcl.SetSecurityDescriptorSddlForm($descriptor.GetSddlForm('Owner,Access'),'Owner,Access')
                Set-Acl -LiteralPath $rejectRoot -AclObject $rejectAcl
                $rejectCache = New-Item -ItemType Directory -Path (Join-Path $rejectRoot 'runtime')
                [IO.File]::WriteAllText("$root/corporate-volume-cache.txt",$rejectCache.FullName)
                $rejectBefore = Read-FixtureAllowAce $rejectRoot $peer.SID 0x4 'None' 'Fixed NTFS root, live peer before'
                $productArgs += '--compare-volume-root'
            }
            # Initialize only the disposable account's profile, then lock a synthetic ancestor.
            $init = Start-Process "$env:WINDIR\System32\whoami.exe" -Credential $credential -LoadUserProfile -WorkingDirectory $root -Wait -PassThru
            if ($init.ExitCode -ne 0) { throw 'Could not initialize test profile.' }
            $profilePath = (Get-CimInstance Win32_UserProfile | Where-Object SID -eq $user.SID.Value).LocalPath
            if (!$profilePath) { throw 'Missing disposable profile.' }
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
            $autoBefore = Read-FixtureAllowAce $autoPolicy.FullName $unknown 0x1201bf 'ObjectInherit,ContainerInherit' 'Synthetic Auto ancestor before'
            if ($C1Experiment) {
                # Only the disposable child has a protected DACL. The tested ancestor keeps its inheritable grant.
                $profileChild = New-Item -ItemType Directory -Path (Join-Path $autoPolicy.FullName 'c1-private')
                Set-Acl -LiteralPath $profileChild.FullName -AclObject $volumeAcl
                $profileChildBefore = Get-Acl -LiteralPath $profileChild.FullName
                if (!$profileChildBefore.AreAccessRulesProtected) { throw 'Expected a protected C1 profile child.' }
                $volumeChildBefore = (Get-Acl -LiteralPath $rejectCache.FullName).Sddl
                [IO.File]::WriteAllText("$root/corporate-c1-profile-child.txt",$profileChild.FullName)
                $experiments = New-Item -ItemType Directory -Path "$scripts/experiments"
                Copy-Item "$PSScriptRoot/experiments/c1-artifact.mjs","$PSScriptRoot/experiments/c1-windows-probe.mjs" $experiments.FullName
                Copy-Item "$PSScriptRoot/experiments/loader-boundary-comparison.mjs" $experiments.FullName
                Copy-Item "$PSScriptRoot/experiments/trusted-bootstrap-probe.mjs" $experiments.FullName
                Copy-Item "$PSScriptRoot/experiments/managed-entry-probe.mjs" $experiments.FullName
                $fixtureServer = Join-Path $root 'packages/pi-better-server'
                $fixtureFormat = New-Item -ItemType Directory -Path "$fixtureServer/scripts/private-runtime" -Force
                $fixtureStartup = New-Item -ItemType Directory -Path "$fixtureServer/src/startup" -Force
                $repoServer = Join-Path $PSScriptRoot '../packages/pi-better-server'
                Copy-Item "$repoServer/src/startup/artifact.ts" $fixtureStartup.FullName
                Copy-Item "$repoServer/scripts/private-runtime/format.ts","$repoServer/scripts/private-runtime/package.json","$repoServer/scripts/private-runtime/package-lock.json" $fixtureFormat.FullName
                $productArgs += '--c1-experiment'
            }
            $productArgs += '--corporate-profile','--batch-session'
            if ($CorporateBaseline) { $productArgs += '--baseline' }
        }
        Copy-Item "$PSScriptRoot/verify-windows-product.mjs" $scripts.FullName
        $fixtures = New-Item -ItemType Directory -Path "$scripts/fixtures"
        $support = New-Item -ItemType Directory -Path "$root/packages/pi-better-server/test/support" -Force
        Copy-Item "$PSScriptRoot/fixtures/windows-public-tools.mjs","$PSScriptRoot/fixtures/direct-background-tools.mjs","$PSScriptRoot/fixtures/subagent-console.ps1" $fixtures.FullName
        Copy-Item "$PSScriptRoot/fixtures/windows-auto-subagents.mjs" $fixtures.FullName
        Copy-Item "$PSScriptRoot/fixtures/startup-runtime-profile.mjs" $fixtures.FullName
        Copy-Item "$PSScriptRoot/fixtures/windows-doctor-policy.mjs","$PSScriptRoot/fixtures/windows-doctor-policy.installed.mjs" $fixtures.FullName
        Copy-Item "$PSScriptRoot/../packages/pi-better-server/test/support/subagent-offline-model.ts" $support.FullName
        Copy-Item "$PSScriptRoot/smoke-subagent-bootstrap.mjs" $scripts.FullName
        Copy-Item "$PSScriptRoot/smoke-direct-subagents.mjs" $scripts.FullName
        Copy-Item "$PSScriptRoot/fixtures/subagent-console.mjs" $fixtures.FullName
        Copy-Item "$PSScriptRoot/../packages/pi-better-server/package.json" "$root/packages/pi-better-server"
        if ($DirectOnly) { $productArgs += '--direct-only' }
        $child = Start-Process "$root/node.exe" -Credential $credential -LoadUserProfile -WorkingDirectory $root -Wait -PassThru `
            -ArgumentList $productArgs -RedirectStandardOutput "$root/out.log" -RedirectStandardError "$root/err.log"
        if ($CorporateProfile) {
            try {
                if ($peer) {
                    $rejectAfter = Read-FixtureAllowAce $rejectRoot $peer.SID 0x4 'None' 'Fixed NTFS root, live peer after'
                    if ($rejectAfter -ne $rejectBefore) { throw 'Fixed NTFS fixture root ACL changed.' }
                }
                $autoAfter = Read-FixtureAllowAce $autoPolicy.FullName $unknown 0x1201bf 'ObjectInherit,ContainerInherit' 'Synthetic Auto ancestor after'
                if ($autoAfter -ne $autoBefore -or (Get-Acl $policy.FullName).Sddl -ne $before) { throw 'Corporate profile fixture ACL changed.' }
                if ($C1Experiment) {
                    if ((Get-Acl -LiteralPath $profileChild.FullName).Sddl -ne $profileChildBefore.Sddl -or
                        (Get-Acl -LiteralPath $rejectCache.FullName).Sddl -ne $volumeChildBefore) { throw 'C1 fixture child ACL changed.' }
                    Write-Host 'C1 fixture child ACLs were unchanged.'
                }
            } catch {
                if ($child.ExitCode -eq 0) { throw }
                Write-Host "Post-run ACL verification also failed: $($_.Exception.Message)"
            }
        }
        if ($child.ExitCode -ne 0) { throw "Installed Windows public tools exited $($child.ExitCode)." }
        return
    }
    $artifactArgs = @('scripts/verify-windows-managed-artifact.mjs','packs')
    if ($SealedRuntimeProbe) {
        Copy-Item "$PSScriptRoot/fixtures/sealed-runtime-probe.mjs" $scripts.FullName
        $artifactArgs += '--sealed-runtime-probe'
    }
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
    $failure = $_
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
    if (Test-Path "$root/out.log") { Get-Content "$root/out.log" }
    if (Test-Path "$root/err.log") { Get-Content "$root/err.log" }
    $cleanupErrors = @()
    foreach ($account in @($user,$peer)) {
        if ($account) { Remove-LocalUser -SID $account.SID -ErrorAction Continue -ErrorVariable +cleanupErrors }
    }
    foreach ($image in $images) {
        try {
            if (Test-Path -LiteralPath $image) {
                if ((Get-DiskImage -ImagePath $image).Attached) { Dismount-DiskImage -ImagePath $image }
                Remove-Item -LiteralPath $image
            }
        } catch { $cleanupErrors += $_ }
    }
    try {
        if ($diskScript -and (Test-Path -LiteralPath $diskScript)) { Remove-Item -LiteralPath $diskScript }
    } catch { $cleanupErrors += $_ }
    if ($root -and (Test-Path $root)) { Remove-Item -LiteralPath $root -Recurse -Force -ErrorAction Continue }
    foreach ($errorRecord in $cleanupErrors) { Write-Host "Windows fixture cleanup failed: $($errorRecord.Exception.Message)" }
    if ($cleanupErrors.Count -and !$failure) { throw 'Could not clean up the Windows fixture. See cleanup errors above.' }
}
