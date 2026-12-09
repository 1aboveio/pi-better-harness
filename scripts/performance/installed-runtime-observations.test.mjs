import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { observedCompletions, selectedRecipientFences } from "./installed-runtime-observations.mjs";

const evidence = fileURLToPath(new URL("../../docs/evidence/1162/", import.meta.url));
const probe = new URL("./installed-runtime-probe.mjs", import.meta.url).href;
const summarize = fileURLToPath(new URL("./summarize-installed-runtime.mjs", import.meta.url));

function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), "installed-runtime-review-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("R1: two attached recipients with empty queues are ready without a full list read", t => {
  const dir = scratch(t);
  const workspace = "/fixture/project";
  const selected = [{ id: "a" }, { id: "b" }];
  const attach = sessionId => {
    const hash = createHash("sha256").update(JSON.stringify([workspace, sessionId])).digest("hex");
    const db = new DatabaseSync(join(dir, `recipient-${hash}.sqlite`));
    try {
      db.exec("BEGIN IMMEDIATE; CREATE TABLE writer (id TEXT NOT NULL); INSERT INTO writer VALUES ('fixture-writer'); COMMIT");
    } finally { db.close(); }
  };

  attach("a");
  attach("unselected");
  assert.equal(selectedRecipientFences(dir, workspace, selected), undefined);
  attach("b");
  assert.deepEqual(selectedRecipientFences(dir, workspace, selected).map(({ sessionId }) => sessionId), ["a", "b"]);
});

test("R1: the SQLite probe distinguishes cursor, full payload, and targeted payload reads", t => {
  const dir = scratch(t);
  const child = spawnSync(process.execPath, ["--import", probe, "--input-type=module", "--eval", `
    import { createRequire } from "node:module";
    const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite");
    const db = new DatabaseSync(":memory:");
    db.exec("CREATE TABLE supervisor_reviews (id TEXT, owner_json TEXT, seq INT); CREATE TABLE supervisor_review_deliveries (review_seq INT, approved_text TEXT)");
    const scope = "JSON_EXTRACT ( review.owner_json , '$.workspace' ) = ? AND JSON_EXTRACT ( review.owner_json , '$.sessionId' ) = ?";
    const join = "from supervisor_review_deliveries delivery JOIN supervisor_reviews review ON delivery.review_seq = review.seq";
    db.prepare("select max(review.seq) " + join + " where " + scope).get("workspace", "cursor-only");
    const payload = "select delivery.approved_text AS payload " + join + " where " + scope;
    db.prepare(payload + " and review.seq > ?").all("workspace", "full", 0);
    db.prepare(payload + " and review.id = ?").get("workspace", "targeted", "review-1");
    db.close();
  `], { encoding: "utf8", env: { ...process.env, PI_BASELINE_DETAIL: "1", PI_BASELINE_SAMPLES: dir } });
  assert.equal(child.status, 0, child.stderr);
  const sample = JSON.parse(readFileSync(join(dir, `${child.pid}-0.jsonl`), "utf8").trim().split("\n").at(-1));
  assert.deepEqual(sample.detail.fullReviewList, { full: 1 });
  assert.deepEqual(sample.detail.targetedReviewRead, { targeted: 1 });
});

test("R2: the archived duplicate row and event ID fail within and across owner callback batches", () => {
  const report = JSON.parse(execFileSync("tar", ["-xOzf", join(evidence, "supervisor-lifecycle-native.tar.gz"), "lifecycle-embedded-4b/report.json"]));
  const released = report.tasks.slice(0, -1).map(task => ({ id: task.id, operationId: JSON.parse(task.terminal).operationId }));
  assert.equal(observedCompletions(released, report.callbacks), true);
  assert.equal(observedCompletions(released, report.callbacks.slice(0, 1)), false);

  const within = structuredClone(report.callbacks);
  const batch = within[0].message;
  batch.content += "\n" + batch.content.split("\n")[1];
  const repeated = batch.details.completionEventIds[0];
  batch.details.completionEventIds.push(repeated);
  assert.throws(() => observedCompletions(released, within), { message: new RegExp(`Duplicate completion event ${repeated}`) });
  assert.throws(() => observedCompletions(released, [...report.callbacks, report.callbacks[0]]), /Duplicate completion event/);

  const foreign = structuredClone(report.callbacks);
  const cancelled = JSON.parse(report.tasks.at(-1).terminal).operationId;
  foreign[0].message.details.completionEventIds[0] = `background-terminal:${cancelled}`;
  assert.throws(() => observedCompletions(released, foreign), /Unexpected owner completion event/);
});

test("R3: the budget command rejects repeated paths and copies of one archived capture", t => {
  const dir = scratch(t);
  const run = "budget-embedded-4a";
  execFileSync("tar", ["-xzf", join(evidence, "comparison-runs.tar.gz"), "-C", dir, `${run}/report.json`, `${run}/samples`]);
  const original = join(dir, run);
  const copy = join(dir, "copy");
  cpSync(original, copy, { recursive: true });
  for (const paths of [[original, original, original], [original, copy, original]]) {
    const result = spawnSync(process.execPath, [summarize, ...paths], { encoding: "utf8" });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /Duplicate runtime capture/);
    assert.equal(result.stdout, "");
  }
});
