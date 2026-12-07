[CmdletBinding()]
param(
    [string] $ProbeSid,
    [string] $PackageName,
    [string] $Thumbprint,
    [string] $ManagedPacks,
    [switch] $ManagedUpgrade,
    [ValidateSet('upgrade', 'rollback')][string] $PackageTransition,
    [string] $ExpectedFamily
)
$ErrorActionPreference = 'Stop'
if ($ManagedUpgrade -and (!$ManagedPacks -or $ProbeSid)) { throw '-ManagedUpgrade requires -ManagedPacks on the provisioning entry point.' }
if ($PackageTransition -and (!$ProbeSid -or !$ExpectedFamily)) { throw 'Package transitions require the ordinary-user worker and the baseline package family.' }

# These are the win32-x64 pins in packages/pi-better-server/scripts/private-runtime/format.ts.
$nodeVersion = '24.14.1'
$archiveSha256 = '6e50ce5498c0cebc20fd39ab3ff5df836ed2f8a31aa093cecad8497cff126d70'
$nodeSha256 = '58e74bf02fc5bbacc41dcb8bef089961cd5bddd37830b87784e4fc624d145d1f'
$applicationId = 'Placement'

function Write-Observation([string] $event, [hashtable] $data) {
    $data.event = $event
    Write-Host ($data | ConvertTo-Json -Compress)
}

function Assert-Hash([string] $path, [string] $expected) {
    $actual = (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash
    if ($actual -ne $expected) { throw "SHA-256 mismatch for $path (expected $expected, got $actual)." }
    Write-Observation 'sha256' @{ path = $path; hash = $actual }
}

function Assert-WriteDenied([string] $operation, [string] $path, [scriptblock] $attempt) {
    try { & $attempt $path }
    catch {
        $cause = $_.Exception.GetBaseException()
        if ($cause -isnot [UnauthorizedAccessException] -or $cause.HResult -ne -2147024891) { throw }
        Write-Observation 'write-denied' @{ operation = $operation; path = $path; hresult = '0x80070005' }
        return
    }
    throw "Ordinary user was granted $operation on $path."
}

function Assert-PackagedResult([string] $case, [string] $path, [string] $log, [int] $pidFromLaunch,
    [string] $sid, [int] $sessionId, [string] $packageFullName) {
    $result = Get-Content -LiteralPath $path -Raw | ConvertFrom-StringData
    $result.case = $case
    Write-Observation 'packaged-processes' $result
    if ($result.launcherPid -ne "$pidFromLaunch" -or $result.sid -ne $sid -or $result.sessionId -ne "$sessionId" -or
        $result.packageFullName -ne $packageFullName) {
        throw 'Launcher PID, ordinary-user SID, session or package identity did not match the request.'
    }
    if ($result.exitCode -ne '0' -or $result.nodePackageFullName -ne $packageFullName -or [int] $result.nodePid -le 0) {
        throw "Packaged Node fixture failed (exit $($result.exitCode)). See $log for Node and launcher evidence."
    }
    return $result
}

function Write-PackagedLog([string] $case, [string] $path) {
    try {
        if (Test-Path -LiteralPath $path) {
            Write-Host "--- $(Split-Path -Leaf $path) ---"
            Get-Content -LiteralPath $path -Tail 30 | ForEach-Object { Write-Host $_ }
        }
    } catch {
        Write-Observation 'packaged-log-unavailable' @{ case = $case; path = $path; message = $_.Exception.Message }
    }
}

function Assert-TransitionRegistration($packages, [version] $expectedVersion, [string] $family) {
    if ($packages.Count -ne 1) { throw "Expected one registration for $PackageName, got $($packages.Count)." }
    $package = $packages[0]
    $fullName = '{0}_{1}_x64__{2}' -f $PackageName, $expectedVersion, $package.PublisherId
    $install = Join-Path (Join-Path $env:ProgramFiles 'WindowsApps') $fullName
    if ($package.Version -ne $expectedVersion -or $package.PackageFamilyName -ne $family -or
        $package.PackageFullName -ne $fullName -or $package.Publisher -ne "CN=$PackageName" -or
        $package.InstallLocation -ne $install -or $package.IsDevelopmentMode -or $package.Status -ne 'Ok') {
        throw "Expected healthy $fullName in $family at $install, got $($package.PackageFullName) at $($package.InstallLocation) ($($package.Status))."
    }
    return $package
}

function Get-ManagedProtectedFiles([string] $install) {
    foreach ($path in @('runtime/src/cli.ts', 'runtime/src/server.ts', 'runtime/node_modules/@earendil-works/pi-coding-agent/dist/index.js',
        'runtime/node_modules/@koromix/koffi-win32-x64/win32_x64/koffi.node')) {
        Join-Path $install $path
    }
    $versionModule = Join-Path $install 'msix-managed-version.mjs'
    if (Test-Path -LiteralPath $versionModule) { $versionModule }
}

if ($env:OS -ne 'Windows_NT' -or ![Environment]::Is64BitProcess -or $PSVersionTable.PSEdition -ne 'Desktop') {
    throw 'MSIX placement requires native x64 Windows PowerShell on the hosted Windows runner.'
}

$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$principal = [Security.Principal.WindowsPrincipal]::new($identity)
$isAdmin = $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)

