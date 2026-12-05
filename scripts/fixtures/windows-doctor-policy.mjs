import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);
const unrelated = "PI_DOCTOR_PRIVATE_UNRELATED_EVENT";
const unrelatedPath = `C:\\private\\${unrelated}.exe`;
const denied = "PI_DOCTOR_PRIVATE_DENIED_CHANNEL";
// Shadow only the OS log cmdlet in this test process. The production reader,
// correlation script, and report formatting still run against its responses.
const syntheticLogs = String.raw`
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

export async function verifyDoctorPolicyEvidence({ collectDoctorReport, formatDoctorReport }, options) {
  let reads = 0;
  let inputs;
  let commandError;
  const report = await collectDoctorReport(options, {
    async executePolicyCommand(file, args, execOptions) {
      reads++;
      // A bounded test-only allowance keeps PowerShell startup variance separate
      // from the native log filtering being exercised here.
      try {
        assert.equal(args.at(-2), "-EncodedCommand");
        const script = Buffer.from(args.at(-1), "base64").toString("utf16le");
        const command = Buffer.from(syntheticLogs + script, "utf16le").toString("base64");
        const { stdout, stderr } = await run(file, [...args.slice(0, -1), command], { ...execOptions, timeout: 10000 });
        inputs = stderr.trim().split(/\r?\n/);
        return { stdout };
      } catch (error) {
        commandError = error;
        throw error;
      }
    },
  });
  assert.equal(reads, 1);
  assert.ifError(commandError);
  assert.deepEqual(inputs, ["fixture-denied-read", `fixture-unrelated-event:${unrelatedPath}`]);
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
