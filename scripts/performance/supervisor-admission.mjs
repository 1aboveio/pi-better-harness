import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { WorkClient } from "../../packages/pi-better-server/src/runtime/work-client.mjs";
import { createCatalogHostAdapter } from "../../packages/pi-better-subagents/catalog-host-admission.ts";

const checkout = fileURLToPath(new URL("../..", import.meta.url));
const root = realpathSync(mkdtempSync(join(tmpdir(), "pisvp-")));
const agentDir = join(root, "agent");
mkdirSync(agentDir);
const childEnv = { ...process.env, PI_BETTER_HARNESS_ENABLE_SUPERVISOR: "1", PI_CODING_AGENT_DIR: agentDir, PI_SERVER_DIR: join(root, "server"), TMPDIR: root };
for (const name of ["PI_SERVER_ACTIVATION_ID", "PI_SERVER_ROLLBACK_OPERATION_ID", "PI_SERVER_ROLLBACK_PERMIT",
  "PI_SERVER_RUNTIME_MANIFEST", "PI_SERVER_GUARDED_CHILD", "PI_SERVER_GUARDIAN_REBIND"]) delete childEnv[name];
const child = fork(join(checkout, "packages/pi-better-server/test/support/work-daemon.ts"), [], {
  cwd: checkout, execArgv: ["--import", "tsx"], env: childEnv, stdio: ["ignore", "ignore", "inherit", "ipc"],
});
const exited = once(child, "exit");
const pairs = 8;
const snapshotsPerSample = 60;
const admitEvery = 10;
const adapter = createCatalogHostAdapter();
let client;

function setEnabled(enabled) {
  const path = join(agentDir, "settings.json");
  writeFileSync(path + ".next", JSON.stringify({ piBetterHarness: { supervisorMode: { enabled, scenarios: ["scope-review"] } } }));
  renameSync(path + ".next", path);
}

async function cpuMs() {
  const next = once(child, "message", { signal: AbortSignal.timeout(5000) });
  child.send("cpu");
  const [{ user, system }] = await next;
  return (user + system) / 1000;
}

function sorted(values) { return [...values].sort((a, b) => a - b); }

try {
  const [started] = await once(child, "message", { signal: AbortSignal.timeout(20_000) });
  client = new WorkClient(started.ready, agentDir, ["runtime-catalog-v1"]);
  await client.ready;
  const sessionId = "supervisor-pilot-fixture";
  adapter.noteCatalogHostContext({ cwd: root, isProjectTrusted: () => true, sessionManager: { getSessionId: () => sessionId } }, () => ({}));
  const authority = await adapter.catalogHostAuthority(agentDir, root, started.ready);
  await client.request("runtime_register_catalog", { cwd: root, sessionId, authority });
  const snapshot = () => client.request("runtime_get_snapshot", { scope: { cwd: root, limit: 1 } });
  const review = (action, token) => client.request("runtime_supervisor_review", { scenario: "scope-review", action, token });
  const results = [];
  for (let index = 0; index < pairs; index++) {
    const onFirst = index % 2 === 1;
    for (const enabled of [onFirst, !onFirst]) {
      setEnabled(enabled);
      for (let i = 0; i < 10; i++) assert.ok(await snapshot());
      const before = await cpuMs();
      const times = [];
      let admitted = 0;
      for (let i = 0; i < snapshotsPerSample; i++) {
        if (i % admitEvery === 0) {
          const admission = await review("begin");
          assert.equal(admission.status, enabled ? "admitted" : "disabled");
          if (admission.status === "admitted") {
            assert.equal((await review("finish", admission.token)).status, "admitted");
            admitted++;
          }
        }
        const start = performance.now();
        assert.ok(await snapshot());
        times.push(performance.now() - start);
      }
      results.push({ pair: index + 1, onFirst, enabled, admitted,
        p95Ms: sorted(times)[Math.ceil(times.length * .95) - 1], daemonCpuMs: (await cpuMs()) - before });
    }
  }
  const summary = [false, true].map(enabled => {
    const measurements = results.filter(row => row.enabled === enabled);
    const median = name => {
      const values = sorted(measurements.map(row => row[name]));
      const midpoint = values.length / 2;
      return (values[midpoint - 1] + values[midpoint]) / 2;
    };
    return { enabled, samples: measurements.length, snapshotsPerSample,
      medianP95Ms: median("p95Ms"), medianDaemonCpuMs: median("daemonCpuMs") };
  });
  console.log(JSON.stringify({ node: process.version, results, summary }, null, 2));
} finally {
  adapter.closeCatalogHost();
  client?.close();
  if (child.exitCode === null && child.signalCode === null) {
    if (child.connected) child.send("stop");
    else child.kill("SIGTERM");
    await exited;
  }
  rmSync(root, { recursive: true, force: true });
}
