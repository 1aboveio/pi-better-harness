import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { HostedInputStore } from "../../src/hosted-input-store.ts";
import { startHostedContractServer } from "./hosted-contract-server.ts";

const fault = process.argv[2];
const claim = HostedInputStore.prototype.claim;
const beginAttempt = HostedInputStore.prototype.beginAttempt;
const recordEvidence = HostedInputStore.prototype.recordEvidence;
const complete = HostedInputStore.prototype.complete;
const withdrawPending = HostedInputStore.prototype.withdrawPending;

HostedInputStore.prototype.withdrawPending = function (sessionId, target) {
  if (target) appendFileSync(`${process.env.PI_FAKE_LOG}.withdrawals`, `${JSON.stringify([sessionId, target.runId])}\n`);
  return withdrawPending.call(this, sessionId, target);
};

HostedInputStore.prototype.claim = function (sessionId, messageId, target, payload) {
  if (messageId !== "checkpoint" || (fault !== "clean-stop" && fault !== "accepted")) {
    return claim.call(this, sessionId, messageId, target, payload);
  }
  process.stderr.write(`attempting hosted input claim ${messageId}\n`);
  let result: ReturnType<typeof claim>;
  try {
    result = claim.call(this, sessionId, messageId, target, payload);
  } catch (error) {
    console.error(`hosted input claim ${messageId} failed`, error);
    throw error;
  }
  // Let the observer open SQLite only after the transaction returned from COMMIT.
  writeFileSync(join(process.env.PI_FAKE_GATE_DIR!, "input-committed.started"), "");
  if (fault === "clean-stop") void daemon.stop();
  if (fault === "accepted") {
    // The parent observes the committed row from a separate connection, then kills us.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20_000);
  }
  return result;
};
HostedInputStore.prototype.beginAttempt = function (sessionId, messageId) {
  if (fault === "hold-dispatch" && messageId.startsWith("held-")) throw new Error("injected intent write failure");
  return beginAttempt.call(this, sessionId, messageId);
};
HostedInputStore.prototype.recordEvidence = function (sessionId, messageId, stage, evidence) {
  if (messageId === "checkpoint" && (fault === "no-receipt" || (fault === "late-evidence" && stage === "handedToPi"))) {
    throw new Error("injected receipt write failure");
  }
  return recordEvidence.call(this, sessionId, messageId, stage, evidence);
};
HostedInputStore.prototype.complete = function (sessionId, messageId, response) {
  if (messageId === "checkpoint" && (fault === "no-receipt" || fault === "late-evidence")) throw new Error("injected reply write failure");
  return complete.call(this, sessionId, messageId, response);
};

const daemon = await startHostedContractServer({ serverDir: process.env.PI_SERVER_DIR, log: message => process.stderr.write(`${message}\n`) },
  process.env.PI_HOSTED_CONTRACT_CASE);
process.send?.(daemon.socketPath);
process.on("message", message => { if (message === "stop") void daemon.stop(); });
await daemon.closed;
process.disconnect?.();
