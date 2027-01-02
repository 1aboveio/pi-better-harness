// Decision inputs retained from #1425 revision 212. Omit workspace paths and unrelated metadata.
export function splitParentPlan() {
  const accepted = (id: string) => ({ id, status: "succeeded", acceptanceStatus: "passed", acceptanceEvidence: `Recorded acceptance for #${id}` });
  return { skill: "rush-issues", runId: "run-1", planRevision: 212,
    specLocator: "1aboveio/pi-better-harness#1425", deliveryMode: "wait", units: [
      accepted("1426"),
      { id: "1427", status: "blocked", stage: "done", blockedReason: "review-handback", dependsOn: ["1454"], headSha: "6c912ea", pr: "#1450" },
      { id: "1428", status: "in-flight", stage: "done", worker: null, dependsOn: ["1426", "1427", "1455"] },
      { id: "1429", status: "cancelled", dependsOn: ["1446", "1447"], acceptanceStatus: "unverified" },
      accepted("1446"),
      { id: "1447", status: "pending", dependsOn: ["1427", "1428", "1446"] },
      accepted("1454"),
      accepted("1455"),
    ] };
}

// The structured settlement contract from the scheduler's revision-212 replay.
export function splitParentHandoff() {
  return { action: "handoff", unit: null, detail: "pause the Goal for review handoff", reason: "review-handback",
    blockers: ["1427"], dependentUnits: ["1428", "1429", "1447"], resumeRequired: true, settlement: [
      { unit: "1426", status: "delivered" },
      { unit: "1427", status: "blocked", evidence: "review-handback" },
      { unit: "1428", status: "blocked", evidence: "waiting for 1427" },
      { unit: "1429", status: "blocked", evidence: "waiting for 1427" },
      { unit: "1446", status: "delivered" },
      { unit: "1447", status: "blocked", evidence: "waiting for 1427" },
      { unit: "1454", status: "delivered" },
      { unit: "1455", status: "delivered" },
    ] };
}