if ($ProbeSid) {
    $stage = 'verify ordinary-user token and signing trust'
    try {
        if ($identity.User.Value -ne $ProbeSid -or $isAdmin -or $identity.Groups.Value -contains 'S-1-5-32-544') {
            throw 'Expected the disposable ordinary local user without Administrators group membership.'
        }
        Write-Observation 'ordinary-user' @{ account = $identity.Name; sid = $ProbeSid; administrator = $isAdmin }
        $trusted = Get-Item -LiteralPath "Cert:\LocalMachine\TrustedPeople\$Thumbprint"
        if ($trusted.HasPrivateKey -or $trusted.Subject -ne "CN=$PackageName") {
            throw 'Expected the public leaf for this fixture in LocalMachine TrustedPeople.'
        }
        Write-Observation 'preprovisioned-trust' @{ subject = $trusted.Subject; thumbprint = $trusted.Thumbprint; store = 'LocalMachine\TrustedPeople' }

        if ($PackageTransition) {
            $stage = "verify registration before $PackageTransition"
            $previousVersion, $nextVersion = if ($PackageTransition -eq 'upgrade') { '1.0.0.0', '2.0.0.0' } else { '2.0.0.0', '1.0.0.0' }
            $previous = Assert-TransitionRegistration @(Get-AppxPackage -Name $PackageName) $previousVersion $ExpectedFamily
            $stage = "install $nextVersion as the ordinary user"
            if ($PackageTransition -eq 'upgrade') {
                $route = 'Add-AppxPackage'
                Add-AppxPackage -Path (Join-Path $PSScriptRoot 'placement-v2.msix')
            } else {
                $route = 'Add-AppxPackage -ForceUpdateFromAnyVersion'
                Add-AppxPackage -Path (Join-Path $PSScriptRoot 'placement.msix') -ForceUpdateFromAnyVersion
            }
            $stage = "verify registration after $PackageTransition"
            $next = Assert-TransitionRegistration @(Get-AppxPackage -Name $PackageName) $nextVersion $ExpectedFamily
            Write-Observation 'package-transition' @{
                phase = $PackageTransition; route = $route; from = $previous.PackageFullName; to = $next.PackageFullName
                family = $next.PackageFamilyName; publisher = $next.Publisher; signatureKind = [string] $next.SignatureKind
                install = $next.InstallLocation; sid = $ProbeSid
            }

            $stage = "verify alias and payload protection after $PackageTransition"
            $localAppData = [Environment]::GetFolderPath('LocalApplicationData')
            $aliasItem = Get-Item -LiteralPath (Join-Path $localAppData "Microsoft\WindowsApps\$PackageName.exe") -Force
            if ($aliasItem.PSIsContainer -or !($aliasItem.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
                throw "Expected a Windows-provisioned AppExecutionAlias at $($aliasItem.FullName)."
            }
            Write-Observation 'alias-discovered' @{ phase = $PackageTransition; path = $aliasItem.FullName; attributes = [string] $aliasItem.Attributes }
            $protectedFiles = @((Join-Path $next.InstallLocation 'node.exe'), (Join-Path $next.InstallLocation 'placement.exe'))
            $protectedFiles += @(Get-ManagedProtectedFiles $next.InstallLocation)
            foreach ($path in $protectedFiles) {
                Assert-WriteDenied 'open for write' $path {
                    param($target)
                    [IO.File]::Open($target, 'Open', 'Write', 'ReadWrite').Dispose()
                }
            }
            return
        }

        $stage = 'register pretrusted MSIX for the ordinary user'
        Add-AppxPackage -Path (Join-Path $PSScriptRoot 'placement.msix')

        $stage = 'inspect registration and WindowsApps installation'
        $packages = @(Get-AppxPackage -Name $PackageName)
        if ($packages.Count -ne 1) { throw "Expected one registration for $PackageName, got $($packages.Count)." }
        $package = $packages[0]
        $install = $package.InstallLocation
        Write-Observation 'registration' @{
            fullName = $package.PackageFullName; publisher = $package.Publisher; status = [string] $package.Status
            signatureKind = [string] $package.SignatureKind; location = $install; developmentMode = $package.IsDevelopmentMode
        }
        $windowsApps = Join-Path $env:ProgramFiles 'WindowsApps'
        if ($install -ne (Join-Path $windowsApps $package.PackageFullName) -or $package.Publisher -ne $trusted.Subject -or
            $package.IsDevelopmentMode -or $package.Status -ne 'Ok') {
            throw 'Expected a healthy signed registration at the hosted runner default WindowsApps location.'
        }
        $metadata = Join-Path $install 'package.json'
        $node = Join-Path $install 'node.exe'
        $entry = Join-Path $install 'msix-placement.mjs'
        $installedLauncher = Join-Path $install 'placement.exe'
        foreach ($path in @($windowsApps, $install, $metadata, $node, $entry, $installedLauncher)) {
            try {
                $acl = Get-Acl -LiteralPath $path
                Write-Observation 'acl' @{ path = $path; sddl = $acl.Sddl }
            } catch {
                # Security-descriptor access can differ from file data access. Test the latter separately.
                Write-Observation 'acl-unavailable' @{ path = $path; message = $_.Exception.Message }
            }
        }

        $stage = 'read and verify installed payload'
        Assert-Hash $node $nodeSha256
        $marker = (Get-Content -LiteralPath $metadata -Raw | ConvertFrom-Json).marker
        if ($marker -ne 'pi-msix-placement') { throw 'Installed package.json marker mismatch.' }
        Write-Observation 'metadata-read' @{ path = $metadata; marker = $marker }

        $stage = 'verify user state is writable and packaged payload is protected'
        $state = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) $PackageName
        New-Item -ItemType Directory -Path $state | Out-Null
        $control = Join-Path $state 'write-control.txt'
        [IO.File]::WriteAllText($control, $marker)
        if ([IO.File]::ReadAllText($control) -ne $marker) { throw 'User state write control failed.' }
        Write-Observation 'user-state-write' @{ path = $control }
        $protectedFiles = @($metadata, $node, $entry, $installedLauncher)
        if (Test-Path -LiteralPath (Join-Path $install 'runtime/manifest.json')) {
            $protectedFiles += @(Get-ManagedProtectedFiles $install)
        }
        foreach ($path in $protectedFiles) {
            Assert-WriteDenied 'open for write' $path {
                param($target)
                [IO.File]::Open($target, 'Open', 'Write', 'ReadWrite').Dispose()
            }
        }
        Assert-WriteDenied 'create file' (Join-Path $install "$PackageName.txt") {
            param($target)
            [IO.File]::Open($target, 'CreateNew', 'Write', 'None').Dispose()
        }
        Assert-WriteDenied 'create directory' (Join-Path $install $PackageName) {
            param($target)
            $null = [IO.Directory]::CreateDirectory($target)
        }

        $stage = 'direct unpackaged launch control'
        $directStep = $stage
        $directFailure = $null
        $clock = [Diagnostics.Stopwatch]::StartNew()
        $outcome = 'failed'
        try {
            $start = [Diagnostics.ProcessStartInfo]::new($node, '--version')
            $start.UseShellExecute = $false
            $start.WorkingDirectory = $state
            foreach ($variable in @('NODE_OPTIONS', 'NODE_PATH', 'NODE_COMPILE_CACHE', 'NODE_V8_COVERAGE')) {
                $start.EnvironmentVariables.Remove($variable)
            }
            try { $direct = [Diagnostics.Process]::Start($start) }
            catch {
                $cause = $_.Exception.GetBaseException()
                if ($cause -isnot [ComponentModel.Win32Exception] -or $cause.NativeErrorCode -ne 5) { throw }
                $outcome = 'access-denied'
                Write-Observation 'direct-refusal' @{ path = $node; win32Error = $cause.NativeErrorCode; message = $cause.Message }
            }
            if ($direct) {
                try {
                    if (!$direct.WaitForExit(5000)) { $direct.Kill() }
                } finally { $direct.Dispose() }
                throw 'Direct unpackaged CreateProcess unexpectedly launched the installed node.exe.'
            }
        } catch {
            $directFailure = $_
            Write-Observation 'direct-control-failure' @{ message = $_.Exception.Message }
        } finally {
            Write-Observation 'case-result' @{ case = 'direct'; outcome = $outcome; elapsedMs = $clock.ElapsedMilliseconds }
        }

        $stage = 'activate and verify the registered desktop application'
        $activationStep = $stage
        $activationFailure = $null
        $clock.Restart()
        $outcome = 'failed'
        $phase = 'prepare'
        $aumid = "$($package.PackageFamilyName)!$applicationId"
        $sessionId = [Diagnostics.Process]::GetCurrentProcess().SessionId
        $localAppData = [Environment]::GetFolderPath('LocalApplicationData')
        $appState = Join-Path $localAppData "Packages\$($package.PackageFamilyName)\LocalState"
        $resultPath = Join-Path $appState 'placement.result'
        $activationLog = Join-Path $appState 'placement.log'
        try {
            # Reuse the fixture assembly's COM binding under the ordinary-user token.
            $null = [Reflection.Assembly]::LoadFrom((Join-Path $PSScriptRoot 'placement.exe'))
            Write-Observation 'activation-request' @{
                aumid = $aumid; sid = $ProbeSid; sessionId = $sessionId; userInteractive = [Environment]::UserInteractive
                desktop = $env:SESSIONNAME; log = $activationLog
            }
            $phase = 'activate'
            $activatedPid = [MsixPlacement]::Activate($aumid)
            if (!$activatedPid) { throw 'Activation returned no application PID.' }
            Write-Observation 'activation-accepted' @{ aumid = $aumid; pid = $activatedPid; elapsedMs = $clock.ElapsedMilliseconds }

            $phase = 'await packaged result'
            $resultClock = [Diagnostics.Stopwatch]::StartNew()
            while (![IO.File]::Exists($resultPath) -and $resultClock.ElapsedMilliseconds -lt 30000) {
                Start-Sleep -Milliseconds 250
            }
            if (![IO.File]::Exists($resultPath)) { throw "Activation returned PID $activatedPid but no packaged result appeared within 30 seconds at $resultPath." }
            $phase = 'verify packaged result'
            $null = Assert-PackagedResult 'activation' $resultPath $activationLog $activatedPid $ProbeSid $sessionId $package.PackageFullName
            $outcome = 'passed'
        } catch {
            $cause = $_.Exception.GetBaseException()
            Write-Observation 'activation-failure' @{
                aumid = $aumid; phase = $phase; message = $cause.Message; hresult = ('0x{0:X8}' -f $cause.HResult); log = $activationLog
            }
            if ($phase -eq 'activate' -and $cause -is [Runtime.InteropServices.COMException] -and
                $cause.HResult -eq -2147024891 -and $cause.Message.StartsWith('CoCreateInstance(ApplicationActivationManager) failed:')) {
                $outcome = 'session-refused'
            } else {
                $activationFailure = $_
            }
        } finally {
            Write-Observation 'case-result' @{ case = 'activation'; outcome = $outcome; elapsedMs = $clock.ElapsedMilliseconds }
            Write-PackagedLog 'activation' $activationLog
        }

        $stage = 'launch and verify the packaged command via AppExecutionAlias'
        $aliasFailure = $null
        $aliasCleanupFailure = $null
        $aliasProcess = $null
        $aliasLog = Join-Path $appState 'placement-alias.log'
        $aliasResultPath = Join-Path $appState 'placement-alias.result'
        # The alternate-credential worker can inherit the runner's PATH. Use this user's OS-created link directly.
        $aliasPath = Join-Path $localAppData "Microsoft\WindowsApps\$PackageName.exe"
        $clock.Restart()
        $outcome = 'failed'
        $phase = 'discover user AppExecutionAlias'
        try {
            Write-Observation 'alias-request' @{ path = $aliasPath; sid = $ProbeSid; sessionId = $sessionId; log = $aliasLog }
            $aliasItem = Get-Item -LiteralPath $aliasPath -Force
            if ($aliasItem.PSIsContainer -or !($aliasItem.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
                throw "Expected a Windows-provisioned AppExecutionAlias reparse point at $aliasPath."
            }
            Write-Observation 'alias-discovered' @{ path = $aliasPath; attributes = [string] $aliasItem.Attributes }

            $phase = 'CreateProcess on AppExecutionAlias'
            $start = [Diagnostics.ProcessStartInfo]::new($aliasPath, '--alias-probe')
            $start.UseShellExecute = $false
            $start.WorkingDirectory = $state
            $aliasProcess = [Diagnostics.Process]::Start($start)
            if (!$aliasProcess) { throw 'CreateProcess on the alias returned no process.' }
            $aliasPid = $aliasProcess.Id
            Write-Observation 'alias-started' @{ path = $aliasPath; pid = $aliasPid; elapsedMs = $clock.ElapsedMilliseconds }

            $phase = 'wait for alias process exit'
            if (!$aliasProcess.WaitForExit(30000)) { throw "Alias PID $aliasPid did not exit within 30 seconds." }
            $aliasExit = $aliasProcess.ExitCode
            Write-Observation 'alias-exited' @{ pid = $aliasPid; exitCode = $aliasExit; elapsedMs = $clock.ElapsedMilliseconds }

            $phase = 'read alias-specific packaged result'
            if (![IO.File]::Exists($aliasResultPath)) {
                throw "Alias PID $aliasPid exited with code $aliasExit before producing $aliasResultPath."
            }
            $phase = 'verify alias process and packaged Node identity and exit'
            $result = Assert-PackagedResult 'alias' $aliasResultPath $aliasLog $aliasPid $ProbeSid $sessionId $package.PackageFullName
            if ($aliasExit -ne 0) { throw "Alias PID $aliasPid exited with code $aliasExit." }

            $phase = 'verify alias Node named-pipe exchange'
            $exchanges = @(Select-String -LiteralPath $aliasLog -SimpleMatch '"event":"node-pipe"')
            if ($exchanges.Count -ne 1) { throw "Expected one Node named-pipe exchange in $aliasLog, found $($exchanges.Count)." }
            $exchange = $exchanges[0].Line | ConvertFrom-Json
            if ($exchange.event -ne 'node-pipe' -or $exchange.pid -ne [int] $result.nodePid -or
                $exchange.node -ne $node -or $exchange.version -ne "v$nodeVersion" -or
                $exchange.pipe -notmatch '^\\\\\.\\pipe\\PiMsixPlacement-[a-f0-9-]{36}$' -or
                $exchange.child.pid -le 0 -or $exchange.child.pid -eq $exchange.pid -or
                $exchange.child.node -ne $node -or $exchange.child.marker -ne $marker -or
                $exchange.child.challenge -notmatch '^[a-f0-9-]{36}$') {
                throw "Named-pipe evidence did not match the packaged Node process or its child. See $aliasLog."
            }
            $outcome = 'passed'
        } catch {
            $aliasFailure = $_
            $cause = $_.Exception.GetBaseException()
            $failureDetails = @{
                path = $aliasPath; phase = $phase; message = $cause.Message; hresult = ('0x{0:X8}' -f $cause.HResult); log = $aliasLog
            }
            if ($cause -is [ComponentModel.Win32Exception]) { $failureDetails.win32Error = $cause.NativeErrorCode }
            Write-Observation 'alias-failure' $failureDetails
        } finally {
            Write-Observation 'case-result' @{ case = 'alias'; outcome = $outcome; elapsedMs = $clock.ElapsedMilliseconds }
            Write-PackagedLog 'alias' $aliasLog
            try {
                if ($aliasProcess) {
                    try {
                        if (!$aliasProcess.HasExited) {
                            $aliasProcess.Kill()
                            if (!$aliasProcess.WaitForExit(5000)) { throw 'Alias process did not exit after termination.' }
                        }
                    } finally { $aliasProcess.Dispose() }
                }
            } catch {
                $aliasCleanupFailure = $_
                Write-Observation 'cleanup-failure' @{ step = 'finish the AppExecutionAlias process'; message = $_.Exception.Message }
            }
        }
        if ($directFailure) { $stage = $directStep; throw $directFailure }
        if ($activationFailure) { $stage = $activationStep; throw $activationFailure }
        if ($aliasFailure) { throw $aliasFailure }
        if ($aliasCleanupFailure) { throw $aliasCleanupFailure }
        Write-Observation 'result' @{ outcome = 'passed'; nodeVersion = $nodeVersion }
    } catch {
        Write-Observation 'probe-failure' @{
            step = $stage; message = $_.Exception.Message; errorId = $_.FullyQualifiedErrorId
            details = $_.ErrorDetails.Message
        }
        throw
    }
    return
}

if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or !$isAdmin) {
    throw 'Run provisioning as the administrator of a disposable GitHub-hosted Windows runner.'
}

