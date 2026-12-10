$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
if ($env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or $env:RUNNER_OS -ne 'Windows' -or $env:RUNNER_ARCH -ne 'X64') {
    throw 'This pilot requires its GitHub-hosted Windows x64 job.'
}
$root = Join-Path $env:RUNNER_TEMP '1161-windows-warm-daemon'
$evidence = Join-Path $root 'evidence'
New-Item -ItemType Directory -Path $root | Out-Null
New-Item -ItemType Directory -Path $evidence | Out-Null
$identity = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$node = (Get-Command node.exe).Source
if ((& $node --version) -ne 'v24.22.3') { throw 'Unexpected host Node version.' }
$baseline = Join-Path $PWD 'pilot-baseline-source'
$candidate = Join-Path $PWD 'pilot-candidate-source'
function Assert-Revision($directory, $commit, $tree) {
    if ((git -C $directory rev-parse HEAD) -ne $commit -or $LASTEXITCODE -ne 0) { throw "Unexpected checkout $directory" }
    if ((git -C $directory rev-parse 'HEAD^{tree}') -ne $tree -or $LASTEXITCODE -ne 0) { throw "Unexpected tree $directory" }
    git -C $directory diff --quiet HEAD
    if ($LASTEXITCODE -ne 0) { throw "Modified checkout $directory" }
}
Assert-Revision $baseline '6df5436f6fa91a8653bcd358beaa6f51cd48dd08' 'd8d3951d1854361bc5485ef8f60d0062f35df43c'
Assert-Revision $candidate '03e744aaea02d73e396ff93981ac5fb731e27dc6' '24f6fb7662662e85c0123fa0947a78054c93aa7c'
$privateLock = 'packages/pi-better-server/scripts/private-runtime/package-lock.json'
foreach ($checkout in @($baseline, $candidate)) {
    if ((Get-FileHash -LiteralPath "$checkout/$privateLock").Hash.ToLowerInvariant() -ne 'a73c77db3b9069efbd71e39eeae0decd0f413f5578556a0297e458f31454a586') {
        throw 'Committed private runtime lock mismatch.'
    }
}
$driver = 'scripts/performance/measure-installed-runtime.mjs'
if ((Get-FileHash -LiteralPath "$candidate/$driver").Hash.ToLowerInvariant() -ne '224701e7e9b307a20c236397529dd5f8c6795f253df28afa0820966ed586be86') {
    throw 'Retained driver mismatch. Check checkout line endings.'
}
$tool = Join-Path $root 'npm-tool'
New-Item -ItemType Directory -Path $tool | Out-Null
$archive = Join-Path $root 'npm-11.19.1.tgz'
Invoke-WebRequest 'https://registry.npmjs.org/npm/-/npm-11.19.1.tgz' -OutFile $archive -TimeoutSec 60
$npmHash = & $node -e 'console.log(require("node:crypto").createHash("sha512").update(require("node:fs").readFileSync(process.argv[1])).digest("base64"))' $archive
if ($LASTEXITCODE -ne 0 -or $npmHash -ne 'ztsxKxt/kkIaAs+2i0GU6I+DRmUdrNasxTZKJe9TCdSjKxlhah/4r/hl5ygMD6XAg1qZ9c2TNomR4qgOydp10g==') {
    throw 'Unexpected npm archive integrity.'
}
tar.exe -xzf $archive -C $tool
if ($LASTEXITCODE -ne 0) { throw 'npm archive extraction failed.' }
$daemonNodeName = 'node-v24.14.1-win-x64.zip'
$daemonNode = Join-Path $root $daemonNodeName
Invoke-WebRequest "https://nodejs.org/dist/v24.14.1/$daemonNodeName" -OutFile $daemonNode -TimeoutSec 60
if ((Get-FileHash -LiteralPath $daemonNode).Hash.ToLowerInvariant() -ne '6e50ce5498c0cebc20fd39ab3ff5df836ed2f8a31aa093cecad8497cff126d70') {
    throw 'Unexpected official Windows private Node archive.'
}
$seed = Join-Path $root 'npm-seed'
& $node "$PSScriptRoot/seed-cache.mjs" "$tool/package/bin/npm-cli.js" $seed > "$evidence/seed.stdout" 2> "$evidence/seed.stderr"
if ($LASTEXITCODE -ne 0) { throw "Public npm seed failed with exit $LASTEXITCODE. See seed.stdout and seed.stderr." }
$seedContent = Join-Path $seed '_cacache/content-v2'
if (!(Test-Path -LiteralPath $seedContent -PathType Container)) { throw 'Missing verified npm seed content.' }
$files = @(
    $driver,
    'scripts/performance/installed-runtime-observations.mjs',
    'scripts/performance/installed-runtime-mode.ts',
    'scripts/performance/installed-runtime-probe.mjs',
    'packages/pi-better-server/src/daemon-owner.ts',
    'packages/pi-better-server/src/runtime/windows-native.ts',
    'packages/pi-better-server/test/fixtures/agent/extensions/fake.ts'
)
function Snapshot($destination) {
    $os = Get-CimInstance Win32_OperatingSystem
    $cpu = Get-CimInstance Win32_PerfRawData_PerfOS_Processor -Filter "Name='_Total'"
    [ordered]@{ at = [DateTime]::UtcNow.ToString('o'); os = $os.Caption; build = $os.BuildNumber; freePhysicalKiB = $os.FreePhysicalMemory;
        image = $env:ImageVersion; hostCpuTimestamp100ns = [string]$cpu.Timestamp_Sys100NS; hostProcessorTimeRaw = [string]$cpu.PercentProcessorTime } |
        ConvertTo-Json | Set-Content -LiteralPath $destination -Encoding utf8
}

