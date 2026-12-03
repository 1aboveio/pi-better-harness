$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$id = [Security.Principal.WindowsIdentity]::GetCurrent()
if ($id.Name -ne "$env:COMPUTERNAME\PiWinTest" -or $id.IsSystem -or
    ($id.Groups.Value -contains 'S-1-5-32-544')) {
    throw 'Expected the local non-administrator PiWinTest account.'
}
$env:Path = "C:\Program Files\PiWinVM\node-v22.23.5-win-x64;C:\Program Files\PiWinVM\git\cmd;$env:Path"
Set-Alias npm npm.cmd
Set-Alias npx npx.cmd
$global:LASTEXITCODE = 0