function Invoke-SdkTool([string] $tool, [string[]] $arguments, [string] $log = $sdkLog) {
    # Windows PowerShell can wrap native stderr as an error record under redirection.
    $ErrorActionPreference = 'Continue'
    & $tool @arguments > $log 2>&1
    $code = $LASTEXITCODE
    if ($code -ne 0) {
        Get-Content -LiteralPath $log -Tail 25
        throw "$tool exited $code. See $log and its output above."
    }
}

function Invoke-FixtureCleanup([string] $step, [scriptblock] $action) {
    try { & $action }
    catch {
        $cleanupErrors.Add($_)
        Write-Observation 'cleanup-failure' @{ step = $step; message = $_.Exception.Message }
    }
}

$id = [guid]::NewGuid().ToString('N')
$PackageName = "Pi.MsixPlacement.$id"
$publisher = "CN=$PackageName"
$root = Join-Path $env:PUBLIC "pi-msix-placement-$id"
$sdkLog = Join-Path $root 'sdk.log'
$outLog = Join-Path $root 'probe.stdout.log'
$errLog = Join-Path $root 'probe.stderr.log'
$cleanupErrors = [Collections.Generic.List[object]]::new()
$managedImages = @()
$stage = 'locate x64 Windows SDK tools'
try {
    $sdkBin = Join-Path ${env:ProgramFiles(x86)} 'Windows Kits\10\bin'
    $sdk = Get-ChildItem -LiteralPath $sdkBin -Directory | Where-Object {
        $_.Name -match '^10\.\d+\.\d+\.\d+$' -and
        (Test-Path -LiteralPath (Join-Path $_.FullName 'x64\makeappx.exe')) -and
        (Test-Path -LiteralPath (Join-Path $_.FullName 'x64\signtool.exe'))
    } | Sort-Object { [version] $_.Name } -Descending | Select-Object -First 1
    if (!$sdk) { throw "No SDK with x64 MakeAppx and SignTool under $sdkBin." }
    Write-Observation 'runner' @{ os = [Environment]::OSVersion.Version.ToString(); sdk = $sdk.Name; package = $PackageName }

    $stage = 'provision the ordinary user and fixture directory'
    $password = ConvertTo-SecureString (([guid]::NewGuid().ToString('N')) + '-z9A!') -AsPlainText -Force
    $user = New-LocalUser -Name ('PiMsix' + $id.Substring(0,14)) -Password $password
    $sid = $user.SID.Value
    $usersGroup = [Security.Principal.SecurityIdentifier]::new('S-1-5-32-545')
    if (!(Get-LocalGroupMember -SID $usersGroup | Where-Object { $_.SID -eq $user.SID })) {
        Add-LocalGroupMember -SID $usersGroup -Member $user
    }
    $credential = [pscredential]::new("$env:COMPUTERNAME\$($user.Name)", $password)
    New-Item -ItemType Directory -Path $root | Out-Null
    $rootCreated = $true
    $acl = [Security.AccessControl.DirectorySecurity]::new()
    $acl.SetAccessRuleProtection($true, $false)
    foreach ($ownerSid in @('S-1-5-32-544', 'S-1-5-18', $sid)) {
        $access = if ($ownerSid -eq $sid) { 'ReadAndExecute' } else { 'FullControl' }
        $owner = [Security.Principal.SecurityIdentifier]::new($ownerSid)
        $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($owner, $access, 'ContainerInherit,ObjectInherit', 'None', 'Allow'))
    }
    Set-Acl -LiteralPath $root -AclObject $acl

    $stage = 'download and verify pinned Node archive and executable'
    $asset = "node-v$nodeVersion-win-x64"
    $zip = Join-Path $root "$asset.zip"
    Invoke-WebRequest -UseBasicParsing -TimeoutSec 120 -Uri "https://nodejs.org/dist/v$nodeVersion/$asset.zip" -OutFile $zip
    Assert-Hash $zip $archiveSha256
    $extracted = Join-Path $root 'extracted'
    Expand-Archive -LiteralPath $zip -DestinationPath $extracted
    $payload = Join-Path $root 'payload'
    New-Item -ItemType Directory -Path $payload | Out-Null
    $extractedNode = Join-Path $extracted "$asset\node.exe"
    Assert-Hash $extractedNode $nodeSha256
    Copy-Item -LiteralPath $extractedNode, (Join-Path $PSScriptRoot 'msix-placement.mjs') -Destination $payload
    Set-Content -LiteralPath (Join-Path $payload 'package.json') -Encoding ASCII -Value '{"private":true,"type":"module","marker":"pi-msix-placement"}'

    if ($ManagedPacks) {
        $stage = 'install the local foreground packages for the MSIX Managed fixture'
        . (Join-Path $PSScriptRoot '../fixtures/windows-runtime-acl.ps1')
        . (Join-Path $PSScriptRoot 'msix-managed.ps1')
        $packs = @(Get-ChildItem -LiteralPath $ManagedPacks -Filter '*.tgz' -File)
        foreach ($name in @('pi-better-server', 'pi-better-subagents', 'pi-better-background-tasks', 'pi-better-harness')) {
            if (@($packs | Where-Object Name -Match "^$name-[0-9].*\.tgz$").Count -ne 1) { throw "Expected one local $name tarball." }
        }
        if ($packs.Count -ne 4) { throw 'Expected exactly four local candidate tarballs.' }
        $foreground = (New-Item -ItemType Directory -Path (Join-Path $root 'fg')).FullName
        $model = Join-Path $PSScriptRoot '../../packages/pi-better-server/test/support/subagent-offline-model.ts'
        Copy-Item -LiteralPath $model -Destination (Join-Path $foreground 'subagent-offline-model.mts')
        Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'msix-managed.mjs'), (Join-Path $PSScriptRoot 'managed-entry-probe.mjs') -Destination $foreground
        $npm = Join-Path (Split-Path -Parent $extractedNode) 'node_modules/npm/bin/npm-cli.js'
        $lock = Get-Content -Raw -LiteralPath (Join-Path $PSScriptRoot '../../packages/pi-better-server/scripts/private-runtime/package.json') | ConvertFrom-Json
        $sdkPackages = @('@earendil-works/pi-coding-agent', '@earendil-works/pi-ai', '@earendil-works/pi-tui') | ForEach-Object { "$_@$($lock.dependencies.$_)" }
        Invoke-SdkTool $extractedNode (@($npm, 'install', '--prefix', $foreground, '--ignore-scripts', '--save-exact', '--no-audit', '--no-fund') + $packs.FullName + $sdkPackages) (Join-Path $root 'foreground-npm.log')

        $stage = 'prepare the pinned Managed Server on a strict disposable NTFS cache'
        $image = Join-Path $root 'strict.vhdx'
        $managedImages += $image
        $strict = New-MsixFixtureVolume $image (Join-Path $root 'strict-diskpart.log')
        # Build and sign as the runner. Keep the other user's write grant out of the build ancestry.
        $builderSid = [Security.Principal.WindowsIdentity]::GetCurrent().User
        Set-MsixFixtureAcl $strict $builderSid
        $strictCache = Join-Path $strict 'stage'
        $runtime = Join-Path $payload 'runtime'
        $builder = Join-Path $PSScriptRoot 'c1-artifact.mjs'
        Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'msix-managed-observe.mjs') -Destination $payload
        $prepareArgs = "msix-managed.mjs prepare `"$strictCache`" `"$runtime`" `"$builder`""
        Invoke-MsixManagedNode $extractedNode $foreground (Join-Path $root 'managed-prepare') $prepareArgs 420000
        $managedManifestSha = (Get-FileHash -LiteralPath (Join-Path $runtime 'manifest.json') -Algorithm SHA256).Hash.ToLowerInvariant()
    }

    $stage = 'build the full-trust fixture launcher'
    $launcher = Join-Path $root 'placement.exe'
    Add-Type -Path (Join-Path $PSScriptRoot 'msix-placement.cs') -OutputAssembly $launcher -OutputType WindowsApplication
    Copy-Item -LiteralPath $launcher -Destination $payload

    $stage = 'assemble and pack the full-trust MSIX'
    Add-Type -AssemblyName System.Drawing
    foreach ($size in @(44, 50, 150)) {
        $bitmap = [Drawing.Bitmap]::new($size, $size)
        try { $bitmap.Save((Join-Path $payload "logo$size.png"), [Drawing.Imaging.ImageFormat]::Png) }
        finally { $bitmap.Dispose() }
    }
    $msixVersions = [ordered]@{ '1.0.0.0' = Join-Path $root 'placement.msix' }
    $versionPins = @{}
    if ($ManagedUpgrade) { $msixVersions['2.0.0.0'] = Join-Path $root 'placement-v2.msix' }
    foreach ($version in $msixVersions.Keys) {
        $stage = "assemble and pack MSIX $version"
        @"
<?xml version="1.0" encoding="utf-8"?>
<Package xmlns="http://schemas.microsoft.com/appx/manifest/foundation/windows10"
         xmlns:uap="http://schemas.microsoft.com/appx/manifest/uap/windows10"
         xmlns:uap3="http://schemas.microsoft.com/appx/manifest/uap/windows10/3"
         xmlns:uap10="http://schemas.microsoft.com/appx/manifest/uap/windows10/10"
         xmlns:desktop="http://schemas.microsoft.com/appx/manifest/desktop/windows10"
         xmlns:rescap="http://schemas.microsoft.com/appx/manifest/foundation/windows10/restrictedcapabilities"
         IgnorableNamespaces="uap uap3 uap10 desktop rescap">
  <Identity Name="$PackageName" Publisher="$publisher" Version="$version" ProcessorArchitecture="x64" />
  <Properties>
    <DisplayName>Pi MSIX Placement Fixture</DisplayName>
    <PublisherDisplayName>Pi MSIX Placement Lab</PublisherDisplayName>
    <Logo>logo50.png</Logo>
  </Properties>
  <Dependencies>
    <TargetDeviceFamily Name="Windows.Desktop" MinVersion="10.0.19041.0" MaxVersionTested="10.0.26100.0" />
  </Dependencies>
  <Resources><Resource Language="en-us" /></Resources>
  <Applications>
    <Application Id="$applicationId" Executable="placement.exe" uap10:RuntimeBehavior="packagedClassicApp" uap10:TrustLevel="mediumIL">
      <uap:VisualElements DisplayName="Pi MSIX Placement Fixture" Description="Disposable test fixture"
                          BackgroundColor="transparent" Square150x150Logo="logo150.png" Square44x44Logo="logo44.png" />
      <Extensions>
        <uap3:Extension Category="windows.appExecutionAlias" Executable="placement.exe" EntryPoint="Windows.FullTrustApplication">
          <uap3:AppExecutionAlias>
            <desktop:ExecutionAlias Alias="$PackageName.exe" />
          </uap3:AppExecutionAlias>
        </uap3:Extension>
      </Extensions>
    </Application>
  </Applications>
  <Capabilities><rescap:Capability Name="runFullTrust" /></Capabilities>
</Package>
"@ | Set-Content -LiteralPath (Join-Path $payload 'AppxManifest.xml') -Encoding UTF8
        if ($ManagedUpgrade) {
            # Both packages carry the same pinned Server artifact. This module
            # gives the running daemon a different signed code witness per version.
            $versionModule = Join-Path $payload 'msix-managed-version.mjs'
            Set-Content -LiteralPath $versionModule -Encoding ASCII -Value "export default '$version';"
            $versionPins[$version] = (Get-FileHash -LiteralPath $versionModule -Algorithm SHA256).Hash.ToLowerInvariant()
        }
        Invoke-SdkTool (Join-Path $sdk.FullName 'x64\makeappx.exe') @('pack', '/h', 'SHA256', '/d', $payload, '/p', $msixVersions[$version]) `
            (Join-Path $root "pack-$version.log")
    }

    $stage = 'sign the MSIX with the disposable code-signing leaf'
    $certificate = New-SelfSignedCertificate -Type CodeSigningCert -Subject $publisher -HashAlgorithm SHA256 `
        -CertStoreLocation 'Cert:\CurrentUser\My' -KeyExportPolicy NonExportable -NotAfter (Get-Date).AddHours(2)
    $Thumbprint = $certificate.Thumbprint
    foreach ($version in $msixVersions.Keys) {
        $stage = "sign MSIX $version with the disposable leaf"
        $msix = $msixVersions[$version]
        Invoke-SdkTool (Join-Path $sdk.FullName 'x64\signtool.exe') @('sign', '/fd', 'SHA256', '/s', 'My', '/sha1', $Thumbprint, $msix) `
            (Join-Path $root "sign-$version.log")
        Write-Observation 'signed-msix' @{
            version = $version; sha256 = (Get-FileHash -LiteralPath $msix).Hash; thumbprint = $Thumbprint
            versionModuleSha256 = $versionPins[$version]
        }
    }

    $stage = 'preprovision test-only signing trust'
    $publicCertificate = Join-Path $root 'signer.cer'
    Export-Certificate -Cert $certificate -FilePath $publicCertificate | Out-Null
    Import-Certificate -FilePath $publicCertificate -CertStoreLocation 'Cert:\LocalMachine\TrustedPeople' | Out-Null

    $stage = 'run the probe as the disposable ordinary user'
    $worker = Join-Path $root 'msix-placement.ps1'
    Copy-Item -LiteralPath $PSCommandPath -Destination $worker
    $registrationAttempted = $true
    $child = Start-Process "$env:WINDIR\System32\WindowsPowerShell\v1.0\powershell.exe" `
        -Credential $credential -LoadUserProfile -WorkingDirectory $root -PassThru `
        -ArgumentList "-NoLogo -NoProfile -NonInteractive -STA -File `"$worker`" -ProbeSid $sid -PackageName $PackageName -Thumbprint $Thumbprint" `
        -RedirectStandardOutput $outLog -RedirectStandardError $errLog
    $null = $child.Handle
    if (!$child.WaitForExit(180000)) { throw 'Ordinary-user probe timed out after 180 seconds. See the probe logs.' }
    if ($child.ExitCode -ne 0) { throw "Ordinary-user probe exited $($child.ExitCode). See probe-failure and stderr for the first failing step." }

    if ($ManagedPacks) {
        $stage = 'locate the registered Managed test package and ordinary-user profile'
        $registered = @(Get-AppxPackage -User $sid -Name $PackageName)
        $profilePath = (Get-CimInstance Win32_UserProfile -Filter "SID = '$sid'").LocalPath
        if ($registered.Count -ne 1 -or !$profilePath) { throw 'Expected one registration and an initialized ordinary-user profile.' }
        $alias = Join-Path $profilePath "AppData\Local\Microsoft\WindowsApps\$PackageName.exe"
        $installed = $registered[0].InstallLocation
        $fullName = $registered[0].PackageFullName

        $stage = 'run strict private-state Managed lifecycle through the AppExecutionAlias'
        Set-MsixFixtureAcl $strict $user.SID
        $strictState = (New-Item -ItemType Directory -Path (Join-Path $strict 'state')).FullName
        Set-MsixFixtureAcl $strictState $user.SID
        $strictLayout = @{ name = 'strict'; anchor = $strict; state = $strictState }
        $strictFailure = $null
        try { Invoke-MsixManagedCases $extractedNode $foreground $root $installed $alias $fullName $sid $managedManifestSha @($strictLayout) $credential }
        catch { $strictFailure = $_; Write-Observation 'fixture-failure' @{ step = $stage; message = $_.Exception.Message } }
        if ($strictFailure -and $ManagedUpgrade) { throw $strictFailure }

        $stage = 'provision exact ACL controls on disposable state ancestors'
        try {
            $peerPassword = ConvertTo-SecureString (([guid]::NewGuid().ToString('N')) + '-z9A!') -AsPlainText -Force
            $peer = New-LocalUser -Name ('PiMsixPeer' + $id.Substring(0,10)) -Password $peerPassword
            $image = Join-Path $root 'volume-0x4.vhdx'
            $managedImages += $image
            $volume = New-MsixFixtureVolume $image (Join-Path $root 'volume-diskpart.log')
            Set-MsixFixtureAcl $volume $user.SID $peer.SID 0x4 'None'
            $volumeState = (New-Item -ItemType Directory -Path (Join-Path $volume 'state')).FullName
            Set-MsixFixtureAcl $volumeState $user.SID
            $profile = (New-Item -ItemType Directory -Path (Join-Path $profilePath 'managed-msix-policy')).FullName
            $unknownSid = [Security.Principal.SecurityIdentifier]::new('S-1-5-21-111111111-222222222-333333333-5555')
            Set-MsixFixtureAcl $profile $user.SID $unknownSid 0x1201bf 'ObjectInherit,ContainerInherit'
            $profileState = (New-Item -ItemType Directory -Path (Join-Path $profile 'state')).FullName
            Set-MsixFixtureAcl $profileState $user.SID

            $stage = 'run Managed lifecycle with exact ACL controls'
            $layouts = @(
                @{ name = 'volume-0x4'; anchor = $volume; state = $volumeState; extraSid = $peer.SID; mask = 0x4; flags = 'None' },
                @{ name = 'profile-0x1201bf'; anchor = $profile; state = $profileState; extraSid = $unknownSid; mask = 0x1201bf; flags = 'ObjectInherit,ContainerInherit' }
            )
            if ($ManagedUpgrade) {
                $stage = 'run ordinary-user Managed upgrade and rollback with both exact ACLs'
                Invoke-MsixManagedUpgrade $extractedNode $foreground $root $alias $sid $managedManifestSha $layouts $credential `
                    $registered[0].PackageFamilyName $versionPins $worker $profilePath
            } else {
                Invoke-MsixManagedCases $extractedNode $foreground $root $installed $alias $fullName $sid $managedManifestSha $layouts $credential
            }
        } catch {
            if (!$strictFailure) { throw }
            Write-Observation 'fixture-failure' @{ step = $stage; message = $_.Exception.Message }
        }
        if ($strictFailure) { $stage = 'run strict private-state Managed lifecycle through the AppExecutionAlias'; throw $strictFailure }
    }
} catch {
    $failure = $_
    Write-Observation 'fixture-failure' @{ step = $stage; message = $_.Exception.Message }
} finally {
    $cleanupClock = [Diagnostics.Stopwatch]::StartNew()
    if ($child) {
        Invoke-FixtureCleanup 'finish the ordinary-user worker' {
            try {
                if (!$child.HasExited) {
                    $child.Kill()
                    if (!$child.WaitForExit(10000)) { throw 'Ordinary-user worker did not exit after termination.' }
                }
            } finally { $child.Dispose() }
        }
    }
    foreach ($log in @($outLog, $errLog)) {
        Invoke-FixtureCleanup "publish $log" {
            if (Test-Path -LiteralPath $log) {
                Write-Host "--- $(Split-Path -Leaf $log) ---"
                Get-Content -LiteralPath $log -Tail 100
            }
        }
    }
    if ($registrationAttempted) {
        Invoke-FixtureCleanup 'remove and verify the unique AppX package' {
            foreach ($registered in @(Get-AppxPackage -AllUsers -Name $PackageName)) {
                Remove-AppxPackage -AllUsers -Package $registered.PackageFullName
            }
            if (Get-AppxPackage -AllUsers -Name $PackageName) { throw "Still registered or staged: $PackageName." }
        }
    }
    if ($certificate) {
        Invoke-FixtureCleanup 'remove the trusted test leaf' {
            $trustPath = "Cert:\LocalMachine\TrustedPeople\$Thumbprint"
            if (Test-Path -LiteralPath $trustPath) { Remove-Item -LiteralPath $trustPath -Force }
            if (Test-Path -LiteralPath $trustPath) { throw 'The test certificate is still trusted.' }
        }
        Invoke-FixtureCleanup 'remove the signing certificate and key' {
            Remove-Item -LiteralPath "Cert:\CurrentUser\My\$Thumbprint" -Force -DeleteKey
        }
    }
    if ($user) {
        Invoke-FixtureCleanup 'remove the disposable profile' {
            Get-CimInstance Win32_UserProfile -Filter "SID = '$sid'" | Remove-CimInstance
            if (Get-CimInstance Win32_UserProfile -Filter "SID = '$sid'") { throw "Profile still exists for $sid." }
        }
        Invoke-FixtureCleanup 'remove the disposable account' { Remove-LocalUser -SID $user.SID }
    }
    if ($peer) { Invoke-FixtureCleanup 'remove the disposable ACL peer account' { Remove-LocalUser -SID $peer.SID } }
    foreach ($image in $managedImages) {
        Invoke-FixtureCleanup "detach and remove $image" {
            if (Test-Path -LiteralPath $image) {
                if ((Get-DiskImage -ImagePath $image).Attached) { Dismount-DiskImage -ImagePath $image }
                Remove-Item -LiteralPath $image -Force
                if (Test-Path -LiteralPath $image) { throw 'The disposable disk image still exists.' }
            }
        }
    }
    if ($rootCreated) { Invoke-FixtureCleanup 'remove the fixture directory' { Remove-Item -LiteralPath $root -Recurse -Force } }
    Write-Observation 'cleanup-result' @{ errors = $cleanupErrors.Count; elapsedMs = $cleanupClock.ElapsedMilliseconds }
}
if ($failure) { throw $failure }
if ($cleanupErrors.Count) { throw 'MSIX fixture cleanup failed. See cleanup-failure records.' }
