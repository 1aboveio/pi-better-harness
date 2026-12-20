import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { startSharedEmbeddedBackground } from "../../src/runtime/embedded.ts";
import { requestHandoffBackground } from "./embedded-handoff-grant.ts";

const workspace = process.argv[2]!;
const host = await startSharedEmbeddedBackground(join(workspace, "agent"));
try {
  const request = requestHandoffBackground(workspace);
  const command = "require('node:fs').appendFileSync(process.argv[1], 'started\\n')";
  const response = await request(host, "bg_task_spawn", { shell: false, argv: [process.execPath, "-e", command, join(workspace, "executions")],
    callback: true, timeout_seconds: 10 }, "749d1a800ac365c2b920433e293545df74e81598323c4fcb31cc8c9681e168f8", "owner", "crash-command");
  assert.ok(response.details?.operationId, JSON.stringify(response));
  const deadline = performance.now() + 8000;
  while (performance.now() < deadline) {
    const { deliveries } = await request(host, "__background_poll", {});
    if (deliveries.length) {
      assert.equal(deliveries.length, 1);
      assert.equal(deliveries[0].notification.operationId, response.details.operationId);
      writeFileSync(join(workspace, "accepted.json"), JSON.stringify(deliveries[0]), { flag: "wx", flush: true });
      process.kill(process.pid, "SIGKILL");
    }
    await delay(20);
  }
  assert.fail("No terminal completion reached the receiver");
} finally { await host.stop(); }
