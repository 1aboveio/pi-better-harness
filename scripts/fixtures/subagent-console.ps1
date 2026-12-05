param([int]$BootstrapId, [int]$CliId, [switch]$BatchSession)
$ErrorActionPreference = 'Stop'
Add-Type @'
using System;
using System.Runtime.InteropServices;
public class ConsoleProbe {
    [DllImport("kernel32.dll", SetLastError=true)] public static extern bool AttachConsole(uint pid);
    [DllImport("kernel32.dll")] public static extern bool FreeConsole();
    [DllImport("kernel32.dll")] public static extern IntPtr GetConsoleWindow();
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hwnd);
    [DllImport("user32.dll", SetLastError=true)] public static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint access);
    [DllImport("user32.dll")] public static extern bool CloseDesktop(IntPtr desktop);
}
'@
function Read-Console([int]$Target) {
    [void][ConsoleProbe]::FreeConsole()
    if ([ConsoleProbe]::AttachConsole($Target)) {
        $handleValue = [ConsoleProbe]::GetConsoleWindow()
        return [ordered]@{pid=$Target; attached=$true; visible=[ConsoleProbe]::IsWindowVisible($handleValue)}
    }
    $code = [Runtime.InteropServices.Marshal]::GetLastWin32Error()
    if ($code -ne 6) { throw "AttachConsole($Target) failed with $code" }
    return [ordered]@{pid=$Target; attached=$false; visible=$false}
}
$session = (Get-Process -Id $PID).SessionId
if ($BatchSession -and $session -eq 0) {
    $outer = Read-Console $BootstrapId
    $inner = Read-Console $CliId
    [ordered]@{session=$session; inputDesktop=$false; bootstrap=$outer; cli=$inner} | ConvertTo-Json -Compress
    if ($outer.visible -or $inner.visible) { throw "Visible service console in the batch session" }
    return
}
$desktop = [ConsoleProbe]::OpenInputDesktop(0, $false, 1)
if ($desktop -eq [IntPtr]::Zero -or $session -eq 0) { throw "No interactive input desktop in session $session" }
[void][ConsoleProbe]::CloseDesktop($desktop)
$control = Start-Process -FilePath "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe" -ArgumentList '-NoProfile','-Command','Start-Sleep 30' -WindowStyle Normal -PassThru
try {
    Start-Sleep -Milliseconds 500
    $positive = Read-Console $control.Id
    $outer = Read-Console $BootstrapId
    $inner = Read-Console $CliId
    $data = [ordered]@{session=$session; inputDesktop=$true; control=$positive; bootstrap=$outer; cli=$inner}
    $data | ConvertTo-Json -Compress
    if (!$positive.visible -or $outer.visible -or $inner.visible) { throw "Visible-console check failed" }
} finally {
    Stop-Process -Id $control.Id -ErrorAction SilentlyContinue
}
