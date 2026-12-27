import assert from "node:assert/strict";
import test from "node:test";
import activate from "../extensions/supervisor/activate.ts";

test("only an explicit opt-in installs hosted Supervisor tools and listeners", async t => {
  const flag = "PI_BETTER_HARNESS_ENABLE_SUPERVISOR";
  const previous = process.env[flag];
  t.after(() => {
    if (previous === undefined) delete process.env[flag];
    else process.env[flag] = previous;
  });
  for (const value of [undefined, "0", "true", "1"]) {
    if (value === undefined) delete process.env[flag];
    else process.env[flag] = value;
    const tools = [], listeners = [];
    await activate({
      events: { emit(channel, request) { if (channel === "pi-better-runtime:hosted") request.accept(); } },
      registerTool(tool) { tools.push(tool.name); },
      on(event) { listeners.push(event); },
    });
    if (value === "1") {
      assert.ok(tools.includes("supervisor_review"));
      assert.ok(listeners.includes("session_start"));
    } else {
      assert.deepEqual(tools, []);
      assert.deepEqual(listeners, []);
    }
  }
});