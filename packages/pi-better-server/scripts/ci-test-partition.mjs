import assert from "node:assert/strict";
import { readdirSync } from "node:fs";

const suites = {
  server: { shards: 7, recovery: false },
  compat: { shards: 6, recovery: true },
};
// These fixtures run one at a time. Starting 32 Embedded workers alongside
// history reconstruction can exhaust both tests' wall-clock budgets.
const standalone = ["runtime-standalone", "runtime-embedded-observation-io"];
const recovery = ["runtime-result-supervision", "startup-ensure"];

// Rounded per-file TAP durations from hosted run 49000430739 across Pi 1.0,
// 1.2 and 1.7. A new or quick file gets the default weight automatically.
const weights = {
  "activation-upgrade": 170,
  "attach": 35,
  "codex-move": 40,
  "codex-plugin": 20,
  "codex-provider": 60,
  "codex-steer-return": 95,
  "daemon": 25,
  "detach": 55,
  "move": 70,
  "query-executor": 95,
  "remote-cli": 15,
  "remote-client-packages": 15,
  "remote-connect-flow": 20,
  "remote-managed-connect": 60,
  "remote-pull-copy-live": 30,
  "remote-transfer-command": 20,
  "runtime-assignment-cleanup": 20,
  "runtime-background-boundaries": 30,
  "runtime-background-frontend": 25,
  "runtime-background-stall": 90,
  "runtime-cancellation": 50,
  "runtime-file-repair": 15,
  "runtime-history-heartbeat": 20,
  "runtime-lifecycle": 75,
  "runtime-log-checkpoints": 50,
  "runtime-mixed-remote": 40,
  "runtime-result-supervision": 85,
  "runtime-shared-background": 50,
  "runtime-shared-subagent": 25,
  "runtime-slow-query": 40,
  "runtime-socket-lifecycle": 25,
  "runtime-subagent-install-preload": 20,
  "runtime-subagent-launch": 65,
  "runtime-subagent-launch-refresh": 20,
  "runtime-subagent-park": 85,
  "runtime-subagent-park-handoff": 85,
  "runtime-subagent-park-resume": 90,
  "runtime-subagent-supervision": 35,
  "runtime-work": 50,
  "session-transfer": 45,
  "startup-admission": 80,
  "startup-ensure": 40,
  "startup-install": 45,
  "supervisor-work": 40,
  "work-client-connect": 15,
};

const [suiteName, partition] = process.argv.slice(2);
assert.ok(Object.hasOwn(suites, suiteName), `Unknown Server test suite: ${suiteName}`);
const suite = suites[suiteName];
const suffix = ".test.ts";
const names = readdirSync(new URL("../test/", import.meta.url), { withFileTypes: true })
  .filter(entry => entry.isFile() && entry.name.endsWith(suffix))
  .map(entry => entry.name.slice(0, -suffix.length)).sort();
const dedicated = suite.recovery ? [...standalone, ...recovery] : standalone;
for (const name of dedicated) assert.ok(names.includes(name), `Missing dedicated Server test ${name}${suffix}`);

let selected;
if (partition === "standalone") {
  selected = standalone;
} else if (partition === "recovery" && suite.recovery) {
  selected = recovery;
} else {
  const index = Array.from({ length: suite.shards }, (_, i) => `${i + 1}/${suite.shards}`).indexOf(partition);
  assert.ok(index >= 0, `Unknown ${suiteName} partition: ${partition}`);
  const shards = Array.from({ length: suite.shards }, () => ({ load: 0, files: [] }));
  const weight = name => Object.hasOwn(weights, name) ? weights[name] : 4;
  const general = names.filter(name => !dedicated.includes(name)).sort((a, b) => weight(b) - weight(a));
  // Greedily spread the expensive files and start them early within each shard.
  for (const name of general) {
    const lightest = shards.reduce((a, b) => b.load < a.load ? b : a);
    lightest.files.push(name);
    lightest.load += weight(name);
  }
  selected = shards[index].files;
}

assert.ok(selected.length > 0, `Empty ${suiteName} partition: ${partition}`);
for (const name of selected) console.log(`test/${name}${suffix}`);
