import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { performance } from "node:perf_hooks";

const unrelated = "PI_DOCTOR_PRIVATE_UNRELATED_EVENT";
const unrelatedPath = `C:\\private\\${unrelated}.exe`;
const denied = "PI_DOCTOR_PRIVATE_DENIED_CHANNEL";
// Substitute the OS event source while keeping the production correlation code.
const syntheticLogs = String.raw`
function Read-DoctorPolicyEvents($log) {
  if ($log.name -eq 'Microsoft-Windows-AppLocker/EXE and DLL') {
    [Console]::Error.WriteLine('fixture-denied-read')
    throw [System.UnauthorizedAccessException]::new('${denied}')
  }
  if ($log.name -ne 'Microsoft-Windows-CodeIntegrity/Operational') {
    throw 'Unexpected policy channel'
  }
  $xml = '<Event><EventData><Data Name="FileName">${unrelatedPath}</Data></EventData></Event>'
  [Console]::Error.WriteLine('fixture-unrelated-event:' + ([xml]$xml).Event.EventData.Data.'#text')
  @{id=3077; xml=$xml}
}
`;

function run(file, args, options) {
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

export async function verifyDoctorPolicyEvidence({ collectDoctorReport, formatDoctorReport }, options) {
  let reads = 0, invocation, synthetic;
  const report = await collectDoctorReport(options, {
    async executePolicyCommand(file, args, execOptions) {
      reads++;
      invocation = { file, args, options: execOptions };
      assert.equal(args.at(-2), "-EncodedCommand");
      const script = Buffer.from(args.at(-1), "base64").toString("utf16le");
      const queryLoop = "\nforeach ($log in $logs) {";
      assert.ok(script.includes(queryLoop), "Policy query loop not found for synthetic event source");
      const command = encode(script.replace(queryLoop, () => syntheticLogs + queryLoop));
      synthetic = await run(file, [...args.slice(0, -1), command], { ...execOptions, timeout: 10000 });
      if (synthetic.summary.status !== "exited") throw new Error("Synthetic policy query failed");
      return { stdout: synthetic.stdout };
    },
  });
  assert.equal(reads, 1);
  assert.ok(invocation && synthetic, "Synthetic policy query was not executed");
  const expected = ["fixture-denied-read", `fixture-unrelated-event:${unrelatedPath}`];
  const checkpoints = rows(synthetic.stderr).filter(line => expected.includes(line));
  log("synthetic-query", synthetic, { deniedReadReached: checkpoints.includes(expected[0]), exactUnrelatedInput: checkpoints.includes(expected[1]) });
  const normal = await run(invocation.file, invocation.args, invocation.options);
  const channels = policyRows(normal.stdout);
  log("normal-query", normal, { channels: channels ?? null });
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
  assert.ok(normal.summary.status === "exited" && channels, "Normal policy query did not return both channel results within the production budget");
}
