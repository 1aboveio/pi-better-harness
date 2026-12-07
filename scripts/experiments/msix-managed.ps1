# Sourced only by the opt-in MSIX placement fixture on the disposable runner.
function New-MsixFixtureVolume([string] $image, [string] $diskLog) {
    $commands = "$image.txt"
    @("create vdisk file=`"$image`" maximum=4096 type=expandable", 'attach vdisk') | Set-Content -LiteralPath $commands -Encoding ASCII
    Invoke-SdkTool "$env:WINDIR\System32\diskpart.exe" @('/s', $commands) $diskLog
    $path = Initialize-FixtureVolume $image
    $volume = [IO.DriveInfo]::new($path)
    if ($volume.DriveType -ne 'Fixed' -or $volume.DriveFormat -ne 'NTFS') { throw "Expected a fixed NTFS volume at $path." }
    return $path
}

function Set-MsixFixtureAcl([string] $path, [Security.Principal.SecurityIdentifier] $userSid,
    [Security.Principal.SecurityIdentifier] $extraSid, [int] $mask, [Security.AccessControl.AceFlags] $flags) {
    $acl = [Security.AccessControl.DirectorySecurity]::new()
    $acl.SetAccessRuleProtection($true, $false)
    $adminSid = [Security.Principal.SecurityIdentifier]::new('S-1-5-32-544')
    $acl.SetOwner($adminSid)
    foreach ($principal in @($adminSid, [Security.Principal.SecurityIdentifier]::new('S-1-5-18'), $userSid)) {
        $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($principal, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow'))
    }
    if ($extraSid) {
        # FileSystemAccessRule would add SYNCHRONIZE to the exact Allow mask.
        $raw = [Security.AccessControl.RawSecurityDescriptor]::new($acl.GetSecurityDescriptorSddlForm('Owner,Access'))
        $raw.DiscretionaryAcl.InsertAce($raw.DiscretionaryAcl.Count,
            [Security.AccessControl.CommonAce]::new($flags, 'AccessAllowed', $mask, $extraSid, $false, $null))
        $acl.SetSecurityDescriptorSddlForm($raw.GetSddlForm('Owner,Access'), 'Owner,Access')
    }
    Set-Acl -LiteralPath $path -AclObject $acl
}

function Assert-MsixFixtureAcl($layout) {
    if ($layout.extraSid) {
        $null = Read-FixtureAllowAce $layout.anchor $layout.extraSid $layout.mask $layout.flags $layout.name
    }
    $stateAcl = Get-Acl -LiteralPath $layout.state
    if (!$stateAcl.AreAccessRulesProtected) { throw "Expected a protected private state root at $($layout.state)." }
    return @((Get-Acl -LiteralPath $layout.anchor).Sddl, $stateAcl.Sddl)
}

function Invoke-MsixManagedNode([string] $exe, [string] $workingDirectory, [string] $logPrefix, [string] $arguments,
    [int] $deadline, [pscredential] $ordinaryCredential) {
    $stdout = "$logPrefix.stdout.log"
    $stderr = "$logPrefix.stderr.log"
    $launch = @{ FilePath = $exe; ArgumentList = "--no-global-search-paths --no-compilation-cache $arguments";
        WorkingDirectory = $workingDirectory; PassThru = $true; RedirectStandardOutput = $stdout; RedirectStandardError = $stderr }
    if ($ordinaryCredential) { $launch.Credential = $ordinaryCredential; $launch.LoadUserProfile = $true }
    $process = Start-Process @launch
    try {
        $null = $process.Handle
        if (!$process.WaitForExit($deadline)) { throw "Managed fixture timed out. See $stdout and $stderr." }
        if ($process.ExitCode -ne 0) { throw "Managed fixture exited $($process.ExitCode). See the failure record from $stdout and $stderr." }
    } finally {
        if (!$process.HasExited) {
            try { $process.Kill(); if (!$process.WaitForExit(5000)) { throw 'Process did not exit.' } }
            catch { Write-Observation 'cleanup-failure' @{ step = "terminate $logPrefix"; message = $_.Exception.Message } }
        }
        $process.Dispose()
        Write-PackagedLog 'msix-managed' $stdout
        Write-PackagedLog 'msix-managed' $stderr
    }
}

function Invoke-MsixManagedCases([string] $exe, [string] $foreground, [string] $root, [string] $install,
    [string] $alias, [string] $fullName, [string] $sid, [string] $manifestSha256, $layouts, [pscredential] $credential,
    [string] $phase, [string] $version, [string] $versionSha256) {
    $failure = $null
    foreach ($layout in $layouts) {
        $case = $layout.name
        $logName = if ($phase) { "managed-$phase-$case" } else { "managed-$case" }
        $before = $null
        try {
            $before = Assert-MsixFixtureAcl $layout
            # Appending a dot avoids quoting a trailing backslash on a drive root.
            $anchor = $layout.anchor.TrimEnd('\') + '\.'
            $nodeArgs = "msix-managed.mjs run `"$($layout.state)`" `"$install`" $fullName `"$alias`" $case `"$anchor`" $sid $manifestSha256"
            if ($phase) { $nodeArgs += " $phase $version $versionSha256" }
            Invoke-MsixManagedNode $exe $foreground (Join-Path $root $logName) $nodeArgs 360000 $credential
        } catch {
            if (!$failure) { $failure = $_ }
            Write-Observation 'managed-case-failure' @{ case = $case; phase = $phase; message = $_.Exception.Message }
        } finally {
            if ($before) {
                try {
                    $after = Assert-MsixFixtureAcl $layout
                    if ($before[0] -ne $after[0] -or $before[1] -ne $after[1]) { throw "Fixture ACL changed for $case." }
                } catch {
                    if (!$failure) { $failure = $_ }
                    Write-Observation 'managed-acl-failure' @{ case = $case; phase = $phase; message = $_.Exception.Message }
                }
            }
        }
    }
    if ($failure) { throw $failure }
}

