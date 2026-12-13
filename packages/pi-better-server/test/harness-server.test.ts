import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { closeSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import harnessServer from "../../pi-better-harness/extensions/harness-server/index.ts";
import { DaemonClient } from "../src/client.ts";
import { inspectDaemonOwner } from "../src/daemon-owner.ts";
import { socketPathFor } from "../src/paths.ts";
import { resolveTarget } from "../src/remote/target.ts";
import { RemoteClientSession } from "../src/remote-client/session.ts";
import { openUpgradeTransport } from "../src/remote-client/upgrade-transport.ts";
import { makeEnv, waitFor } from "./helpers.ts";

test("Harness server menu and direct command replace the verified owner and reconnect an attached session", { timeout: 40_000 }, async t => {
  const env = makeEnv();
  // Resolve the custom endpoint from the agent's registration, just as ordinary local Pi does.
  const saved = { ...process.env };
  t.after(() => { process.env = saved; });
  process.env = { ...process.env, ...env.vars };
  delete process.env.PI_SERVER_DIR;
  delete process.env.PI_SERVER_GUARDED_CHILD;

  const childEnv: NodeJS.ProcessEnv = { ...process.env, ...env.vars, HOME: env.root,
    PI_SERVER_AGENT: "pi", PI_SERVER_DAEMON_IDLE_MS: "0", PI_SERVER_SESSION_IDLE_MS: "0" };
  for (const key of ["PI_SERVER_COMMAND", "PI_SERVER_LAUNCHER", "PI_SERVER_GUARDIAN_REBIND", "PI_SERVER_ACTIVATION_ID", "PI_SERVER_ROLLBACK_OPERATION_ID", "PI_SERVER_ROLLBACK_PERMIT"]) delete childEnv[key];
  const logPath = join(env.root, "guardian.log");
  const log = openSync(logPath, "a", 0o600);
  const guardian = spawn(process.execPath, [fileURLToPath(new URL("../src/cli.ts", import.meta.url)), "--agent", "pi"], {
    env: childEnv, stdio: ["ignore", log, log],
  });
  closeSync(log);
  const guardianExit = once(guardian, "exit");
  t.after(async () => {
    guardian.kill("SIGTERM");
    await guardianExit;
  });
  const socketPath = socketPathFor(env.serverDir);
  const open = () => DaemonClient.connect(socketPath, { signal: AbortSignal.timeout(1_000), hello: { capabilities: ["runtime-reconnect-v1"] } });
  try {
    const old = await waitFor("isolated server hello", () => open().catch(() => undefined));
    t.after(() => old.close());
    const originalInstance = old.server!.instanceId;
    const sessionId = (await old.call({ type: "create_session", cwd: env.cwd, name: "Retained session" })).sessionId!;
    const legacy = await DaemonClient.connect(socketPath, { hello: { capabilities: [] } });
    try {
      await legacy.call({ type: "acquire_control", sessionId });
      await assert.rejects(old.call({ type: "runtime_restart", instanceId: originalInstance }), /legacy controllers/);
      await legacy.call({ type: "release_control", sessionId });
    } finally { legacy.close(); }
    const observer = await open();
    t.after(() => observer.close());
    await observer.call({ type: "subscribe", sessionId });
    const notices: string[] = [];
    observer.onEvent(message => {
      const event = message.event as { type?: string; kind?: string };
      if (event?.type === "runtime_upgrade") notices.push(event.kind ?? "upgrade");
    });
    const phases: string[] = [];
    const session = await RemoteClientSession.connect(old, sessionId, {
      reconnectAfterUpgrade: (notice, signal, previousInstanceId) => openUpgradeTransport({ agent: "pi", socket: socketPath }, { resolveTarget }, signal, notice.buildId, previousInstanceId),
      onUpgradeStatus: (phase, notice) => { phases.push(`${notice.kind}:${phase}`); },
    });
    t.after(() => session.dispose());

    let command: Parameters<ExtensionAPI["registerCommand"]>[1] | undefined;
    harnessServer({ registerCommand(name, options) { assert.equal(name, "harness-server"); command = options; } } as ExtensionAPI);
    assert.ok(command);
    let selections = 0;
    let choice = "Cancel";
    const notifications: Array<{ message: string; level: string }> = [];
    const ctx = { hasUI: true, ui: {
      async select(_title: string, options: string[]) { selections++; assert.ok(options.includes("Restart server")); return choice; },
      notify(message: string, level: string) { notifications.push({ message, level }); },
    } } as ExtensionCommandContext;
    await command.handler("", ctx);
    assert.equal(selections, 1);
    assert.equal(notifications.length, 0);
    const afterCancel = await open();
    try {
      assert.equal(afterCancel.server?.instanceId, originalInstance);
      await assert.rejects(afterCancel.call({ type: "runtime_restart", instanceId: "stale" }), /does not match this daemon instance/);
    } finally { afterCancel.close(); }

    choice = "Restart server";
    await command.handler("", ctx);
    assert.equal(selections, 2);
    assert.equal(notifications.at(-1)?.message, "The local Harness server restarted and is ready.");
    await waitFor("attached session recovery", () => phases.includes("restart:ready"));
    assert.deepEqual(phases, ["restart:restarting", "restart:reconnecting", "restart:ready"]);
    assert.deepEqual(notices, ["restart"]);
    const next = await open();
    t.after(() => next.close());
    const replacement = next.server?.instanceId;
    assert.notEqual(replacement, originalInstance);
    const index = (await next.call({ type: "list_sessions" })).data.sessions;
    assert.deepEqual(index.map(({ sessionId, name, live, hasController }: any) => ({ sessionId, name, live, hasController })), [
      { sessionId, name: "Retained session", live: true, hasController: true },
    ]);
    session.dispose();
    await waitFor("controller released before the direct restart", async () => !(await next.call({ type: "list_sessions" })).data.sessions[0].hasController);

    await command.handler("restart", ctx);
    assert.equal(selections, 2);
    assert.equal(notifications.at(-1)?.message, "The local Harness server restarted and is ready.");
    const last = await open();
    try { assert.notEqual(last.server?.instanceId, replacement); }
    finally { last.close(); }
    assert.equal(inspectDaemonOwner(env.serverDir, "guardian-owner").status, "live");
  } catch (error) {
    t.diagnostic(`Isolated daemon output (${logPath}):\n${readFileSync(logPath, "utf8").slice(-3000)}`);
    throw error;
  }
});
