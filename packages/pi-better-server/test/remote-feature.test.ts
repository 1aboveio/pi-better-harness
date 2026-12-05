import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import detach from "../src/detach/extension.ts";
import remote from "../src/remote-client/extension.ts";

test("remote opt-out adds no task observers for one or sixteen unrelated sessions", t => {
  const saved = process.env.PI_BETTER_SERVER_ENABLE_REMOTE;
  delete process.env.PI_BETTER_SERVER_ENABLE_REMOTE;
  t.after(() => {
    if (saved === undefined) delete process.env.PI_BETTER_SERVER_ENABLE_REMOTE;
    else process.env.PI_BETTER_SERVER_ENABLE_REMOTE = saved;
  });

  for (const unrelated of [1, 16]) {
    const observers: Array<() => void> = [];
    let reads = 0;
    for (let i = 0; i <= unrelated; i++) {
      const events = {
        on(_name: string, receive: (provider: unknown) => void) {
          receive({
            id: "background-tasks",
            onActivityChanged: (changed: () => void) => { observers.push(changed); return () => {}; },
            getActivity: () => { reads++; return { items: [] }; },
          });
          return () => {};
        },
        emit() {},
      };
      const api = { events, on() {}, registerCommand: () => assert.fail("remote commands must be hidden") };
      detach({ ...api } as unknown as ExtensionAPI);
      remote({ ...api } as unknown as ExtensionAPI);
    }
    for (const changed of observers) changed();
    assert.equal(observers.length, 0);
    assert.equal(reads, 0);
  }
});
