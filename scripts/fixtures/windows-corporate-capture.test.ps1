param([string] $EvidenceExample)
$ErrorActionPreference = 'Stop'
Add-Type -Path @("$PSScriptRoot/windows-corporate-capture.cs", "$PSScriptRoot/windows-product-account.cs")
. "$PSScriptRoot/windows-corporate-export.ps1"
$directory = Join-Path ([IO.Path]::GetTempPath()) ('pi-corporate-test-' + [guid]::NewGuid())
$null = New-Item -ItemType Directory -Path $directory
try {
    $path = Join-Path $directory 'corporate-timeline-live.tsv'
    $module = [Uri]::new((Join-Path $PSScriptRoot 'windows-corporate-timeline.mjs')).AbsoluteUri
    $child = @"
import assert from 'node:assert/strict';
import { corporateTimeline } from '$module';
const record = corporateTimeline('public-tools-fresh', true);
try {
  record('managed-identity-background', () => {
    assert.equal(false, true, 'canonical agent root differs: TOKEN_SECRET C:\Users\PERSON_SECRET');
  }, 'matching-agent-directory');
} catch { process.exitCode = 1; }
"@
    $entry = Join-Path $directory 'windows-public-tools.mjs'
    Set-Content -LiteralPath $entry -Value $child -Encoding UTF8
    $lines = & node $entry
    if ($LASTEXITCODE -ne 1) { throw 'Expected the injected assertion to fail' }
    $text = ($lines -join "`n") + "`n" + ('X' * 20000) + "`n" +
        "Runtime: install TOKEN_SECRET`nPI_CORPORATE`tpublic-tools-fresh`t2`ttool-subagent_spawn`tstart`t0`n" +
        "PI_CORPORATE`tpublic-tools-fresh`t3`ttool-bg_task_spawn`tstart`t0"
    $stream = [IO.MemoryStream]::new([Text.Encoding]::UTF8.GetBytes($text))
    $capture = [WindowsCorporateCapture]::new($stream, $path)
    if (!$capture.Finish(3000)) { throw 'Collector did not finish' }
    [WindowsCorporateCapture]::Owner($path, 'provisioner-cleanup', 'failed', 42, $null)
    Save-WindowsCorporateTimeline $directory 'timeout'
    $export = Get-Content -LiteralPath "$directory/corporate-timeline.tsv" -Raw
    if ($export -match 'TOKEN_SECRET|PERSON_SECRET|XXXXX|tool-bg_task_spawn' -or
        $export -notmatch 'managed-identity-background\tfirst-failure\t\d+\tmatching-agent-directory\tfalse\ttrue\tAssertionError\tERR_ASSERTION' -or
        $export -notmatch 'canonical agent root differs' -or $export -notmatch 'windows-public-tools\.mjs:\d+' -or
        $export -notmatch 'Runtime: install' -or
        $export -notmatch 'in-flight\tpublic-tools-fresh/2/tool-subagent_spawn' -or $export -notmatch 'line-truncated' -or
        $export -notmatch 'provisioner-cleanup\tfailed\t42' -or $export -notmatch 'partial-line-dropped') { throw "Unexpected export`n$export" }
    if ($EvidenceExample) { Copy-Item -LiteralPath "$directory/corporate-timeline.tsv" -Destination $EvidenceExample }
    Remove-Item -LiteralPath $path
    Save-WindowsCorporateTimeline $directory 'completed'
    if ((Get-Content -LiteralPath "$directory/corporate-timeline.tsv" -Raw) -notmatch 'capture-unavailable\tordinary-pipe-unavailable') {
        throw 'Missing data must be identified'
    }
    'Verified assertion, bounds, redaction, in-flight operation, cleanup failure and unavailable capture.'
    $private = New-Item -ItemType Directory -Path (Join-Path $directory 'protected')
    $direct = Join-Path $private.FullName 'embedded-timeline-live.tsv'
    $directTrace = @"
import { corporateTimeline } from '$module';
const record = corporateTimeline('product', true);
record('direct-smoke', () => {});
try {
  record('startup-profile-mixed', () => { throw Error('PRIVATE_PATH'); });
} catch { process.exitCode = 1; }
try {
  record('ordinary-cleanup', () => { throw Error('CLEANUP_SECRET'); });
} catch { process.exitCode = 1; }
"@
    $directRows = & node --input-type=module -e $directTrace
    if ($LASTEXITCODE -ne 1) { throw 'Expected the injected installed Direct check to fail.' }
    $invalid = "PI_CORPORATE`tproduct`t12`tPRIVATE_PATH`tstart`t0`n"
    $rawDirect = $invalid + ($directRows -join "`n") + "`n"
    $capture = [WindowsCorporateCapture]::new([IO.MemoryStream]::new([Text.Encoding]::UTF8.GetBytes($rawDirect)), $direct)
    if (!$capture.Finish(3000) -or
        [WindowsCorporateCapture]::ReadProductDiagnostic($direct) -cne 'stage=startup-profile-mixed phase=first-failure' -or
        [IO.File]::ReadAllText($direct) -match 'PRIVATE_PATH|CLEANUP_SECRET') {
        throw 'Installed Direct diagnostics must identify the first failing stage and redact ordinary output.'
    }
    Remove-Item -LiteralPath $direct
    $incomplete = "PI_CORPORATE`tproduct`t1`tdirect-smoke`tstart`t0`nPI_CORPORATE`tproduct`t2`tordinary-cleanup`tend`t12`n"
    $capture = [WindowsCorporateCapture]::new([IO.MemoryStream]::new([Text.Encoding]::UTF8.GetBytes($incomplete)), $direct)
    if (!$capture.Finish(3000) -or [WindowsCorporateCapture]::ReadProductDiagnostic($direct) -cne 'stage=direct-smoke phase=start') {
        throw 'An interrupted installed Direct check must retain its stage through cleanup.'
    }
    Remove-Item -LiteralPath $direct
    'Verified installed Direct first failure, interrupted stage and redaction through the protected collector.'
    $ordinary = New-Item -ItemType Directory -Path (Join-Path $directory 'ordinary')
    $expected = 'C:\fixture\node.exe'
    $actual = 'D:\' + ('long-path\' * 1000) + 'node.exe'
    if ($actual.Length -ne 10011) { throw 'The reviewer replay path changed length.' }
    $encode = { param($value) [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($value)) }
    $line = "PI_EMBEDDED_IDENTITY`tB`t42`tmismatch`t10`t12345`t$(& $encode $expected)`t$(& $encode $actual)"
    $maxPath = {
        param($drive, $character)
        $prefix = '\\?\' + $drive + ':\'
        $leaf = 'node.exe'
        $available = 32767 - $prefix.Length - $leaf.Length
        $segments = [int][Math]::Floor($available / 251)
        $remainder = $available % 251
        $component = $character.ToString() * 250 + '\'
        $suffix = if ($remainder) { $character.ToString() * ($remainder - 1) + '\' } else { '' }
        $prefix + $component * $segments + $suffix + $leaf
    }
    $maxExpected = & $maxPath 'C' ([char]0x754c)
    $maxActual = & $maxPath 'D' ([char]0x6c34)
    $maxLine = "PI_EMBEDDED_IDENTITY`twriter`t43`tmismatch`t10`t12346`t$(& $encode $maxExpected)`t$(& $encode $maxActual)"
    if ($maxExpected.Length -ne 32767 -or $maxActual.Length -ne 32767 -or $maxLine.Length -lt 260000) {
        throw 'The multibyte pair does not exercise the maximum path length.'
    }
    $invalidPath = $maxExpected.Insert(7, 'a')
    $invalidLine = "PI_EMBEDDED_IDENTITY`twriter`t99`tmismatch`t10`t12347`t$(& $encode $invalidPath)`t$(& $encode $actual)"
    $module = [Uri]::new((Join-Path $PSScriptRoot 'windows-runtime-generation.mjs')).AbsoluteUri
    $diagnosticModule = [Uri]::new((Join-Path $PSScriptRoot '../../packages/pi-better-server/test/support/installed-embedded-stages.mjs')).AbsoluteUri
    $completion = @"
import { publishWindowsEmbeddedSummary } from '$module';
import { embeddedFailureKind, writeEmbeddedDiagnostic, backgroundLaunchKind } from '$diagnosticModule';
const launch = backgroundLaunchKind({ isError: true, result: { content: [{ text: 'PRIVATE_PATH store-busy' }] } });
console.log(['PI_EMBEDDED_LAUNCH', launch, 234].join('\t'));
console.log(['PI_EMBEDDED_DRAIN', 3, 1, 1, 123, 456].join('\t'));
const workerTimeout = { code: 'EMBEDDED_WORKER_TIMEOUT', stack: 'PRIVATE_PATH', message: 'PRIVATE_PATH' };
writeEmbeddedDiagnostic('driver', 'startup', 'progress');
writeEmbeddedDiagnostic('driver', 'ordinary-subagent-admission', 'progress');
writeEmbeddedDiagnostic('driver', 'ordinary-subagent-admission', embeddedFailureKind(workerTimeout), workerTimeout);
const assertion = { code: 'ERR_ASSERTION', stack: 'PRIVATE_PATH/installed-embedded.acceptance.mjs:123:4' };
writeEmbeddedDiagnostic('driver', 'ordinary-subagent-admission', embeddedFailureKind(assertion), assertion);
writeEmbeddedDiagnostic('cleanup', 'namespace-cleanup', embeddedFailureKind(assertion), assertion);
writeEmbeddedDiagnostic('launcher', 'driver-run', 'child-exit', { status: 1 });
const foregrounds = Object.fromEntries(['embedded-A', 'embedded-B', 'embedded-subagent-sibling', 'embedded-reclaim', 'explicit-direct',
    'embedded-restricted', 'embedded-untrusted-state', 'embedded-degraded', 'embedded-degraded-explicit-direct']
    .map((name, i) => [name, { firstReplyMs: 7 + 2 * i, lifetimeMs: 8 + 2 * i, private: 'PRIVATE_PATH' }]));
publishWindowsEmbeddedSummary({ stageName: 'full', hosted: true, passed: true, candidateManifest: {},
    windowsPreparation: { sdkInstallMs: 100, registryReadyMs: 200, installAMs: 300, driverMs: 400, ignored: 'PRIVATE_PATH' },
    windowsTiming: { processes: { count: 1, ms: 2 }, endpoints: { count: 3, ms: 4 }, sessionManagerMs: 5, updateMs: 6, foregrounds },
    activeRpcMs: { samples: 12, median: 1.25, max: 27, unrelated: 'PRIVATE_PATH' } });
"@
    $emitted = & node --input-type=module -e $completion
    if ($LASTEXITCODE -ne 0) { throw 'Hosted completion emitter failed.' }
    $driver = "PI_EMBEDDED_DRIVER_MS`t" + ((1..24) -join "`t")
    $raw = "PI_EMBEDDED_FAILURE`tobserve-and-stop-from-B`tERR_ASSERTION`tinstalled-embedded.acceptance.mjs:123:4`n$line`n" +
        "PI_EMBEDDED_RESULT`tworker-readiness`t12345678-0000-4000-8000-000000000001`t$('a' * 64)`tworker-ready`n" +
        "$invalidLine`n$line`tunexpected`n" + ("$maxLine`n" * 9) +
        "PI_EMBEDDED_PHASE_MS`t1`t2`t3`t4`tPRIVATE_PATH`n" +
        "$driver`tPRIVATE_PATH`n" + ($driver -replace "`t24$", "`t3600001") + "`n" +
        "PI_EMBEDDED_DIAGNOSTIC`tdriver`tPRIVATE_PATH`tassertion`t12`t4`t0`n" +
        "PI_EMBEDDED_DIAGNOSTIC`tcleanup`tnamespace-cleanup`tassertion`t123`t4`t0`tPRIVATE_PATH`n" +
        "PI_EMBEDDED_LAUNCH`tPRIVATE_PATH`t100`nPI_EMBEDDED_DRAIN`t0`t1`t0`t1`t1`tPRIVATE_PATH`n" +
        "PI_EMBEDDED_DRAIN`t1`t0`t0`t-1`t2`nPI_EMBEDDED_LAUNCH`tok`t12345678`n" +
        "PI_EMBEDDED_RPC`t12`t1.250`t27.000`tms`tPRIVATE_PATH`n" + ($emitted -join "`n") +
        "`nPI_EMBEDDED_LAUNCH`tok`t1`nPI_EMBEDDED_DRAIN`t1`t0`t0`t1`t1`n$line"
    [IO.File]::WriteAllText((Join-Path $ordinary.FullName 'diagnostic.json'), $maxActual)
    $live = Join-Path $private.FullName 'embedded-timeline-live.tsv'
    $capture = [WindowsCorporateCapture]::new([IO.MemoryStream]::new([Text.Encoding]::UTF8.GetBytes($raw)), $live)
    if (!$capture.Finish(3000)) { throw 'Embedded collector did not finish' }
    Remove-Item -LiteralPath $ordinary.FullName -Recurse -Force
    $protectedPath = Join-Path $private.FullName 'embedded-stage.tsv'
    $protectedRows = [IO.File]::ReadAllLines($protectedPath)
    if ($protectedRows.Count -ne 10 -or (Get-Item -LiteralPath $protectedPath).Length -gt 2MB) {
        throw "Expected ten protected Embedded rows within the capture budget, found $($protectedRows.Count)"
    }
    $row = $protectedRows[1].Split("`t")
    if ($row[0] -cne 'ordinary-untrusted' -or $row[2] -cne 'PI_EMBEDDED_IDENTITY' -or
        $row[3] -cne 'B' -or $row[4] -cne '42' -or
        [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($row[8])) -cne $expected -or
        [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($row[9])) -cne $actual) { throw 'Embedded capture lost the exact ASCII path pair.' }
    foreach ($entry in $protectedRows[3..9]) {
        $row = $entry.Split("`t")
        if ($row[3] -cne 'writer' -or $row[4] -cne '43' -or
            [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($row[8])) -cne $maxExpected -or
            [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($row[9])) -cne $maxActual) { throw 'Embedded capture lost the exact multibyte path pair.' }
    }
    $summary = [WindowsCorporateCapture]::ReadEmbeddedRpcSummary($live)
    if ([WindowsCorporateCapture]::ReadEmbeddedLaunch($live) -cne "PI_EMBEDDED_LAUNCH`tstore-busy`t234" -or
        [WindowsCorporateCapture]::ReadEmbeddedDrain($live) -cne "PI_EMBEDDED_DRAIN`t3`t1`t1`t123`t456" -or
        @(Select-String -LiteralPath $live -Pattern 'PI_EMBEDDED_(LAUNCH|DRAIN)').Count -ne 2) { throw 'Expected only the first valid launch and drain summaries.' }
    if ([WindowsCorporateCapture]::ReadEmbeddedPhaseSummary($live) -cne "PI_EMBEDDED_PHASE_MS`t100`t200`t300`t400") { throw 'Hosted phase durations did not match.' }
    if ([WindowsCorporateCapture]::ReadEmbeddedDriverSummary($live) -cne $driver -or
        @(Select-String -LiteralPath $live -SimpleMatch 'PI_EMBEDDED_DRIVER_MS').Count -ne 1) { throw 'Hosted driver durations did not match.' }
    $diagnostics = [WindowsCorporateCapture]::ReadEmbeddedDiagnostics($live)
    $expectedDiagnostics = @(
        "PI_EMBEDDED_DIAGNOSTIC`tdriver`tordinary-subagent-admission`tworker-timeout`t0`t0`t0",
        "PI_EMBEDDED_DIAGNOSTIC`tcleanup`tnamespace-cleanup`tassertion`t123`t4`t0",
        "PI_EMBEDDED_DIAGNOSTIC`tlauncher`tdriver-run`tchild-exit`t0`t0`t1",
        "PI_EMBEDDED_DIAGNOSTIC`tdriver`tordinary-subagent-admission`tprogress`t0`t0`t0"
    )
    if (($diagnostics -join "`n") -cne ($expectedDiagnostics -join "`n")) { throw 'Hosted diagnostics did not retain the first failures and last stage.' }
    if ($summary -cne "PI_EMBEDDED_RPC`t12`t1.250`t27.000`tms" -or
        [IO.File]::ReadAllText($live) -match 'PI_EMBEDDED_IDENTITY|PRIVATE_PATH' -or
        [IO.File]::ReadAllText($protectedPath).Contains('PI_EMBEDDED_RPC')) { throw 'Hosted timing readback was missing or exposed private data.' }
    'Verified exact long ASCII and maximum multibyte path readback after ordinary teardown, capture limits, and hosted numeric timing output.'
    $fallback = Join-Path (New-Item -ItemType Directory -Path "$directory/fallback").FullName 'embedded-timeline-live.tsv'
    $launcherFailure = "PI_EMBEDDED_DIAGNOSTIC`tlauncher`tdriver-run`twatchdog`t0`t0`t1"
    $capture = [WindowsCorporateCapture]::new([IO.MemoryStream]::new([Text.Encoding]::UTF8.GetBytes("$launcherFailure`n")), $fallback)
    if (!$capture.Finish(3000) -or ([WindowsCorporateCapture]::ReadEmbeddedDiagnostics($fallback) -join "`n") -cne $launcherFailure) {
        throw 'Hosted launcher failure must survive without a driver record.'
    }
} finally { Remove-Item -LiteralPath $directory -Force -Recurse }
