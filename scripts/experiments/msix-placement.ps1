[CmdletBinding()]
param(
    [string] $ProbeSid,
    [string] $PackageName,
    [string] $Thumbprint
)
$ErrorActionPreference = 'Stop'

# These are the win32-x64 pins in packages/pi-better-server/scripts/private-runtime/format.ts.
$nodeVersion = '24.14.1'
$archiveSha256 = '6e50ce5498c0cebc20fd39ab3ff5df836ed2f8a31aa093cecad8497cff126d70'
$nodeSha256 = '58e74bf02fc5bbacc41dcb8bef089961cd5bddd37830b87784e4fc624d145d1f'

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
        foreach ($path in @($windowsApps, $install, $metadata, $node, $entry)) {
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
        foreach ($path in @($metadata, $node, $entry)) {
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

        $stage = 'run the installed Node and exchange data with a Node child over a named pipe'
        # Use a working directory in the ordinary user's profile and launch by the installed absolute path.
        Remove-Item Env:NODE_OPTIONS, Env:NODE_PATH, Env:NODE_COMPILE_CACHE, Env:NODE_V8_COVERAGE -ErrorAction SilentlyContinue
        Push-Location -LiteralPath $state
        try {
            & $node --no-global-search-paths $entry
            if ($LASTEXITCODE -ne 0) { throw "Installed Node fixture exited $LASTEXITCODE. See Node stderr." }
        } finally { Pop-Location }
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

function Invoke-SdkTool([string] $tool, [string[]] $arguments) {
    # Windows PowerShell can wrap native stderr as an error record under redirection.
    $ErrorActionPreference = 'Continue'
    & $tool @arguments > $sdkLog 2>&1
    $code = $LASTEXITCODE
    if ($code -ne 0) {
        Get-Content -LiteralPath $sdkLog -Tail 25
        throw "$tool exited $code. See the SDK output above."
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

    $stage = 'assemble and pack the inert MSIX'
    Add-Type -AssemblyName System.Drawing
    foreach ($size in @(44, 50, 150)) {
        $bitmap = [Drawing.Bitmap]::new($size, $size)
        try { $bitmap.Save((Join-Path $payload "logo$size.png"), [Drawing.Imaging.ImageFormat]::Png) }
        finally { $bitmap.Dispose() }
    }
    @"
<?xml version="1.0" encoding="utf-8"?>
<Package xmlns="http://schemas.microsoft.com/appx/manifest/foundation/windows10"
         xmlns:uap="http://schemas.microsoft.com/appx/manifest/uap/windows10"
         xmlns:rescap="http://schemas.microsoft.com/appx/manifest/foundation/windows10/restrictedcapabilities"
         IgnorableNamespaces="uap rescap">
  <Identity Name="$PackageName" Publisher="$publisher" Version="1.0.0.0" ProcessorArchitecture="x64" />
  <Properties>
    <DisplayName>Pi MSIX Placement Fixture</DisplayName>
    <PublisherDisplayName>Pi MSIX Placement Lab</PublisherDisplayName>
    <Logo>logo50.png</Logo>
  </Properties>
  <Dependencies>
    <TargetDeviceFamily Name="Windows.Desktop" MinVersion="10.0.17763.0" MaxVersionTested="10.0.26100.0" />
  </Dependencies>
  <Resources><Resource Language="en-us" /></Resources>
  <Applications>
    <Application Id="Placement" Executable="node.exe" EntryPoint="Windows.FullTrustApplication">
      <uap:VisualElements DisplayName="Pi MSIX Placement Fixture" Description="Disposable test fixture"
                          BackgroundColor="transparent" Square150x150Logo="logo150.png" Square44x44Logo="logo44.png" />
    </Application>
  </Applications>
  <Capabilities><rescap:Capability Name="runFullTrust" /></Capabilities>
</Package>
"@ | Set-Content -LiteralPath (Join-Path $payload 'AppxManifest.xml') -Encoding UTF8
    $msix = Join-Path $root 'placement.msix'
    Invoke-SdkTool (Join-Path $sdk.FullName 'x64\makeappx.exe') @('pack', '/h', 'SHA256', '/d', $payload, '/p', $msix)

    $stage = 'sign the MSIX with the disposable code-signing leaf'
    $certificate = New-SelfSignedCertificate -Type CodeSigningCert -Subject $publisher -HashAlgorithm SHA256 `
        -CertStoreLocation 'Cert:\CurrentUser\My' -KeyExportPolicy NonExportable -NotAfter (Get-Date).AddHours(2)
    $Thumbprint = $certificate.Thumbprint
    Invoke-SdkTool (Join-Path $sdk.FullName 'x64\signtool.exe') @('sign', '/fd', 'SHA256', '/s', 'My', '/sha1', $Thumbprint, $msix)
    Write-Observation 'signed-msix' @{ sha256 = (Get-FileHash -LiteralPath $msix).Hash; thumbprint = $Thumbprint }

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
        -ArgumentList "-NoLogo -NoProfile -NonInteractive -File `"$worker`" -ProbeSid $sid -PackageName $PackageName -Thumbprint $Thumbprint" `
        -RedirectStandardOutput $outLog -RedirectStandardError $errLog
    $null = $child.Handle
    if (!$child.WaitForExit(180000)) { throw 'Ordinary-user probe timed out after 180 seconds. See the probe logs.' }
    if ($child.ExitCode -ne 0) { throw "Ordinary-user probe exited $($child.ExitCode). See probe-failure and stderr for the first failing step." }
} catch {
    $failure = $_
    Write-Observation 'fixture-failure' @{ step = $stage; message = $_.Exception.Message }
} finally {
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
                Get-Content -LiteralPath $log -Tail 60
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
    if ($rootCreated) { Invoke-FixtureCleanup 'remove the fixture directory' { Remove-Item -LiteralPath $root -Recurse -Force } }
    Write-Observation 'cleanup-result' @{ errors = $cleanupErrors.Count }
}
if ($failure) { throw $failure }
if ($cleanupErrors.Count) { throw 'MSIX fixture cleanup failed. See cleanup-failure records.' }
