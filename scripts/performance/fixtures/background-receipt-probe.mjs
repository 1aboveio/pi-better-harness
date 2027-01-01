import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { WorkClient } from "../../../packages/pi-better-background-tasks/src/shared-work-client.mjs";

const request = WorkClient.prototype.request;
const evidence = process.env.LIFECYCLE_RECEIPT_EVIDENCE;

WorkClient.prototype.request = async function (type, params, ...rest) {
  if (type !== "runtime_background_tool") return request.call(this, type, params, ...rest);
  const { tool, params: input, owner } = JSON.parse(readFileSync(join(process.env.PI_CODING_AGENT_DIR,
    "background-tool-admission", `${params.authority.id}.json`), "utf8"));
  if (tool === "__background_receipt" && input.delivered && process.env.LIFECYCLE_LOSE_RECEIPT === "1") {
    appendFileSync(evidence, JSON.stringify({ phase: "receipt-interrupted", token: input.token, sessionId: owner.sessionId }) + "\n");
    process.kill(process.pid, "SIGKILL");
    throw new Error("Fixture survived its receipt interruption");
  }
  const reply = await request.call(this, type, params, ...rest);
  if (tool === "__background_poll") {
    for (const { receiptId, token } of reply.deliveries ?? []) {
      appendFileSync(evidence, JSON.stringify({ phase: "offered", receiptId, token, sessionId: owner.sessionId }) + "\n");
    }
  }
  return reply;
};
