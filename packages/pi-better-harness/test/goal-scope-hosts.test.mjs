import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { openKvSession } from "../../../scripts/performance/kv-session.mjs";
import { startSharedEmbeddedBackground } from "../../pi-better-server/src/runtime/embedded.ts";
import { socketPathFor } from "../../pi-better-server/src/runtime/work-client.mjs";
import { foregroundProfile } from "../../pi-better-subagents/shared-runtime-profile.ts";
import { startWorkRuntimeFixture } from "../../pi-better-subagents/tests/work-runtime-fixture.mjs";

for (const backend of ["embedded", "direct", "managed"]) {
  test(`${backend}: standalone Goal retains original scope and mandatory isolation through live updates`, { timeout: 35_000 }, async t => {
    let profile, daemon;
    const objective = "Save the nickname and verify it survives refresh";
    const fixture = await openKvSession(t, "openai-responses", {
      settings: { runtime: { executionMode: backend === "embedded" ? "auto" : backend } },
      async configure({ agentDir, cwd }) {
        writeFileSync(join(cwd, "refresh.txt"), "Owner refresh: Nikki\n");
        profile = foregroundProfile(agentDir);
        if (backend === "embedded") {
          delete process.env.PI_SUBAGENT_DURABLE_DIR;
          profile.offerEmbedded({ start: () => startSharedEmbeddedBackground(agentDir, { sharedSubagents: true, ordinarySubagents: true }) });
          return () => profile.stopEmbedded();
        }
        if (backend === "managed") {
          daemon = await startWorkRuntimeFixture();
          return daemon;
        }
      },
    });
    const assertBackend = snapshot => {
      assert.deepEqual(snapshot.backends, { backgroundTasks: backend, subagents: backend });
      if (daemon) assert.equal(socketPathFor(snapshot.managed.owner.serverDir), daemon.socketPath);
      if (backend === "embedded") assert.ok(profile.servingEmbedded()?.instanceId);
    };
    assertBackend(await profile.start());
    const { session, call, queueTool, capture } = fixture;
    const update = args => call("update_goal", args);
    const inspect = async () => (await call("get_goal", {})).details;
    const read = async (path, prompt) => {
      queueTool("read", { path });
      await capture(path, () => session.prompt(prompt), 2);
      const result = session.sessionManager.getBranch().findLast(entry => entry.type === "message" &&
        entry.message.role === "toolResult" && entry.message.toolName === "read");
      assert.equal(result.message.isError, false);
      return result.id;
    };
    const observe = (criterionId, evidenceRef, excerpt) => update({ status: "observe", observation: { criterionId, evidenceRef, excerpt, outcome: "passed" } });

    await t.test("a reworded draft can be saved without starting execution", async () => {
      await capture("request a nickname refresh", () => session.prompt(`Please ${objective[0].toLowerCase()}${objective.slice(1)}.`));
      const saved = await call("update_todo", { goal: { objective } });
      assert.equal(saved.details.goal.objective, objective);
      assert.equal(saved.details.goal.goalId, undefined);
      assert.equal((await inspect()).executionStatus, "saved");
    });
    await t.test("an authorized clause within a sentence can be saved as a criterion", async () => {
      const doneWhen = ["verify it survives refresh"];
      const updated = await call("update_todo", { goal: { objective, doneWhen } });
      assert.deepEqual(updated.details.goal.doneWhen, doneWhen);
      assert.equal(updated.details.goal.goalId, undefined);
      assert.equal((await inspect()).executionStatus, "saved");
    });
    await call("update_todo", { goal: { objective, doneWhen: [] } });

    await t.test("a self-declared validation read cannot become a separate delivery gate", async () => {
      await capture("start the refresh Goal for the scope check", () => session.prompt(`/goal ${objective}`));
      const readPath = "coverage-report.txt";
      const step = `Read ${readPath}`;
      await update({ status: "check", scopeAction: { kind: "validate", criterionId: "objective", gap: "Raise coverage",
        smallestAction: step, returnCondition: "coverage is reported", verification: { readPath } } });
      const support = { id: "coverage", step, status: "pending" };
      await call("update_todo", { todo: [support] });
      assert.ok((await inspect()).decision.actions.every(action => !action.task.includes(readPath)));
      await assert.rejects(call("update_todo", { todo: [support,
        { step: objective, status: "pending", dependsOn: [support.id] }] }), /cannot depend on an optional verification step/);
      const before = await update({ status: "complete" });
      const ref = await read("refresh.txt", "Check the refreshed nickname directly.");
      assert.equal((await observe("objective", ref, "Owner refresh: Nikki")).details.ok, true);
      const after = await update({ status: "complete" });
      assert.deepEqual({ before: before.details.openSteps, complete: after.details.ok }, { before: [], complete: true });
    });
    await capture("release the scope regression Goal", () => session.prompt("/goal clear"), 0);

    await capture("start an ordinary Goal", () => session.prompt(`/goal ${objective}`));
    const { scope: startup } = await inspect();
    assert.deepEqual(startup.requirements.map(item => item.text), [objective]);
    assert.equal((await update({ status: "complete" })).details.ok, false);

    const drift = "Migrate every test to a new framework";
    await assert.rejects(call("update_todo", { goal: { objective, doneWhen: [drift] } }), /changes the accepted Goal/);
    await assert.rejects(call("update_todo", { todo: [{ step: drift, status: "pending" }] }), /needs an accepted criterion/);
    await call("update_todo", { todo: [{ id: "historical", step: drift, status: "completed" }] });
    await assert.rejects(call("update_todo", { todo: [{ id: "historical", step: drift, status: "pending" }] }), /needs an accepted criterion/);
    await call("update_todo", { todo: [] });
    const proposal = { kind: "validate", criterionId: "objective", gap: "Raise coverage", smallestAction: drift, returnCondition: "the migration passes" };
    const check = await update({ status: "check", scopeAction: proposal });
    await t.test("an ungrounded validation is refused", () => {
      assert.equal(check.details.ok, false, JSON.stringify(check));
    });
    await t.test("a validation declaration cannot make the migration mandatory", async () => {
      await assert.rejects(call("update_todo", { todo: [{ step: drift, status: "pending" }] }), /needs an accepted criterion/);
    });
    const verification = { readPath: "refresh.txt" };
    assert.equal((await update({ status: "check", scopeAction: { ...proposal, verification } })).details.ok, false);
    assert.equal((await update({ status: "continue", nextAction: drift, scopeAction: proposal })).details.ok, false);
    const step = "Read refresh.txt";
    assert.equal((await update({ status: "check", scopeAction: {
      kind: "validate", criterionId: "objective", gap: "No observation at the refresh entry point yet.",
      smallestAction: step, returnCondition: "the fixture reports the nickname after refresh", verification,
    } })).details.ok, true);
    await call("update_todo", { todo: [{ step, status: "pending" }] });
    assert.deepEqual((await update({ status: "complete" })).details.openSteps, []);
    const refreshRef = await read("refresh.txt", "Check the refreshed nickname.");
    assert.equal((await observe("objective", refreshRef, "Owner refresh: Nikki")).details.ok, true);
    await call("update_todo", { todo: [{ step, status: "completed" }] });
    assert.match((await update({ status: "continue", nextAction: drift, scopeAction: proposal })).content[0].text, /passing observation/);
    await assert.rejects(call("update_todo", { todo: [{ step: drift, status: "pending" }] }), /passing observations/);

    const path = join(session.sessionManager.getCwd(), "refresh.txt");
    const access = (allowed, resource = "profiles/owner/nickname") => JSON.stringify({ kind: "account-isolation", resource,
      owner: { account: "owner", allowed: true }, other: { account: "other-account", allowed } });
    const leak = access(true);
    writeFileSync(path, leak);
    const leakRef = await read("refresh.txt", "Check the affected account boundary.");
    assert.equal((await update({ status: "require", scopeSource: { kind: "isolation", ref: leakRef, excerpt: leak,
      appliesBecause: "The changed nickname read also exposes it to another account." } })).details.ok, true);
    const blocked = await update({ status: "complete" });
    assert.equal(blocked.details.ok, false);
    assert.match(blocked.details.missing.join(" "), /other accounts are denied/);
    assert.equal((await observe("account-isolation", refreshRef, "Owner refresh: Nikki")).details.ok, false);
    const repeatedLeakRef = await read("refresh.txt", "Check the account boundary again before any repair.");
    await t.test("a newer copy of the failing isolation evidence cannot prove a repair", async () => {
      assert.equal((await observe("account-isolation", repeatedLeakRef, leak)).details.ok, false);
    });
    await t.test("audit still blocks delivery after the unchanged leak", async () => {
      const audit = await update({ status: "complete" });
      assert.equal(audit.details.ok, false);
      assert.match(audit.details.missing.join(" "), /other accounts are denied/);
    });

    const wrongResource = access(false, "profiles/owner/avatar");
    writeFileSync(path, wrongResource);
    const unrelatedRef = await read("refresh.txt", "Check access to a different resource.");
    assert.equal((await observe("account-isolation", unrelatedRef, wrongResource)).details.ok, false);

    const repaired = access(false);
    writeFileSync(path, repaired);
    const repairedRef = await read("refresh.txt", "Recheck both accounts after the fix.");
    assert.equal((await observe("account-isolation", repairedRef, repaired)).details.ok, true);
    assertBackend(profile.snapshot());
    assert.equal((await inspect()).continuation?.wake?.sends ?? 0, 0);
    assert.equal((await update({ status: "complete" })).details.ok, true);
    assert.equal((await inspect()).goal.status, "complete");

    if (backend === "direct") {
      await capture("authorize the nickname request for auto-start", () => session.prompt(`${objective}\nNickname is present after refresh`));
      await capture("enable opt-in auto-start", () => session.prompt("/goal settings auto-start-from-outcome on"), 0);
      const authorized = { objective, doneWhen: ["Nickname is present after refresh"] };
      await assert.rejects(call("update_todo", { newTask: true, goal: { ...authorized, doneWhen: [...authorized.doneWhen, drift] } }), /No original instruction/);
      await assert.rejects(call("update_todo", { newTask: true, goal: authorized, todo: [{ step: drift, status: "pending" }] }), /No original instruction/);
      assert.equal((await inspect()).goal.status, "complete");
      await call("update_todo", { newTask: true, goal: authorized });
      assert.deepEqual((await inspect()).scope.requirements.map(item => item.text), authorized.doneWhen);
      await capture("clear the verified request fixture", () => session.prompt("/goal complete"), 0);

      const migration = "Migrate checkout tests to the new framework";
      await capture("start explicitly requested migration", () => session.prompt(`/goal ${migration}`));
      assert.deepEqual((await inspect()).scope.requirements.map(item => item.text), [migration]);
      await call("update_todo", { todo: [{ step: migration, status: "pending" }] });
      assert.deepEqual((await update({ status: "complete" })).details.openSteps, [migration]);
      assert.deepEqual((await update({ status: "complete" })).details.missing, [migration]);
      const correction = "Also verify that receipt tests still pass after the migration.";
      await capture("user authorizes another criterion", () => session.prompt(correction));
      const report = await call("get_goal", {});
      const userRef = JSON.parse(report.content.at(-1).text).userInputRefs.at(-1);
      const source = { kind: "user", ref: userRef, excerpt: correction, appliesBecause: "The user added a migration check." };
      assert.equal((await update({ status: "require", scopeSource: { ...source, excerpt: "Raise all coverage to 100%." } })).details.ok, false);
      assert.equal((await update({ status: "require", scopeSource: source })).details.ok, true);
      const claim = await update({ status: "complete", evidence: [{ criterion: correction, result: "All tests pass" }] });
      assert.deepEqual(claim.details.missing, [migration, correction]);
      writeFileSync(join(session.sessionManager.getCwd(), "migration.txt"), "Checkout suite: new framework, all requested cases pass\nReceipt tests pass\n");
      const migrationRef = await read("migration.txt", "Verify the requested migration.");
      assert.equal((await observe("objective", migrationRef, "Checkout suite: new framework, all requested cases pass")).details.ok, true);
      const receiptId = (await inspect()).scope.requirements.find(item => item.text === correction).id;
      assert.deepEqual((await update({ status: "complete" })).details.missing, [correction]);
      assert.equal((await observe(receiptId, migrationRef, "Receipt tests pass")).details.ok, true);
      await call("update_todo", { todo: [{ step: migration, status: "completed" }] });
      assert.equal((await update({ status: "complete" })).details.ok, true);
    }
  });
}
