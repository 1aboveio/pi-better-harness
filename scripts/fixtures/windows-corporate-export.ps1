# Called with the controller's administrator/SYSTEM-only evidence directory.
function Save-WindowsCorporateTimeline([string] $ProtectedCase, [string] $StageStatus) {
    $inputPath = Join-Path $ProtectedCase 'corporate-timeline-live.tsv'
    $buffer = New-Object byte[] (512KB)
    $rows = @()
    $state = 'capture-unavailable'
    try {
        $inputFile = Get-Item -LiteralPath $inputPath -Force
        if ($inputFile.PSIsContainer -or ($inputFile.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            throw 'Unexpected corporate capture file type.'
        }
        $stream = [IO.File]::Open($inputPath, 'Open', 'Read', 'ReadWrite')
        try {
            $length = [int][Math]::Min($stream.Length, $buffer.Length)
            $count = 0
            while ($count -lt $length) {
                $read = $stream.Read($buffer, $count, $length - $count)
                if (!$read) { break }
                $count += $read
            }
            $state = if ($stream.Length -gt $buffer.Length) { 'snapshot-limit' } else { 'captured' }
        } finally { $stream.Dispose() }
        $text = [Text.Encoding]::UTF8.GetString($buffer, 0, $count)
        $lines = $text -split '\r?\n'
        if ($lines.Count -gt 1) { $rows = @($lines[0..($lines.Count - 2)]) }
    } catch { }
    $open = [ordered]@{}
    foreach ($row in $rows) {
        $fields = $row -split "`t"
        if ($fields.Count -lt 4) { continue }
        if ($fields[0] -eq 'ordinary-untrusted' -and $fields.Count -ge 7) {
            $id = $fields[2..4] -join '/'
            $phase = $fields[5]
        } elseif ($fields[0] -eq 'privileged') {
            $id = 'privileged/' + $fields[2]
            $phase = $fields[3]
        } else { continue }
        if ($phase -eq 'start') { $open[$id] = $fields[1] }
        elseif ($phase -in 'end','failed','first-failure','failure') { $open.Remove($id) }
    }
    $captureState = if (($rows -match '^privileged\t[^\t]+\tpipe-capture\tunavailable\t') -or
        !($rows -match '^collector\t[^\t]+\tpipe-open$')) { 'ordinary-pipe-unavailable' }
        elseif (!($rows -match '^collector\t[^\t]+\t(?:pipe-closed|partial-line-dropped)$')) { 'ordinary-pipe-incomplete' }
        else { 'ordinary-pipe-closed' }
    @("controller`t$StageStatus`t$state`t$captureState") + $rows +
        @($open.GetEnumerator() | ForEach-Object { "in-flight`t$($_.Key)`t$($_.Value)" }) |
        Set-Content -LiteralPath (Join-Path $ProtectedCase 'corporate-timeline.tsv') -Encoding UTF8
}
