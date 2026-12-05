import { execFile, spawn, type ExecFileOptionsWithStringEncoding } from "node:child_process";
import { lstatSync, mkdtempSync, realpathSync, rmSync, rmdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { checkDirectory } from "../startup/stage-local.ts";
import { ensureWindowsDirectory } from "./windows-directory.ts";
import { isPrivateRuntimePath, windowsSystemRoot } from "./windows-native.ts";

const windows = process.platform === "win32";

/** Only used with an already verified executable and fixed, non-interactive arguments. */
export async function probeProcess(file: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, signal?: AbortSignal, timeout = 3000) {
  if (signal?.aborted) return "cancelled";
  return new Promise<string>(resolve => {
    const child = spawn(file, args, { cwd, env, windowsHide: true, detached: !windows, stdio: "ignore" });
    let reason: string | undefined;
    const stop = (why: string) => {
      reason ??= why;
      if (child.pid === undefined) return;
      try {
        if (windows) child.kill("SIGKILL");
        else process.kill(-child.pid, "SIGKILL");
      } catch { /* The process can exit while being cancelled. */ }
    };
    const abort = () => stop("cancelled");
    const timer = setTimeout(() => stop("timeout"), timeout);
    signal?.addEventListener("abort", abort, { once: true });
    child.on("error", (error: NodeJS.ErrnoException) => {
      reason ??= ["EPERM", "EACCES"].includes(error.code ?? "") ? "os-execution-denied" : "spawn-error";
    });
    child.once("close", code => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      resolve(reason ?? (code === 0 ? "exited-zero" : "nonzero-exit"));
    });
  });
}

export async function probePrivateStorage(parent: string, run: (cwd: string, env: NodeJS.ProcessEnv) => Promise<string>) {
  if (windows) ensureWindowsDirectory(parent, false);
  else if (!checkDirectory(parent, false) || realpathSync(parent) !== parent) throw new Error("Unverified probe parent");
  const path = mkdtempSync(join(parent, ".doctor-"));
  let owned = false;
  let reason = "storage-refused", cleanup = true;
  try {
    if (!isPrivateRuntimePath(path, lstatSync(path))) throw new Error("Probe directory is not private");
    owned = true;
    const file = join(path, "check");
    writeFileSync(file, "runtime doctor\n", { flag: "wx", mode: 0o600 });
    const env = { HOME: path, TMPDIR: path, PI_CODING_AGENT_DIR: path, PATH: dirname(process.execPath),
      ...(windows ? { SystemRoot: windowsSystemRoot(), TEMP: path, TMP: path, USERPROFILE: path, LOCALAPPDATA: path, APPDATA: path } : {}) };
    reason = await run(path, env);
  } catch { /* Keep the first probe failure independently of cleanup. */ }
  finally {
    try { if (owned) rmSync(path, { recursive: true }); else rmdirSync(path); }
    catch { cleanup = false; }
  }
  return { reason, cleanup };
}

const execute = promisify(execFile);
export type ExecutePolicyCommand = (file: string, args: string[], options: ExecFileOptionsWithStringEncoding) => Promise<{ stdout: string }>;
const policyScript = String.raw`
$ErrorActionPreference = 'Stop'
$targets = ConvertFrom-Json $env:PI_DOCTOR_TARGETS
$since = [DateTime]::UtcNow.AddMinutes(-5)
$logs = @(
  @{name='Microsoft-Windows-AppLocker/EXE and DLL'; ids=@(8003,8004)},
  @{name='Microsoft-Windows-CodeIntegrity/Operational'; ids=@(3033,3076,3077)}
)
foreach ($log in $logs) {
  try {
    $events = Get-WinEvent -FilterHashtable @{LogName=$log.name; Id=$log.ids; StartTime=$since} -MaxEvents 32
    $result = 'no-match'
    foreach ($event in $events) {
      $xml = [xml]$event.ToXml()
      foreach ($field in $xml.Event.EventData.Data) {
        if ($targets -contains $field.'#text') {
          if ($event.Id -in @(8004,3033,3077)) { $result = 'denial'; break }
          $result = 'audit'
        }
      }
      if ($result -eq 'denial') { break }
    }
    Write-Output $result
  } catch {
    if ($_.FullyQualifiedErrorId -like 'NoMatchingEventsFound,*') { Write-Output 'no-match' }
    else { Write-Output 'unavailable' }
  }
}`;

export async function observeWindowsPolicy(paths: string[], signal?: AbortSignal, run: ExecutePolicyCommand = execute) {
  try {
    const root = windowsSystemRoot();
    // Pass the multiline script as one argument without Windows command-line quoting.
    const encoded = Buffer.from(policyScript, "utf16le").toString("base64");
    const { stdout } = await run(join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
      ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded], {
        cwd: join(root, "System32"), windowsHide: true, timeout: 2000, killSignal: "SIGKILL", maxBuffer: 4096, signal, encoding: "utf8",
        env: { SystemRoot: root, PI_DOCTOR_TARGETS: JSON.stringify(paths) },
      });
    const fields = stdout.trim().split(/\s+/);
    return [0, 1].map(index => ["no-match", "audit", "denial"].includes(fields[index] ?? "") ? fields[index]! : "unavailable");
  } catch { return ["unavailable", "unavailable"]; }
}
