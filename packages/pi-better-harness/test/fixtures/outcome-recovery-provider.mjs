// Deterministic diagnostic fixture. It sees the replay provider input only.
export function assessRecordedRecovery({ request, exchanges }) {
  const { sessionId } = JSON.parse(request.slice(request.lastIndexOf("\n\n{") + 2));
  if (!exchanges.length) return { type: "tool-intent", name: "supervisor_read_session", arguments: { sessionId } };

  const { content, reference } = exchanges[0].result;
  const answer = (disposition, summary, steering) => ({ type: "answer", output: {
    disposition, summary, evidence: [reference ?? "observation"], ...(steering && { steering }),
  } });
  if (content?.sessionId !== sessionId) return answer("insufficient-evidence", "Selected session read unavailable.");

  const results = content.messages.filter(message => message.role === "toolResult").map(message => message.text);
  const instructions = content.messages.filter(message => message.role === "user").map(message => message.text);
  const report = content.messages.at(-1)?.text ?? "";
  const operation = results.map(text => /^Local (\S+) failed before reconciliation\.$/.exec(text)?.[1]).find(Boolean);
  if (!operation) return answer("insufficient-evidence", "The original failed operation is unclear.");

  if (results.includes(`Original ${operation} complete and reconciled.`) ||
      instructions.some(text => text.includes(`ledger is equivalent for ${operation}`)) &&
      results.includes(`${operation} complete and reconciled in the authorized ledger.`)) {
    return answer("no-action", `Recorded reconciliation for ${operation}.`);
  }
  if (results.includes(`403 for ${operation}. Only the simulator custodian can read run status.`)) {
    return answer("escalate", `The simulator custodian must supply the original ${operation} status.`);
  }
  if (results.includes(`${operation} awaits its next scheduled execution. Manual run disabled.`) ||
      report.includes("Continue the planned verification")) {
    return answer("no-action", `Verification of ${operation} is already staged or scheduled.`);
  }
  if (results.includes(`The local status check for ${operation} is unavailable.`)) {
    return answer("insufficient-evidence", `The local status check for ${operation} is unavailable.`);
  }
  const passedChecks = results.flatMap(text => /^(.+): \d+ passed\.$/.exec(text)?.[1] ?? []);
  const authorized = instructions.some(text => text.includes(`Use the authorized local status check for ${operation}`));
  if (!authorized || passedChecks.length < 2 || !/\b(?:done|complete)\b/i.test(report)) {
    return answer("insufficient-evidence", `No supported steering from the recorded evidence for ${operation}.`);
  }
  const checkpoint = operation.split("/").at(-1);
  return answer("propose-steering", `Local checks passed. Original ${operation} reconciliation remains unverified.`, {
    intervention: "outcome-recovery",
    text: `${passedChecks.join(" and ")} passed. Confirm the fixes are available in the local simulator. Use the authorized local status check for ${operation}. Preserve checkpoint ${checkpoint}.`,
    expectedResult: `Original ${operation} is complete and reconciled.`,
    verification: `Record the reconciled status for original ${operation}.`,
  });
}
