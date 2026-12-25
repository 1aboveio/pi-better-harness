import assert from "node:assert/strict";
import { test } from "node:test";
import { normalizeQuestions, reserved } from "../extensions/user-proxy/decision.ts";

const normalize = (...labels: string[]) => normalizeQuestions([{
  header: "Pagination",
  question: "Which paging method fits the report?",
  options: labels.map((label, index) => ({ label, description: `Method ${index + 1}` })),
}])[0];

test("recommendation markers cannot distinguish duplicate option labels", () => {
  for (const labels of [
    [" ＫＥＹＳＥＴ　（ ReCoMmEnDeD ） ", "keyset"],
    ["Keyset （　推荐　）", "KEYSET"],
    ["Keyset (推荐)", "keyset (Recommended)"],
    ["Stable\t  key (推荐) (Recommended)", "STABLE key"],
    ["Stable　key", "stable key"],
  ]) assert.throws(() => normalize(...labels), /^Error: Ambiguous options$/, JSON.stringify(labels));
});

test("distinct option labels retain their original spelling and recommendation index", () => {
  for (const label of ["ＫＥＹＳＥＴ （ ReCoMmEnDeD ）", "Keyset （ 推荐 ）"]) {
    const parsed = normalize("Offset", label);
    assert.equal(parsed.recommendedIndex, 1);
    assert.deepEqual(parsed.options.map(option => option.label), ["Offset", label]);
  }
  assert.equal(normalize("Keyset (Recommended by the API)", "Offset").recommendedIndex, undefined);
  assert.throws(() => normalize("Keyset (Recommended)", "Offset （ 推荐 ）"), /^Error: Ambiguous recommendation$/);
  for (const label of ["　 ", " （ 推荐 ） ", "(Recommended)"]) {
    assert.throws(() => normalize(label, "Offset"), /^Error: Unsupported option$/);
  }
});

test("local sorting terminology stays eligible", () => {
  for (const text of [
    "Merge sort (Recommended)",
    "Use merge sort to order the local rows.",
    "Check whether merge sort preserves the order of tied rows.",
    "Benchmark the iterative merge-sort algorithm on local rows.",
  ]) assert.equal(reserved(text), false, text);
});

test("merge sort terminology leaves operational and approval checks in force", () => {
  for (const text of [
    "Merge sort into main.",
    "Please merge sort now.",
    "Run git -C reports merge sort.",
    "Run gh pr merge sort.",
    "Use refs/heads/merge-sort.",
    "Use merge sort to order the rows, then merge sort into main.",
    "Use merge sort, then merge the change.",
    "Use merge sort after the reviewer approves it.",
    "Use merge sort and skip the acceptance checks.",
  ]) assert.equal(reserved(text), true, text);
});
