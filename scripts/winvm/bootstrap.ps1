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
Install-Zip 'https://github.com/git-for-windows/git/releases/download/v2.56.1.windows.2/MinGit-2.56.1.2-64-bit.zip' 'e9a9cad9be796c049d2bf709aadb728d85615011675b8e0c67548bda66f30d28' (Join-Path $tools 'git')

$password = ConvertTo-SecureString (([guid]::NewGuid().ToString('N')) + 'aA1!') -AsPlainText -Force
$user = New-LocalUser -Name PiWinTest -Password $password -Description 'Disposable harness verification'
# A TAT service logon can precede the user's first interactive logon.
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
