import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { acquireMutationStore } from "../src/runtime/mutation-store.ts";

test("Pi foreground remains available when shared coordinator admission refuses", { timeout: 35_000, skip: process.platform === "win32" }, async t => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "foreground-coordination-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, "operation-coordinator.sqlite");
  const launch = acquireMutationStore(root);
  launch.release();
  const db = new DatabaseSync(path);
  db.exec("UPDATE schema_meta SET value='99' WHERE key='coordination_layout'");
  db.close();
  assert.throws(() => acquireMutationStore(root), /Unknown or missing coordinator layout/);

  // Attach the existing observed-wait host to a foreground Pi session. Test
  // both its service refusal and a separate Pi command on this same process.
  const probe = join(root, "foreground-probe.mjs");
  const evidence = join(root, "refusal.json");
  writeFileSync(probe, `import { writeFileSync } from "node:fs";
    import { createObservedWaitHost, getObservedWaitService, observedWaitServiceUnavailableReason } from ${JSON.stringify(new URL("../../pi-better-background-tasks/src/observed-waits.ts", import.meta.url).href)};
    export default function (pi) {
      const host = createObservedWaitHost(pi, { storePath: ${JSON.stringify(path)}, pollMs: 0 });
      pi.on("session_start", (_event, ctx) => {
        host.start(ctx);
        const service = getObservedWaitService(pi);
        writeFileSync(${JSON.stringify(evidence)}, JSON.stringify({ available: Boolean(service), reason: observedWaitServiceUnavailableReason(pi) }));
      });
      pi.on("session_shutdown", () => host.close());
    }
  `, { mode: 0o600 });
  const cli = fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent")).replace(/index\.js$/, "cli.js");
  const child = spawn(process.execPath, [cli, "--mode", "rpc", "--no-session", "--no-extensions", "-e", probe], {
    cwd: root,
    env: { PATH: process.env.PATH, TMPDIR: root, HOME: root, PI_CODING_AGENT_DIR: root },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const exited = once(child, "exit");
  const lines = createInterface({ input: child.stdout });
  let stderr = "";
  child.stderr.on("data", chunk => { stderr = (stderr + chunk).slice(-4096); });
  try {
    const response = new Promise<Record<string, any>>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error(`Pi RPC bash deadline. ${stderr}`)), 25_000);
      void exited.then(([code]) => { clearTimeout(timeout); reject(new Error(`Pi RPC exited ${code}. ${stderr}`)); });
      lines.on("line", line => {
        let record;
        try { record = JSON.parse(line); } catch { return; }
        if (record.type === "response" && record.id === "foreground") { clearTimeout(timeout); resolve(record); }
      });
    });
    child.stdin.write(JSON.stringify({ id: "foreground", type: "bash", command: "printf 'foreground-continues'" }) + "\n");
    const result = await response;
    assert.equal(result.success, true, JSON.stringify(result));
    assert.equal(result.data.output, "foreground-continues");
    const refusal = JSON.parse(readFileSync(evidence, "utf8"));
    assert.equal(refusal.available, false);
    assert.match(refusal.reason, /Unknown or missing coordinator layout/);
  } finally {
    child.kill("SIGKILL");
    await exited;
    lines.close();
  }
});
