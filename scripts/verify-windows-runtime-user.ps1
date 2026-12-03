param([Parameter(Mandatory)][string] $Packs)
$ErrorActionPreference = 'Stop'
# Provision the disposable account on the hosted CI machine. Run every installation
# assertion with that account's profile, Windows token and file permissions.
$name = 'Pi Runtime Test'
$password = ConvertTo-SecureString (([guid]::NewGuid().ToString('N')) + 'z9A!') -AsPlainText -Force
$user = New-LocalUser -Name $name -Password $password
try {
    $root = Join-Path $env:PUBLIC ("pi-runtime-fixtures-" + [guid]::NewGuid())
    $scripts = New-Item -ItemType Directory -Path "$root/scripts" -Force
    New-Item -ItemType Directory -Path "$root/packages/pi-better-harness" -Force | Out-Null
    Copy-Item "$PSScriptRoot/verify-windows-managed-artifact.mjs" $scripts.FullName
    Copy-Item "$PSScriptRoot/../packages/pi-better-harness/package.json" "$root/packages/pi-better-harness"
    Copy-Item $Packs "$root/packs" -Recurse
    Copy-Item (Get-Command node.exe).Source "$root/node.exe"
    $credential = [pscredential]::new("$env:COMPUTERNAME\$name", $password)
    $child = Start-Process "$root/node.exe" -Credential $credential -LoadUserProfile -WorkingDirectory $root -Wait -PassThru `
        -ArgumentList 'scripts/verify-windows-managed-artifact.mjs','packs' -RedirectStandardOutput "$root/out.log" -RedirectStandardError "$root/err.log"
    Get-Content "$root/out.log"
    Get-Content "$root/err.log"
    if ($child.ExitCode -ne 0) { throw "Ordinary-user Windows runtime test exited $($child.ExitCode)." }
} finally {
    Remove-LocalUser -SID $user.SID
    if ($root -and (Test-Path $root)) { Remove-Item -LiteralPath $root -Recurse -Force }
}
