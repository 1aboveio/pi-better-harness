$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$id = [Security.Principal.WindowsIdentity]::GetCurrent()
if ($id.Name -ne "$env:COMPUTERNAME\PiWinTest" -or $id.IsSystem -or
    ($id.Groups.Value -contains 'S-1-5-32-544')) {
    throw 'Expected the local non-administrator PiWinTest account.'
}
$profileKey = "HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\ProfileList\$($id.User.Value)"
$env:USERPROFILE = (Get-ItemProperty -LiteralPath $profileKey).ProfileImagePath
$env:APPDATA = Join-Path $env:USERPROFILE 'AppData\Roaming'
$env:LOCALAPPDATA = Join-Path $env:USERPROFILE 'AppData\Local'
$env:TEMP = Join-Path $env:LOCALAPPDATA 'Temp'
$env:TMP = $env:TEMP
New-Item -ItemType Directory -Force -Path $env:TEMP | Out-Null
$env:Path = "C:\Program Files\PiWinVM\node-v22.23.5-win-x64;C:\Program Files\PiWinVM\git\cmd;$env:Path"
Set-Alias npm npm.cmd
Set-Alias npx npx.cmd
$global:LASTEXITCODE = 0
