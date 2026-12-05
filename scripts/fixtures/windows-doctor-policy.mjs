import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { performance } from "node:perf_hooks";

const unrelated = "PI_DOCTOR_PRIVATE_UNRELATED_EVENT";
const unrelatedPath = `C:\\private\\${unrelated}.exe`;
const denied = "PI_DOCTOR_PRIVATE_DENIED_CHANNEL";
// Shadow only the OS log cmdlet in this test process. The production reader,
// correlation script, and report formatting still run against its responses.
const syntheticLogs = String.raw`
[Console]::Error.WriteLine('fixture-script-start')
function Get-WinEvent {
  param([hashtable] $FilterHashtable, [int] $MaxEvents)
  if ($FilterHashtable.LogName -eq 'Microsoft-Windows-AppLocker/EXE and DLL') {
    [Console]::Error.WriteLine('fixture-denied-read')
    throw [System.UnauthorizedAccessException]::new('${denied}')
  }
  if ($FilterHashtable.LogName -ne 'Microsoft-Windows-CodeIntegrity/Operational') {
    throw 'Unexpected policy channel'
  }
  $event = [pscustomobject]@{ Id = 3077 }
  $event | Add-Member -MemberType ScriptMethod -Name ToXml -PassThru -Value {
    $xml = '<Event><EventData><Data Name="FileName">${unrelatedPath}</Data></EventData></Event>'
    [Console]::Error.WriteLine('fixture-unrelated-event:' + ([xml]$xml).Event.EventData.Data.'#text')
    $xml
  }
}
`;

function run(file, args, options, closeInput = false) {
  return new Promise(resolve => {
    const start = performance.now();
    const elapsed = () => Math.round(performance.now() - start);
    const timing = {};
    const finish = (error, stdout = "", stderr = "") => {
      const ms = elapsed();
      const code = error?.code;
      const timedOut = Boolean(error?.killed && ms >= options.timeout && !options.signal?.aborted);
      const status = !error ? "exited" : timedOut ? "timeout" : code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" ? "output-limit"
        : code === "ABORT_ERR" ? "cancelled" : timing.spawnMs === undefined ? "spawn-error" : "process-error";
      resolve({ stdout, stderr, summary: { status, ms, ...timing,
        ...(typeof code === "number" || ["EACCES", "ENOENT", "EPERM"].includes(code) ? { code } : {}),
        stdoutBytes: Buffer.byteLength(stdout), stderrBytes: Buffer.byteLength(stderr) } });
    };
    try {
      const child = execFile(file, args, options, finish);
      child.once("spawn", () => { timing.spawnMs = elapsed(); });
      child.stdout.once("data", () => { timing.stdoutMs = elapsed(); });
      child.stderr.once("data", () => { timing.stderrMs = elapsed(); });
      if (closeInput) {
        child.stdin.once("error", () => { timing.stdinErrorMs = elapsed(); });
        child.stdin.end();
      }
    } catch (error) { finish(error); }
  });
}

const encode = script => Buffer.from(script, "utf16le").toString("base64");
const rows = output => output.trim().split(/\r?\n/).map(line => line.trim());
const log = (phase, result, evidence = {}) => console.log("Doctor Windows policy " + JSON.stringify({ phase, ...result.summary, ...evidence }));
function policyRows(stdout) {
  const result = rows(stdout);
  return result.length === 2 && result.every(value => ["unavailable", "no-match", "audit", "denial"].includes(value)) ? result : undefined;
}

async function diagnoseStartup({ file, args, options }) {
  const boot = "[Console]::WriteLine($PSVersionTable.PSVersion.ToString())";
  const encoded = script => [...args.slice(0, -1), encode(script)];
  const retainedEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(?:appdata|localappdata|userprofile|homedrive|homepath|programdata|programfiles(?:\(x86\))?|programw6432|systemdrive|windir|temp|tmp)$/i.test(key)));
  const minimal = { ...options, timeout: 3000 };
  const withProfilePaths = { ...minimal, env: { ...retainedEnv, ...minimal.env } };
  const cases = [
    { phase: "startup-plain", args: [...args.slice(0, -2), "-Command", boot], options: minimal, closeInput: false },
    { phase: "startup-encoded", args: encoded(boot), options: minimal, closeInput: false },
    { phase: "startup-encoded-closed-stdin", args: encoded(boot), options: minimal, closeInput: true },
    { phase: "startup-encoded-profile-paths", args: encoded(boot), options: withProfilePaths, closeInput: true },
  ];
  const working = new Map();
  for (const test of cases) {
    const result = await run(file, test.args, test.options, test.closeInput);
    const version = /^\d+\.\d+(?:\.\d+){0,2}$/.test(result.stdout.trim()) ? result.stdout.trim() : null;
    log(test.phase, result, { version });
    if (result.summary.status === "exited" && version && test.phase !== "startup-plain" && !working.has(test.options)) {
      working.set(test.options, test);
    }
  }

  const modules = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::WriteLine('script-start')