function Invoke-MsixPackageTransition([string] $phase, [string] $worker, [string] $root, [string] $sid,
    [string] $family, [pscredential] $credential) {
    $stdout = Join-Path $root "package-$phase.stdout.log"
    $stderr = Join-Path $root "package-$phase.stderr.log"
    $argsLine = "-NoLogo -NoProfile -NonInteractive -STA -File `"$worker`" -ProbeSid $sid -PackageName $PackageName -Thumbprint $Thumbprint -PackageTransition $phase -ExpectedFamily $family"
    $process = Start-Process "$env:WINDIR\System32\WindowsPowerShell\v1.0\powershell.exe" `
        -Credential $credential -LoadUserProfile -WorkingDirectory $root -PassThru -ArgumentList $argsLine `
        -RedirectStandardOutput $stdout -RedirectStandardError $stderr
    try {
        $null = $process.Handle
        if (!$process.WaitForExit(180000)) { throw "Ordinary-user $phase timed out. See $stdout and $stderr." }
        if ($process.ExitCode -ne 0) { throw "Ordinary-user $phase failed. See probe-failure and stderr in $stdout and $stderr." }
    } finally {
        Invoke-FixtureCleanup "finish the ordinary-user $phase worker" {
            try {
                if (!$process.HasExited) {
                    $process.Kill()
                    if (!$process.WaitForExit(10000)) { throw 'Package transition worker did not exit after termination.' }
                }
            } finally { $process.Dispose() }
        }
        Write-PackagedLog $phase $stdout
        Write-PackagedLog $phase $stderr
    }
}

function Assert-MsixTransitionAcls($layouts, $initialAcls, [string] $phase) {
    foreach ($layout in $layouts) {
        $after = Assert-MsixFixtureAcl $layout
        $before = $initialAcls[$layout.name]
        if ($after[0] -cne $before[0] -or $after[1] -cne $before[1]) {
            throw "Fixture ACL changed for $($layout.name) during $phase. Anchor: $($after[0]). State: $($after[1])."
        }
        Write-Observation 'managed-transition-acl' @{ phase = $phase; case = $layout.name; anchorSddl = $after[0]; stateSddl = $after[1] }
    }
}

function Invoke-MsixManagedUpgrade([string] $exe, [string] $foreground, [string] $root, [string] $alias,
    [string] $sid, [string] $manifestSha256, $layouts, [pscredential] $credential,
    [string] $family, [hashtable] $versionPins, [string] $worker, [string] $profilePath) {
    $initialAcls = @{}
    $packageData = Join-Path $profilePath 'AppData\Local\Packages'
    foreach ($layout in $layouts) {
        $state = [IO.Path]::GetFullPath($layout.state)
        if ($state -eq $packageData -or $state.StartsWith("$packageData\", [StringComparison]::OrdinalIgnoreCase)) {
            throw "Expected private state outside package-managed storage, got $state."
        }
        $initialAcls[$layout.name] = Assert-MsixFixtureAcl $layout
        Write-Observation 'retained-state-layout' @{ case = $layout.name; state = $state; anchor = $layout.anchor; packageData = $packageData }
    }
    $failure = $null
    foreach ($phase in @('baseline', 'upgrade', 'rollback')) {
        try {
            if ($phase -ne 'baseline') {
                Invoke-MsixPackageTransition $phase $worker $root $sid $family $credential
                Assert-MsixTransitionAcls $layouts $initialAcls "$phase-registration"
            }
            $version = if ($phase -eq 'upgrade') { '2.0.0.0' } else { '1.0.0.0' }
            $package = Assert-TransitionRegistration @(Get-AppxPackage -User $sid -Name $PackageName) $version $family
            Invoke-MsixManagedCases $exe $foreground $root $package.InstallLocation $alias $package.PackageFullName `
                $sid $manifestSha256 $layouts $credential $phase $version $versionPins[$version]
        } catch {
            $failure = $_
            Write-Observation 'managed-transition-failure' @{ phase = $phase; message = $_.Exception.Message }
        } finally {
            try { Assert-MsixTransitionAcls $layouts $initialAcls $phase }
            catch {
                if (!$failure) { $failure = $_ }
                Write-Observation 'managed-acl-failure' @{ phase = $phase; message = $_.Exception.Message }
            }
        }
        if ($failure) { throw $failure }
    }
}
