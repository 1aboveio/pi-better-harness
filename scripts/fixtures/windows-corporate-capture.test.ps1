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
    $ordinary = New-Item -ItemType Directory -Path (Join-Path $directory 'ordinary')
    $expected = 'C:\fixture\node.exe'
    $actual = 'D:\' + ('long-path\' * 400) + 'node.exe'
    $encode = { param($value) [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($value)) }
    $line = "PI_EMBEDDED_IDENTITY`tB`t42`tmismatch`t10`t12345`t$(& $encode $expected)`t$(& $encode $actual)"
    $raw = "PI_EMBEDDED_FAILURE`tobserve-and-stop-from-B`tERR_ASSERTION`tinstalled-embedded.acceptance.mjs:123:4`n$line`n" +
        "PI_EMBEDDED_RESULT`tworker-readiness`t12345678-0000-4000-8000-000000000001`t$('a' * 64)`tworker-ready`n" +
        "$line`tunexpected`n$line"
    [IO.File]::WriteAllText((Join-Path $ordinary.FullName 'diagnostic.json'), $actual)
    $live = Join-Path $private.FullName 'embedded-timeline-live.tsv'
    $capture = [WindowsCorporateCapture]::new([IO.MemoryStream]::new([Text.Encoding]::UTF8.GetBytes($raw)), $live)
    if (!$capture.Finish(3000)) { throw 'Embedded collector did not finish' }
    Remove-Item -LiteralPath $ordinary.FullName -Recurse -Force
    $protectedRows = [IO.File]::ReadAllLines((Join-Path $private.FullName 'embedded-stage.tsv'))
    if ($protectedRows.Count -ne 3) { throw "Expected three protected Embedded rows, found $($protectedRows.Count)" }
    $row = $protectedRows[1].Split("`t")
    if ($row[0] -cne 'ordinary-untrusted' -or $row[2] -cne 'PI_EMBEDDED_IDENTITY' -or
        $row[3] -cne 'B' -or $row[4] -cne '42' -or
        [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($row[8])) -cne $expected -or
        [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($row[9])) -cne $actual -or
        [IO.File]::ReadAllText($live).Contains('PI_EMBEDDED_IDENTITY')) { throw 'Embedded capture lost exact protected evidence.' }
    'Verified protected Embedded evidence readback after ordinary teardown.'
} finally { Remove-Item -LiteralPath $directory -Force -Recurse }
