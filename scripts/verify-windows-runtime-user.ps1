[CmdletBinding(DefaultParameterSetName='Provision')]
param(
    [Parameter(Mandatory,ParameterSetName='Provision')][string] $Packs,
    [Parameter(ParameterSetName='Provision')][switch] $Product,
    [Parameter(ParameterSetName='Provision')][switch] $DirectOnly,
    [Parameter(Mandatory,ParameterSetName='Peer')][string] $ObservePipeIn
)
$ErrorActionPreference = 'Stop'

function Test-ForeignPipe([string] $exchange) {
    $endpoint = [IO.File]::ReadAllText("$exchange/pipe.txt")
    if ($endpoint -notmatch '^\\\\\.\\pipe\\pi-better-server-[a-f0-9]{64}$') { throw 'Unexpected pipe path.' }
    $pipeName = $endpoint.Substring(9)
    foreach ($direction in @('InOut','In')) {
        $pipe = [IO.Pipes.NamedPipeClientStream]::new('.', $pipeName, $direction)
        try { $pipe.Connect(3000); throw "Cross-user $direction pipe access was granted." }
        catch [UnauthorizedAccessException] { Write-Host "Windows denied $direction pipe access from the peer account." }
        finally { $pipe.Dispose() }
    }
    New-Item -ItemType File -Path "$exchange/denied" | Out-Null
}

if ($PSCmdlet.ParameterSetName -eq 'Peer') {
    $deadline = (Get-Date).AddMinutes(12)
    while (!(Test-Path "$ObservePipeIn/pipe.txt")) {
        if ((Get-Date) -ge $deadline) { throw 'Timed out waiting for the service pipe.' }
        Start-Sleep -Milliseconds 200
    }
    try { Test-ForeignPipe $ObservePipeIn }
    catch { New-Item -ItemType File -Path "$ObservePipeIn/failed" -Force | Out-Null; throw }
    return
}

# A VM administrator can provision a separate ordinary account for this fixture.
$name = if ($Product) { 'Pi Product Test' } else { 'Pi Runtime Test' }
$password = ConvertTo-SecureString (([guid]::NewGuid().ToString('N')) + 'z9A!') -AsPlainText -Force
$user = New-LocalUser -Name $name -Password $password
try {
    $root = Join-Path $env:PUBLIC ("pi-runtime-fixtures-" + [guid]::NewGuid())
    $scripts = New-Item -ItemType Directory -Path "$root/scripts" -Force
    Copy-Item "$PSScriptRoot/verify-windows-managed-artifact.mjs" $scripts.FullName
    Copy-Item $Packs "$root/packs" -Recurse
    Copy-Item (Get-Command node.exe).Source "$root/node.exe"
    Copy-Item "$PSScriptRoot/verify-windows-runtime-service.mjs" $scripts.FullName
    $exchange = New-Item -ItemType Directory -Path "$root/exchange"
    icacls.exe $exchange.FullName /grant ("*{0}:(OI)(CI)M" -f $user.SID.Value) | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'Could not create the test rendezvous.' }
    $credential = [pscredential]::new("$env:COMPUTERNAME\$name", $password)
    if ($Product) {
        Copy-Item "$PSScriptRoot/verify-windows-product.mjs" $scripts.FullName
        $fixtures = New-Item -ItemType Directory -Path "$scripts/fixtures"
        $support = New-Item -ItemType Directory -Path "$root/packages/pi-better-server/test/support" -Force
        Copy-Item "$PSScriptRoot/fixtures/windows-public-tools.mjs","$PSScriptRoot/fixtures/subagent-console.ps1" $fixtures.FullName
        Copy-Item "$PSScriptRoot/../packages/pi-better-server/test/support/subagent-offline-model.ts" $support.FullName
        Copy-Item "$PSScriptRoot/smoke-subagent-bootstrap.mjs" $scripts.FullName
        Copy-Item "$PSScriptRoot/smoke-direct-subagents.mjs" $scripts.FullName
        Copy-Item "$PSScriptRoot/fixtures/subagent-console.mjs" $fixtures.FullName
        Copy-Item "$PSScriptRoot/../packages/pi-better-server/package.json" "$root/packages/pi-better-server"
        $modules = New-Item -ItemType Directory -Path "$root/node_modules"
        $npm = Join-Path (Split-Path (Get-Command npm.cmd).Source) 'node_modules/npm'
        Copy-Item $npm "$($modules.FullName)/npm" -Recurse
        $productArgs = @('scripts/verify-windows-product.mjs','packs')
        if ($DirectOnly) { $productArgs += '--direct-only' }
        $child = Start-Process "$root/node.exe" -Credential $credential -LoadUserProfile -WorkingDirectory $root -Wait -PassThru `
            -ArgumentList $productArgs -RedirectStandardOutput "$root/out.log" -RedirectStandardError "$root/err.log"
        Get-Content "$root/out.log", "$root/err.log"
        if ($child.ExitCode -ne 0) { throw "Installed Windows public tools exited $($child.ExitCode)." }
        return
    }
    $child = Start-Process "$root/node.exe" -Credential $credential -LoadUserProfile -WorkingDirectory $root -PassThru `
        -ArgumentList 'scripts/verify-windows-managed-artifact.mjs','packs' -RedirectStandardOutput "$root/out.log" -RedirectStandardError "$root/err.log"
    $deadline = (Get-Date).AddMinutes(7)
    while (!$child.HasExited -and !(Test-Path "$exchange/pipe.txt") -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 100 }
    if (Test-Path "$exchange/pipe.txt") {
        Test-ForeignPipe $exchange.FullName
    }
    if (!$child.WaitForExit(90000)) { throw 'Windows service verification timed out.' }
    if ($child.ExitCode -ne 0) { throw "Ordinary-user Windows runtime test exited $($child.ExitCode)." }
} catch {
    Write-Host ("Windows acceptance failed: " + $_.Exception.Message)
    throw
} finally {
    if ($child) {
        if (!$child.HasExited) {
            New-Item -ItemType File -Path "$exchange/failed" -Force | Out-Null
            if (!$child.WaitForExit(60000)) { $child.Kill($true); $child.WaitForExit() }
        }
        $child.Dispose()
    }
    if (Test-Path "$root/out.log") { Get-Content "$root/out.log" }
    if (Test-Path "$root/err.log") { Get-Content "$root/err.log" }
    Remove-LocalUser -SID $user.SID
    if ($root -and (Test-Path $root)) { Remove-Item -LiteralPath $root -Recurse -Force -ErrorAction Continue }
}
