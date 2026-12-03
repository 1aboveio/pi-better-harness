[CmdletBinding()]
param(
    [Parameter(Mandatory)][string] $Results,
    [string] $Packs,
    [ValidatePattern('^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$')][string] $RegistryVersion
)
$ErrorActionPreference = 'Stop'
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
if ($identity.Name -ne "$env:COMPUTERNAME\Pi Product Test" -or $identity.Groups.Value -contains 'S-1-5-32-544' -or (Get-Process -Id $PID).SessionId -eq 0) {
    throw 'Sign in to the Windows desktop as the ordinary Pi Product Test user.'
}
if (!$Packs) { $Packs = Join-Path $PSScriptRoot "../runtime-packs" }
$env:WINVM_PACKS = (Resolve-Path -LiteralPath $Packs).Path
if ($RegistryVersion -and !(Test-Path -LiteralPath "$env:WINVM_PACKS/pi-better-harness-$RegistryVersion.tgz" -PathType Leaf)) {
    throw "The synced Harness tarball must match registry version $RegistryVersion."
}
# A fresh directory prevents an old peer acknowledgment from satisfying this run.
$Results = (New-Item -ItemType Directory -Path $Results).FullName
$env:WINVM_RESULTS = $Results
New-Item -ItemType Directory -Path "$Results/exchange" | Out-Null
$env:Path = "C:\Program Files\PiWinVM\node-v22.23.5-win-x64;C:\Program Files\PiWinVM\git\cmd;$env:Path"
Push-Location -LiteralPath "$PSScriptRoot/.."
try {
    @(
        $identity.Name
        "Session $((Get-Process -Id $PID).SessionId)"
        (Get-CimInstance Win32_OperatingSystem).Caption
        (node --version)
        (npm.cmd --version)
        (git --version)
        (Get-ChildItem -LiteralPath $env:WINVM_PACKS -Filter '*.tgz' | ForEach-Object { "$($_.Name) $((Get-FileHash $_.FullName).Hash)" })
    ) | Set-Content -LiteralPath "$Results/environment.log"
    & cmd.exe /d /c 'node scripts\verify-windows-managed-artifact.mjs "%WINVM_PACKS%" "%WINVM_RESULTS%\exchange" > "%WINVM_RESULTS%\service.log" 2>&1'
    $service = $LASTEXITCODE
    if ($RegistryVersion) {
        $env:WINVM_VERSION = $RegistryVersion
        & cmd.exe /d /c 'node scripts\verify-windows-product.mjs --registry "%WINVM_VERSION%" > "%WINVM_RESULTS%\product.log" 2>&1'
    } else {
        & cmd.exe /d /c 'node scripts\verify-windows-product.mjs "%WINVM_PACKS%" > "%WINVM_RESULTS%\product.log" 2>&1'
    }
    $product = $LASTEXITCODE
    "service=$service product=$product" | Tee-Object -FilePath "$Results/result.txt"
    if ($service -ne 0 -or $product -ne 0) { throw "Windows acceptance failed. See $Results." }
} finally {
    Pop-Location
}
