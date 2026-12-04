param([switch] $Guest)
$ErrorActionPreference = 'Stop'
$root = Join-Path ($env:SystemDrive + '\') 'PiNativeProbe'
$name = 'PiNativeTest'
if ($Guest) {
    $id = [Security.Principal.WindowsIdentity]::GetCurrent()
    if ($id.Name -ne "$env:COMPUTERNAME\$name" -or $id.Groups.Value -contains 'S-1-5-32-544') {
        throw 'Expected the ordinary local test account.'
    }
    $os = Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion'
    Write-Output "$($os.ProductName) $($os.CurrentBuild).$($os.UBR) $($id.Name) non-admin"
    & "$root\node.exe" "$root\probe.mjs"
    if ($LASTEXITCODE -eq 22) {
        & "$root\node.exe" "$root\legacy.mjs"
        if ($LASTEXITCODE -eq 0) { & "$root\node.exe" "$root\appcontainer.mjs" }
    }
    exit $LASTEXITCODE
}
New-Item -ItemType Directory $root | Out-Null
Copy-Item "$PSScriptRoot\*" $root
Copy-Item ".\archived-spike\spike-windows\launch.mjs",".\archived-spike\spike-windows\acl.mjs" $root
Copy-Item (Get-Command node.exe).Source "$root\node.exe"
Push-Location $root
try {
    $vs = & "${env:ProgramFiles(x86)}\Microsoft Visual Studio\Installer\vswhere.exe" -latest -products '*' -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
    & "$vs\Common7\Tools\Launch-VsDevShell.ps1" -Arch amd64 -HostArch amd64 -SkipAutomaticLocation
    cl.exe /nologo /EHsc /MT appcontainer.cpp
    if ($LASTEXITCODE -ne 0) { throw 'AppContainer test fixture did not compile' }
    npm.cmd install --no-audit --no-fund --ignore-scripts --no-save '@microsoft/mxc-sdk@1.1.0' 'koffi@3.3.1'
    if ($LASTEXITCODE -ne 0) { throw 'SDK install failed' }
    Get-FileHash "$root\node_modules\@microsoft\mxc-sdk\bin\x64\mxc_ffi.dll"
    icacls.exe $root /grant '*S-1-5-32-545:(OI)(CI)RX' | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'Could not grant read access to the fixture' }
} finally { Pop-Location }
$password = ConvertTo-SecureString (([guid]::NewGuid().ToString('N')) + 'aA1!') -AsPlainText -Force
$user = New-LocalUser -Name $name -Password $password
try {
    $users = Get-LocalGroup -SID 'S-1-5-32-545'
    if (-not (Get-LocalGroupMember $users | Where-Object SID -eq $user.SID)) {
        Add-LocalGroupMember -Group $users -Member $user
    }
    $credential = [pscredential]::new("$env:COMPUTERNAME\$name", $password)
    New-Item -ItemType Directory "$root\cases" | Out-Null
    icacls.exe "$root\cases" /grant ("*" + $user.SID.Value + ':(OI)(CI)F') | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'Could not prepare the guest fixture directory' }
    $options = @{
        Credential = $credential
        WorkingDirectory = $root
        ArgumentList = '-NoProfile -NonInteractive -ExecutionPolicy Bypass -File run.ps1 -Guest'
        RedirectStandardOutput = "$root\stdout.log"
        RedirectStandardError = "$root\stderr.log"
    }
    $child = Start-Process powershell.exe @options -LoadUserProfile -Wait -PassThru
    Get-Content "$root\stdout.log","$root\stderr.log"
    if ($child.ExitCode -ne 0) { throw "Ordinary-user probe exited $($child.ExitCode)" }
} finally {
    Remove-LocalUser -SID $user.SID
    Remove-Item -LiteralPath $root -Recurse -Force
}
