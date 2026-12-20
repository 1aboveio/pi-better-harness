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

async function withPrivateStorage<T>(parent: string, run: (path: string) => Promise<T>) {
  if (windows) ensureWindowsDirectory(parent, false);
  else if (!checkDirectory(parent, false) || realpathSync(parent) !== parent) throw new Error("Unverified probe parent");
  const path = mkdtempSync(join(parent, ".doctor-"));
  let owned = false;
  let value: T | undefined, cleanup = true;
  try {
    if (!isPrivateRuntimePath(path, lstatSync(path))) throw new Error("Probe directory is not private");
    owned = true;
    value = await run(path);
  } catch { /* Keep the first probe failure independently of cleanup. */ }
  finally {
    try { if (owned) rmSync(path, { recursive: true }); else rmdirSync(path); }
    catch { cleanup = false; }
  }
  return { value, cleanup };
}

export async function probePrivateStorage(parent: string, run: (cwd: string, env: NodeJS.ProcessEnv) => Promise<string>) {
  const { value, cleanup } = await withPrivateStorage(parent, async path => {
    const file = join(path, "check");
    writeFileSync(file, "runtime doctor\n", { flag: "wx", mode: 0o600 });
    const env = { HOME: path, TMPDIR: path, PI_CODING_AGENT_DIR: path, PATH: dirname(process.execPath),
      ...(windows ? { SystemRoot: windowsSystemRoot(), TEMP: path, TMP: path, USERPROFILE: path, LOCALAPPDATA: path, APPDATA: path } : {}) };
    return run(path, env);
  });
  return { reason: value ?? "storage-refused", cleanup };
}

const execute = promisify(execFile);
export type ExecutePolicyCommand = (file: string, args: string[], options: ExecFileOptionsWithStringEncoding) => Promise<{ stdout: string }>;
// Use the Windows .NET event reader directly so no PowerShell module is required.
const policyScript = String.raw`
$ErrorActionPreference = 'Stop'
$PSModuleAutoLoadingPreference = 'None'
$targets = @($env:PI_DOCTOR_EXECUTABLE_1, $env:PI_DOCTOR_EXECUTABLE_2, $env:PI_DOCTOR_EXECUTABLE_3)
$logs = @(
  @{name='Microsoft-Windows-AppLocker/EXE and DLL'; ids='EventID=8003 or EventID=8004'},
  @{name='Microsoft-Windows-CodeIntegrity/Operational'; ids='EventID=3033 or EventID=3076 or EventID=3077'}
)

function Read-DoctorPolicyEvents($log) {
  $filter = '*[System[(' + $log.ids + ') and TimeCreated[timediff(@SystemTime) <= 300000]]]'
  $query = [System.Diagnostics.Eventing.Reader.EventLogQuery]::new($log.name, [System.Diagnostics.Eventing.Reader.PathType]::LogName, $filter)
  $query.ReverseDirection = $true
  $reader = [System.Diagnostics.Eventing.Reader.EventLogReader]::new($query)
  try {
    for ($i = 0; $i -lt 32; $i++) {
      $event = $reader.ReadEvent()
      if ($null -eq $event) { break }
      try { @{id=$event.Id; xml=$event.ToXml()} }
      finally { $event.Dispose() }
    }
  } finally { $reader.Dispose() }
}

foreach ($log in $logs) {
  try {
    $result = 'no-match'
    foreach ($event in (Read-DoctorPolicyEvents $log)) {
      $xml = [xml]$event.xml
      foreach ($field in $xml.Event.EventData.Data) {
        if ($field.'#text' -and $targets -contains $field.'#text') {
          if ($event.id -in @(8004,3033,3077)) { $result = 'denial'; break }
          $result = 'audit'
        }
      }
      if ($result -eq 'denial') { break }
    }
    [Console]::WriteLine($result)
  } catch {
    [Console]::WriteLine('unavailable')
  }
}`;

export async function observeWindowsPolicy(paths: string[], signal?: AbortSignal, run: ExecutePolicyCommand = execute, temp?: string) {
  try {
    // A report observes at most the host executable and two probe executables.
    if (!temp || signal?.aborted || paths.length > 3) return ["unavailable", "unavailable"];
    const [first, second, third] = paths;
    const root = windowsSystemRoot();
    // Pass the multiline script as one argument without Windows command-line quoting.
    const encoded = Buffer.from(policyScript, "utf16le").toString("base64");
    // PowerShell can create execution-policy test files as part of startup.
    const { value, cleanup } = await withPrivateStorage(temp, scratch => run(join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
      ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded], {
        cwd: join(root, "System32"), windowsHide: true, timeout: 2000, killSignal: "SIGKILL", maxBuffer: 4096, signal, encoding: "utf8",
        env: { SystemRoot: root, TEMP: scratch, TMP: scratch, TMPDIR: scratch,
          PI_DOCTOR_EXECUTABLE_1: first, PI_DOCTOR_EXECUTABLE_2: second, PI_DOCTOR_EXECUTABLE_3: third },
      }));
    if (!value || !cleanup) return ["unavailable", "unavailable"];
    const fields = value.stdout.trim().split(/\s+/);
    return [0, 1].map(index => ["no-match", "audit", "denial"].includes(fields[index] ?? "") ? fields[index]! : "unavailable");
  } catch { return ["unavailable", "unavailable"]; }
}
