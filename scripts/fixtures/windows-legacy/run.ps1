# Run on a fresh disposable x64 VM. Codex setup provisions machine-wide state.
[CmdletBinding(DefaultParameterSetName='Compare')]
param([Parameter(Mandatory,ParameterSetName='Compare')][string]$ArchivedLauncher,
      [Parameter(Mandatory,ParameterSetName='Policy')][switch]$Policy,
      [Parameter(ParameterSetName='Policy')][string]$OfflineFilter)
$ErrorActionPreference = 'Stop'
$os = Get-CimInstance Win32_OperatingSystem
Write-Output "$($os.Caption) $($os.Version).$((Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion').UBR) ProductType=$($os.ProductType) $($os.OSArchitecture)"
if (!( [Environment]::Is64BitProcess ) -or $env:PROCESSOR_ARCHITECTURE -ne 'AMD64') { throw 'Requires x64' }
if (Get-LocalUser | Where-Object Name -like 'CodexSandbox*') { throw 'Use a fresh disposable VM' }
$root = Join-Path $env:SystemDrive ('PiLegacy-' + [guid]::NewGuid().ToString('N'))
$bin = "$root\bin"
$projects = "$root\projects"
$work = "$projects\work"
$outside = "$root\outside"
$accounts = @()
function Grant($path, $rule) {
    icacls.exe $path /grant $rule | Out-Null
    if ($LASTEXITCODE) { throw "Could not grant fixture access to $path" }
}
function Account($prefix) {
    $name = $prefix + [guid]::NewGuid().ToString('N').Substring(0,6)
    $password = ConvertTo-SecureString ([guid]::NewGuid().ToString('N')+'A9!') -AsPlainText -Force
    $u = New-LocalUser $name -Password $password
    return @{ User = $u; Cred = [pscredential]::new("$env:COMPUTERNAME\$name",$password) }
}
try {
    New-Item -ItemType Directory $root | Out-Null
    icacls.exe $root /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' '*S-1-5-32-545:(OI)(CI)RX' | Out-Null
    if ($LASTEXITCODE) { throw 'Cannot protect fixture tree' }
    New-Item -ItemType Directory $bin,$projects,$outside | Out-Null
    Copy-Item "$PSScriptRoot\*.cjs" $bin
    if (!$Policy) { Copy-Item $ArchivedLauncher "$bin\launch.mjs" }
    Copy-Item (Get-Command node.exe).Source "$bin\node.exe"
    npm.cmd install --prefix $bin --ignore-scripts --no-audit --no-fund --no-save koffi@3.3.1 '@openai/codex@0.173.0'
    if ($LASTEXITCODE) { throw 'Cannot install pinned reference and fixture dependency' }
    $codex = @(Get-ChildItem "$bin\node_modules" -Filter codex.exe -File -Recurse)
    if ($codex.Count -ne 1) { throw 'Expected one native Codex executable' }
    $codex = $codex[0].FullName
    & $codex --version
    if ($LASTEXITCODE) { throw 'Reference executable failed to start' }
    Write-Output "codex.exe SHA256=$((Get-FileHash $codex).Hash)"
    $owner = Account 'PiOwner'
    $accounts += $owner
    if (!$Policy) {
        $runner = Account 'PiRunner'
        $accounts += $runner
    }
    Grant $projects ('*{0}:(OI)(CI)M' -f $owner.User.SID.Value)
    $init = Start-Process "$env:SystemRoot\system32\cmd.exe" -ArgumentList '/d /c mkdir work' -Credential $owner.Cred -LoadUserProfile -WorkingDirectory $projects -Wait -PassThru
    if (!(Test-Path $work) -or (Get-Acl $work).GetOwner([Security.Principal.SecurityIdentifier]) -ne $owner.User.SID) { throw 'Caller must own the workspace' }
    foreach ($a in $accounts) { Grant $work ('*{0}:(OI)(CI)M' -f $a.User.SID.Value) }
    $acl = [IO.Directory]::GetAccessControl($work)
    $ruleSid = [Security.Principal.SecurityIdentifier]::new('S-1-5-21-19-23-29-31')
    $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($ruleSid,'ReadAndExecute,Write','ObjectInherit,ContainerInherit','None','Allow'))
    [IO.Directory]::SetAccessControl($work,$acl)
    Grant $outside ('*{0}:(OI)(CI)M' -f $owner.User.SID.Value)
    $profilePath = (Get-CimInstance Win32_UserProfile | Where-Object SID -eq $owner.User.SID.Value).LocalPath
    if (!$profilePath) { throw 'Missing caller profile' }
    $codexHome = Join-Path $profilePath '.codex'
    $modes = if ($Policy) { @('policy') } else { @('ordinary','codex','candidate') }
    foreach ($mode in $modes) {
        if ($mode -in @('codex','policy')) {
            Push-Location $work
            try {
                & $codex sandbox setup --elevated --user $owner.Cred.UserName --codex-home $codexHome
                $setupExit = $LASTEXITCODE
            } finally { Pop-Location }
            Write-Output "Codex provisioning exit=$setupExit"
            if ($setupExit) { $failed = $true; continue }
            if ($OfflineFilter) {
                $filterKey = [guid]::NewGuid().ToString()
                $offlineSid = (Get-LocalUser -Name CodexSandboxOffline).SID.Value
                & $OfflineFilter install $filterKey $offlineSid
                if ($LASTEXITCODE) { throw 'Offline filters unavailable' }
                $filterInstalled = $true
            }
        }
        [IO.File]::WriteAllText("$outside\marker.txt",'outside-control')
        $credential = if ($mode -eq 'candidate') { $runner.Cred } else { $owner.Cred }
        $argsForNode = '"{0}\observe.cjs" {1} "{2}" "{3}"' -f $bin,$mode,$codex,$codexHome
        if ($Policy) { $argsForNode = '"{0}\policy.cjs" "{1}" "{2}"' -f $bin,$codex,$codexHome }
        $p = Start-Process "$bin\node.exe" -Credential $credential -LoadUserProfile -WorkingDirectory $work -ArgumentList $argsForNode -PassThru -RedirectStandardOutput "$root\$mode.out" -RedirectStandardError "$root\$mode.err"
        $null = $p.Handle
        if (!$p.WaitForExit(155000)) { throw "Observer timed out for $mode" }
        Get-Content "$root\$mode.out","$root\$mode.err"
        Write-Output "$mode observer exit=$($p.ExitCode); outside marker=$([IO.File]::ReadAllText("$outside\marker.txt"))"
        if ($p.ExitCode -ne 0) {
            $failed = $true
            if ($mode -eq 'codex' -and (Test-Path "$codexHome\.sandbox\sandbox.log")) {
                Get-Content "$codexHome\.sandbox\sandbox.log" -Tail 60 | Select-String 'error|denied|failed'
            }
        }
        $p.Dispose()
    }
    if ($failed) { throw 'The comparison did not qualify all rows; see individual observations' }
} finally {
    if ($filterInstalled) {
        & $OfflineFilter remove $filterKey $offlineSid
        if ($LASTEXITCODE) { throw 'Failed to remove the disposable WFP sublayer' }
    }
    foreach ($a in $accounts) { Remove-LocalUser -SID $a.User.SID }
    # The VM owner destroys the guest, including Codex's machine accounts and firewall policy.
}
