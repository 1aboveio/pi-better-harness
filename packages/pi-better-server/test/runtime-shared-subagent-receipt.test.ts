import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { openStore, SHARED_BACKGROUND_DATABASE, SHARED_BACKGROUND_DIRECTORY } from "../../operation-coordinator/index.ts";
import { SharedSubagentLaunchJournal, sharedSubagentOwnerKey } from "../../operation-coordinator/src/shared-subagent-launch.ts";
import { createContext, openDatabase } from "../../operation-coordinator/src/sqlite.ts";

type Scope = { workspace: string; sessionId: string; branchIds: string[] };
type ForegroundEvent = { attached?: Scope; reconciled?: true; replay?: string; at?: number; phase?: string };

const foregroundFixture = fileURLToPath(new URL("./support/subagent-receipt-foreground.mjs", import.meta.url));
const lookupBudget = 8500;

for (const exitKind of ["clean", "abrupt"]) {
  for (const ordering of ["switch-before-completion", "completion-before-switch"]) {
    test(`shared Subagent receipt survives ${exitKind} exits with ${ordering}`, {
      skip: !["darwin", "linux"].includes(process.platform), timeout: 25_000,
    }, async () => {
      const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-subagent-receipt-")));
      const agent = join(root, "agent"), sessions = join(root, "sessions");
      const state = join(agent, SHARED_BACKGROUND_DIRECTORY);
      mkdirSync(agent, { mode: 0o700 });
      mkdirSync(state, { mode: 0o700 });
      const path = join(state, SHARED_BACKGROUND_DATABASE);
      const store = openStore({ path, sharedBackground: true });
      try { store.sharedSubagentLaunchJournal(); } finally { store.close(); }
      const db = openDatabase(path, { busyTimeoutMs: 5000 });
      const context = createContext(db);
      const journal = new SharedSubagentLaunchJournal(context, () => {});
      const children: ReturnType<typeof foreground>[] = [];
      const a = SessionManager.create(root, sessions);
      const before = a.appendMessage({ role: "user", content: "Original request", timestamp: Date.now() });
      a.appendMessage({ role: "assistant", content: [{ type: "text", text: "Ready" }], api: "openai-completions",
        provider: "test", model: "fixture", stopReason: "stop", timestamp: Date.now(),
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } });
      const anchor = a.appendThinkingLevelChange("off");
      const initialBranch = a.getBranch().map(entry => entry.id);
      const file = a.getSessionFile()!, sessionId = a.getSessionId();
      const b = SessionManager.open(file);
      const notice = db.prepare("SELECT owner, outcome, claimed, entry FROM shared_subagent_notifications_v1 WHERE id=?");
      const writer = { instance: "fixture-writer", pid: process.pid, start: "fixture-start" };
      const eventId = (id: string) => `shared-subagent:${id}`;
      const appendCallback = (manager: SessionManager, id: string) => manager.appendCustomMessageEntry(
        "background-completion-batch", "Completed worker", true, { completionEventIds: [eventId(id)] });
      const callbackIds = (id: string) => SessionManager.open(file).getEntries().filter(entry => {
        const message = entry.type === "custom_message" ? entry : entry.type === "message" && entry.message.role === "custom" ? entry.message : undefined;
        return message?.customType === "background-completion-batch"
          && (message.details as { completionEventIds?: string[] } | undefined)?.completionEventIds?.includes(eventId(id));
      }).map(entry => entry.id);
      const claim = (id: string, branchId = anchor, ownerSession = sessionId) => {
        const owner = sharedSubagentOwnerKey({ workspace: root, sessionId: ownerSession, branchId });
        journal.accept(owner, id, "fixture-digest", writer);
        assert.equal(journal.reserve(owner, id, writer, 1), true);
        journal.prepare(owner, id, writer, { id, sessionId: id, capacityOwner: writer, permissions: {}, recipe: {},
          lease: "fixture-lease", leasePath: "unused", preflightPath: "unused", preflightDigest: "fixture-digest" });
        journal.finish(owner, id, writer, { id });
        // Publish the fixture's already-claimed state as one commit so live
        // recipients cannot observe a fresh notification during staging.
        context.transaction(() => {
          assert.equal(journal.settle(id, writer, "completed", id), true);
          assert.equal(journal.claimNotification(id, [owner]), true);
        });
        assert.deepEqual(journal.pendingNotifications([owner]), []);
        return owner;
      };

      function foreground(role: "original A" | "original B" | "reopened") {
        const started = performance.now();
        const child = fork(foregroundFixture, ["--mode", "rpc", "--session", file, "--no-extensions"], {
          cwd: root, execArgv: ["--import", import.meta.resolve("tsx")], stdio: ["pipe", "pipe", "pipe", "ipc"],
          env: { PATH: process.env.PATH, HOME: root, TMPDIR: root, PI_CODING_AGENT_DIR: agent,
            PI_OFFLINE: "1", SUBAGENT_RECEIPT_DEPARTING: role === "reopened" ? "0" : "1" },
        });
        const messages: ForegroundEvent[] = [];
        const phases: string[] = [];
        let output = "";
        for (const stream of [child.stdout!, child.stderr!]) {
          stream.on("data", bytes => { output = (output + bytes).slice(-4000); });
        }
        child.on("message", message => {
          const event = message as ForegroundEvent;
          if (event.phase) phases.push(`${Math.round(performance.now() - started)} ms ${event.phase}`);
          else messages.push(event);
        });
        const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
          child.once("exit", (code, signal) => resolve({ code, signal }));
          child.once("error", reject);
        });
        async function observed<T>(label: string, lookup: () => T | undefined): Promise<T> {
          const deadline = Date.now() + lookupBudget;
          while (Date.now() < deadline && child.exitCode === null && child.signalCode === null) {
            const result = lookup();
            if (result !== undefined) return result;
            await delay(15);
          }
          const state = { elapsedMs: Math.round(performance.now() - started),
            exitCode: child.exitCode, signal: child.signalCode, connected: child.connected, phases };
          throw new Error(`Missing ${label} from ${role} Pi ${child.pid}\n${JSON.stringify(state)}\n${output}`);
        }
        async function stop(abrupt: boolean) {
          if (abrupt) assert.equal(child.kill("SIGKILL"), true);
          else child.stdin!.end();
          const timer = setTimeout(() => child.kill("SIGKILL"), 4000);
          try { assert.deepEqual(await exit, abrupt ? { code: null, signal: "SIGKILL" } : { code: 0, signal: null }, output); }
          finally { clearTimeout(timer); }
        }
        function assertNoReplay() {
          const replays = messages.filter(event => event.replay);
          assert.deepEqual(replays, [], `${role} Pi ${child.pid} enqueued a staged notification`);
        }
        return { child, exit, stop, assertNoReplay, attached: () => observed("recipient attachment", () => messages.find(event => event.attached)?.attached),
          reconciled: () => observed("recipient reconciliation", () => messages.find(event => event.reconciled)) };
      }

      try {
        const originalA = foreground("original A"), originalB = foreground("original B");
        children.push(originalA, originalB);
        for (const original of [originalA, originalB]) {
          assert.deepEqual(await original.attached(), { workspace: root, sessionId, branchIds: initialBranch });
        }
        const switchedFirst = ordering === "switch-before-completion";
        const id = "original-attempt";
        // Stage the claim and native transcript writes independently of the
        // foreground schedulers so the lost acknowledgement is reproducible.
        if (switchedFirst) a.newSession();
        const owner = claim(id);
        const entry = appendCallback(switchedFirst ? b : a, id);
        if (!switchedFirst) a.newSession();

        const refused = new Map<string, string>();
        if (!switchedFirst) {
          const sibling = SessionManager.open(file);
          sibling.branch(before);
          const siblingAnchor = sibling.appendCustomEntry("sibling-anchor", {});
          refused.set("wrong-receipt-branch", claim("wrong-receipt-branch"));
          appendCallback(sibling, "wrong-receipt-branch");
          refused.set("wrong-active-branch", claim("wrong-active-branch", siblingAnchor));
          appendCallback(sibling, "wrong-active-branch");
          refused.set("wrong-session", claim("wrong-session", anchor, SessionManager.create(root, sessions).getSessionId()));
          appendCallback(b, "wrong-session");
        }
        const activeLeaf = switchedFirst ? entry : b.appendCustomEntry("stale-peer-write", {});
        const savedBranch = SessionManager.open(file).getBranch().map(entry => entry.id);
        assert.deepEqual(savedBranch.slice(0, initialBranch.length), initialBranch);
        assert.equal(savedBranch.at(-1), activeLeaf);
        assert.equal(savedBranch.includes(entry), switchedFirst);
        assert.deepEqual({ ...notice.get(id) }, { owner, outcome: "completed", claimed: 1, entry: null });

        const abrupt = exitKind === "abrupt";
        await Promise.all([originalA.stop(abrupt), originalB.stop(abrupt)]);
        for (const original of [originalA, originalB]) original.assertNoReplay();
        assert.deepEqual(callbackIds(id), [entry]);
        assert.equal(notice.get(id)?.entry, abrupt ? null : entry, "clean teardown alone acknowledges the saved callback");
        for (const foreignId of refused.keys()) assert.equal(notice.get(foreignId)?.entry, null, foreignId);

        const fresh = foreground("reopened");
        children.push(fresh);
        assert.deepEqual(await fresh.attached(), { workspace: root, sessionId, branchIds: savedBranch });
        await fresh.reconciled();
        assert.deepEqual({ ...notice.get(id) }, { owner, outcome: "completed", claimed: 1, entry });
        await fresh.stop(false);
        fresh.assertNoReplay();
        for (const [foreignId, foreignOwner] of refused) {
          assert.deepEqual({ ...notice.get(foreignId) }, { owner: foreignOwner, outcome: "completed", claimed: 1, entry: null }, foreignId);
        }
        assert.deepEqual(callbackIds(id), [entry]);
      } finally {
        for (const { child } of children) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
        await Promise.allSettled(children.map(child => child.exit));
        db.close();
        rmSync(root, { force: true, recursive: true });
      }
    });
  }
}
