$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
if (-not [Environment]::Is64BitProcess) { throw 'Expected native x64 PowerShell.' }
$tools = 'C:\Program Files\PiWinVM'
New-Item -ItemType Directory -Path $tools | Out-Null

function Install-Zip($uri, $sha, $dest) {
    $zip = Join-Path $tools 'download.zip'
    Invoke-WebRequest -UseBasicParsing -Uri $uri -OutFile $zip
    if ((Get-FileHash $zip -Algorithm SHA256).Hash -ne $sha) { throw 'Tool download checksum mismatch.' }
    Expand-Archive -LiteralPath $zip -DestinationPath $dest
    Remove-Item -LiteralPath $zip
}
Install-Zip 'https://nodejs.org/dist/v22.23.5/node-v22.23.5-win-x64.zip' '4a191082e9706866830379d577d2cc8a50c776fcd9436a8d061b063ed0d9a0e3' $tools
# PortableGit includes the same bin/bash.exe that headless Git Bash users launch.
$archive = Join-Path $tools 'PortableGit.7z.exe'
Invoke-WebRequest -UseBasicParsing -Uri 'https://github.com/git-for-windows/git/releases/download/v2.56.1.windows.2/PortableGit-2.56.1.2-64-bit.7z.exe' -OutFile $archive
if ((Get-FileHash $archive -Algorithm SHA256).Hash -ne '61c3b2828a05e801c8b0f70abfd6df3d8af8c25dfd117d96aadb28f6f326f391') { throw 'Git for Windows checksum mismatch.' }
$git = Join-Path $tools 'git'
$extract = Start-Process -FilePath $archive -ArgumentList '-y', ('-o"' + $git + '"') -PassThru -Wait
if ($extract.ExitCode -ne 0 -or !(Test-Path "$git/bin/bash.exe")) { throw 'Could not install Git Bash.' }
Remove-Item -LiteralPath $archive

$password = ConvertTo-SecureString (([guid]::NewGuid().ToString('N')) + 'aA1!') -AsPlainText -Force
$user = New-LocalUser -Name PiWinTest -Password $password -Description 'Disposable harness verification'
# Initialize the profile before the test user's first batch logon.
Add-Type -TypeDefinition @'
using System.Runtime.InteropServices;
using System.Text;
public static class WinVmProfile {
    [DllImport("userenv.dll", CharSet = CharSet.Unicode)]
    public static extern int CreateProfile(string sid, string name, StringBuilder path, uint size);
}
'@
$profilePath = New-Object Text.StringBuilder 260
$result = [WinVmProfile]::CreateProfile($user.SID.Value, $user.Name, $profilePath, 260)
if ($result -ne 0) { throw "Could not initialize the test user's profile ($result)." }
$users = Get-LocalGroup -SID 'S-1-5-32-545'
if (-not (Get-LocalGroupMember $users | Where-Object SID -eq $user.SID)) {
    Add-LocalGroupMember -Group $users -Member $user
}
New-Item -ItemType Directory -Path 'C:\winvm-work\source' -Force | Out-Null
icacls.exe 'C:\winvm-work' /grant ("*{0}:(OI)(CI)M" -f $user.SID.Value) | Out-Null
if ($LASTEXITCODE -ne 0) { throw 'Could not grant workspace access.' }

# The public image grants batch logon only to built-in operator groups.
$policy = Join-Path $tools 'rights.inf'
$db = Join-Path $tools 'rights.sdb'
secedit.exe /export /cfg $policy /areas USER_RIGHTS /quiet
if ($LASTEXITCODE -ne 0) { throw 'Could not read local batch logon policy.' }
$line = Get-Content -LiteralPath $policy | Where-Object { $_ -match '^SeBatchLogonRight\s*=' }
$members = @($line -replace '^SeBatchLogonRight\s*=\s*' -split ',' | Where-Object { $_ })
$members += '*' + $user.SID.Value
@('[Unicode]','Unicode=yes','[Version]','signature="$CHICAGO$"','Revision=1','[Privilege Rights]',('SeBatchLogonRight = ' + ($members -join ','))) | Set-Content -LiteralPath $policy -Encoding Unicode
secedit.exe /configure /db $db /cfg $policy /areas USER_RIGHTS /quiet
if ($LASTEXITCODE -ne 0) { throw 'Could not grant batch logon to the test user.' }
Remove-Item -LiteralPath $policy, $db -Force
$private = Join-Path $tools 'service'
New-Item -ItemType Directory -Path $private | Out-Null
icacls.exe $private /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' | Out-Null
if ($LASTEXITCODE -ne 0) { throw 'Could not protect the local test credential.' }
ConvertFrom-SecureString $password | Set-Content -LiteralPath (Join-Path $private 'batch.xml')