$targets = ConvertFrom-Json $env:PI_DOCTOR_TARGETS
if ($null -eq $targets) { throw 'Targets unavailable' }
[Console]::WriteLine('targets-decoded')
$null = Get-Command Get-WinEvent -CommandType Cmdlet
[Console]::WriteLine('event-cmdlet-loaded')
`;
  for (const test of working.values()) {
    const result = await run(file, encoded(modules), test.options, test.closeInput);
    log("decode-and-load-cmdlet", result, { startup: test.phase,
      checkpoints: rows(result.stdout).filter(line => ["script-start", "targets-decoded", "event-cmdlet-loaded"].includes(line)) });
    const query = await run(file, args, test.options, test.closeInput);
    log("normal-query-with-diagnostic-startup", query, { startup: test.phase, channels: policyRows(query.stdout) ?? null });
  }
}

export async function verifyDoctorPolicyEvidence({ collectDoctorReport, formatDoctorReport }, options) {
  let reads = 0, invocation, synthetic;
  const report = await collectDoctorReport(options, {
    async executePolicyCommand(file, args, execOptions) {
      reads++;
      invocation = { file, args, options: execOptions };
      assert.equal(args.at(-2), "-EncodedCommand");
      const script = Buffer.from(args.at(-1), "base64").toString("utf16le");
      const command = encode(syntheticLogs + script);
      synthetic = await run(file, [...args.slice(0, -1), command], { ...execOptions, timeout: 10000 });
      if (synthetic.summary.status !== "exited") throw new Error("Synthetic policy query failed");
      return { stdout: synthetic.stdout };
    },
  });
  assert.equal(reads, 1);
  assert.ok(invocation && synthetic, "Synthetic policy query was not executed");
  const expected = ["fixture-script-start", "fixture-denied-read", `fixture-unrelated-event:${unrelatedPath}`];
  const checkpoints = rows(synthetic.stderr).filter(line => expected.includes(line));
  log("synthetic-query", synthetic, { scriptStarted: checkpoints.includes(expected[0]),
    deniedReadReached: checkpoints.includes(expected[1]), exactUnrelatedInput: checkpoints.includes(expected[2]) });
  const normal = await run(invocation.file, invocation.args, invocation.options);
  const channels = policyRows(normal.stdout);
  log("normal-query", normal, { channels: channels ?? null });
  if (synthetic.summary.status !== "exited" || checkpoints.length !== expected.length || normal.summary.status !== "exited" || !channels) {
    await diagnoseStartup(invocation);
  }
  assert.equal(synthetic.summary.status, "exited", "Synthetic policy query subprocess did not exit successfully");
  assert.ok(checkpoints.every((line, index) => line === expected[index]) && checkpoints.length === expected.length,
    "Synthetic policy query did not read the denied input and exact unrelated filename in order");
  const json = JSON.stringify(report);
  const text = formatDoctorReport(report);
  for (const [id, reason] of [["policy.applocker", "policy-unavailable"], ["policy.code-integrity", "policy-no-match"]]) {
    const row = JSON.parse(json).checks.find(check => check.id === id);
    assert.equal(row?.status, "unknown", id);
    assert.equal(row.confidence, "unavailable", id);
    assert.equal(row.reason, reason, id);
    assert.ok(text.includes(`[unknown] ${id} (${reason})`), id);
  }
  for (const marker of [unrelated, denied]) {
    assert.equal(json.includes(marker), false);
    assert.equal(text.includes(marker), false);
  }
}
