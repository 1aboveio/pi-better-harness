$ErrorActionPreference = 'Stop'
$launch = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'launch.json') -Raw | ConvertFrom-Json
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$groups = @($identity.Groups | ForEach-Object Value)
if ($identity.User.Value -ne $launch.sid -or $groups -contains 'S-1-5-32-544' -or $groups -notcontains 'S-1-5-3') {
    throw 'Expected the exact ordinary product SID and a limited batch token.'
}

$profilePath = [Environment]::GetFolderPath('UserProfile')
$registered = Get-ItemProperty -LiteralPath "HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\ProfileList\$($launch.sid)"
if ($profilePath -ne $launch.profile -or $profilePath -ne [Environment]::ExpandEnvironmentVariables($registered.ProfileImagePath) -or
    ([IO.DriveInfo]::new([IO.Path]::GetPathRoot($profilePath))).DriveFormat -ne 'NTFS' -or
    ((Get-Item -LiteralPath $profilePath).Attributes -band [IO.FileAttributes]::ReparsePoint)) {
    throw 'Expected the dedicated registered local NTFS profile.'
}
$marker = Join-Path $profilePath ('pi-fixture-' + [guid]::NewGuid())
try {
    [IO.File]::WriteAllText($marker, $launch.sid)
    if ((Get-Acl -LiteralPath $marker).GetOwner([Security.Principal.SecurityIdentifier]).Value -ne $launch.sid) {
        throw 'The ordinary SID does not own its profile test file.'
    }
} finally { if (Test-Path -LiteralPath $marker) { Remove-Item -LiteralPath $marker } }

$root = Split-Path -Parent $PSScriptRoot
Set-Location -LiteralPath $root
$env:Path = $launch.path
[ordered]@{ check='ordinary-product-launch'; sid=$launch.sid; batch=$true; adminSid=$false; filesystem='NTFS' } | ConvertTo-Json -Compress
$arguments = @($launch.arguments)
& (Join-Path $root 'node.exe') @arguments
exit $LASTEXITCODE