foreach ($side in @('baseline', 'candidate')) {
    $tag = if ($side -eq 'baseline') { 'B' } else { 'C' }
    $name = 'Pi1161' + $tag + [guid]::NewGuid().ToString('N').Substring(0, 8)
    $fixture = Join-Path $root $side
    $exchange = Join-Path $fixture 'evidence'
    $output = Join-Path $evidence $side
    New-Item -ItemType Directory -Path $fixture,$exchange,$output | Out-Null
    Copy-Item -LiteralPath $node -Destination "$fixture/node.exe"
    Copy-Item -LiteralPath $daemonNode -Destination $fixture
    Copy-Item -LiteralPath $tool -Destination "$fixture/npm-tool" -Recurse
    # Each ordinary account receives only the verified content bytes, under its existing fixture ACL.
    Copy-Item -LiteralPath $seedContent -Destination "$fixture/seed-content-v2" -Recurse
    Copy-Item -LiteralPath "$PSScriptRoot/$side","$PSScriptRoot/pi" -Destination $fixture -Recurse
    foreach ($file in @('pins.json','adapter.mjs','native.mjs','blocked-driver.mjs','run.mjs','npm-offline.mjs','verify-client.mjs',
        'stage-daemon.mjs','warm-daemon.mjs')) {
        Copy-Item -LiteralPath "$PSScriptRoot/$file" -Destination $fixture
    }
    foreach ($file in $files) {
        $destination = Join-Path "$fixture/fixture" $file
        New-Item -ItemType Directory -Path (Split-Path $destination) -Force | Out-Null
        Copy-Item -LiteralPath "$candidate/$file" -Destination $destination
    }
    $user = $null
    $child = $null
    $profilePath = $null
    try {
        # Same ordinary-profile launcher pattern as verify-windows-runtime-user.ps1.
        $password = ConvertTo-SecureString ([guid]::NewGuid().ToString('N') + 'z9A!') -AsPlainText -Force
        $user = New-LocalUser -Name $name -Password $password
        $sid = $user.SID.Value
        icacls.exe $fixture /inheritance:r /grant:r "*${identity}:(OI)(CI)F" '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' "*${sid}:(OI)(CI)RX" | Out-Null
        if ($LASTEXITCODE -ne 0) { throw 'Could not restrict access to the temporary fixture.' }
        icacls.exe $exchange /grant:r "*${sid}:(OI)(CI)M" | Out-Null
        if ($LASTEXITCODE -ne 0) { throw 'Could not set evidence exchange access.' }
        $credential = [pscredential]::new("$env:COMPUTERNAME\$name", $password)
        $init = Start-Process "$env:WINDIR/System32/whoami.exe" -Credential $credential -LoadUserProfile -WorkingDirectory $fixture -Wait -PassThru -RedirectStandardOutput "$fixture/user.txt"
        if ($init.ExitCode -ne 0) { throw 'Could not initialize the ordinary test profile.' }
        $profilePath = (Get-CimInstance Win32_UserProfile -Filter "SID='$sid'").LocalPath
        if (!$profilePath -or !(Test-Path -LiteralPath $profilePath)) { throw 'Missing test profile.' }
        if ((Get-Volume -DriveLetter ([IO.Path]::GetPathRoot($profilePath).Substring(0, 1))).FileSystem -ne 'NTFS') { throw 'Expected a local NTFS profile.' }
        Snapshot "$output/before.json"
        $child = Start-Process "$fixture/node.exe" -ArgumentList @('run.mjs', $side, $name, ('"' + $profilePath + '"')) `
            -Credential $credential -LoadUserProfile -WorkingDirectory $fixture -PassThru `
            -RedirectStandardOutput "$output/worker.stdout" -RedirectStandardError "$output/worker.stderr"
        $null = $child.Handle
        # The original 570 s trial envelope plus the separate 410 s staging subprocess cap.
        if (!$child.WaitForExit(980000)) { throw 'Ordinary-user staging and benchmark exceeded their combined outer deadline.' }
        $child.ExitCode | Set-Content -LiteralPath "$output/account-exit.txt"
        Snapshot "$output/after.json"
        if ($child.ExitCode -ne 0) { throw "Ordinary-user $side benchmark failed with exit $($child.ExitCode)." }
        if (!(Test-Path -LiteralPath "$exchange/verification.json")) { throw "Missing $side verified result." }
    } finally {
        if ($child -and !$child.HasExited) { $child.Kill($true); if (!$child.WaitForExit(10000)) { throw 'Ordinary-user launcher still live.' } }
        if ($child) { $child.Dispose() }
        foreach ($allowed in @('prepared.json','command.json','driver-exit.json','cleanup.json','verification.json','forced-cleanup.json',
            'staged.json','reuse-check.json','stage-verification.json','stage-exit.json','daemon.log',
            'report.json','install.log','pi-0.jsonl','pi-0.stderr','samples','pi-install.log','client-install.log')) {
            if (Test-Path -LiteralPath "$exchange/$allowed") { Copy-Item -LiteralPath "$exchange/$allowed" -Destination $output -Recurse }
        }
        if ($user) {
            $remaining = @(Get-CimInstance Win32_Process | Where-Object {
                $owner = Invoke-CimMethod -InputObject $_ -MethodName GetOwnerSid -ErrorAction SilentlyContinue
                $owner -and $owner.ReturnValue -eq 0 -and $owner.Sid -eq $user.SID.Value
            } | Select-Object -ExpandProperty ProcessId)
            Remove-LocalUser -SID $user.SID
            $testProfile = Get-CimInstance Win32_UserProfile -Filter "SID='$($user.SID.Value)'"
            if ($remaining.Count -gt 0) { throw "Owned profile processes remain: $remaining" }
            if ($testProfile -and $testProfile.Loaded) { throw 'Test profile is still loaded.' }
            if ($testProfile) { $testProfile | Remove-CimInstance }
            if (Get-CimInstance Win32_UserProfile -Filter "SID='$($user.SID.Value)'") { throw 'Test profile still registered.' }
            if ($profilePath -and (Test-Path -LiteralPath $profilePath)) { throw 'Test profile directory remains.' }
            if (Get-LocalUser -SID $user.SID -ErrorAction SilentlyContinue) { throw 'Test account still registered.' }
            [ordered]@{ accountRemoved = $true; profileRemoved = $true; remainingOwnedPids = $remaining } |
                ConvertTo-Json | Set-Content -LiteralPath "$output/profile-cleanup.json"
        }
    }
}
& $node "$PSScriptRoot/compare.mjs" $evidence
if ($LASTEXITCODE -ne 0) { throw 'Pair validation failed.' }
