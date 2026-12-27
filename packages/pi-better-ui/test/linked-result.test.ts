import assert from "node:assert/strict";
import { test } from "node:test";
import { linkedResult, type LinkedPage, type LinkedQuery, type LinkedSource } from "../src/linked-result.ts";
import type { DataReturn } from "../src/result-data.ts";

const authority = { source: "local-issues", workspace: "/test-workspace", scope: "project" };
const grant = { ...authority, subject: "A", permission: "read" as const, revision: "1" };
const issue = { id: "1", title: "Plan", statusId: "open", estimateHours: "1.2500000000000001" };
const next = { id: "2", title: "Ship", statusId: "open", estimateHours: null };
const status = { id: "open", label: "Open" };
const edge = { blocker: "1", blocked: "2" };

test("linked reads assemble a complete same-version projection or return a reason without rows", async t => {
  for (const outcome of ["complete", "truncated", "cycle", "changed", "missing", "missing-status", "conflict", "partial", "revoked", "declined"]) {
    await t.test(outcome, async () => {
      let allowed = grant;
      const reads: [LinkedQuery, string | null][] = [];
      const adapter: LinkedSource = {
        authority,
        grant: () => allowed,
        async read<Q extends LinkedQuery>(access: typeof grant, query: Q, cursor: string | null): Promise<LinkedPage<Q>> {
          assert.deepEqual(access, grant);
          reads.push([query, cursor]);
          if (query === "statuses" && outcome === "partial") throw new Error("private adapter reason");
          if (query === "statuses" && outcome === "revoked") allowed = { ...grant, workspace: "/other" };
          const rows: { [K in LinkedQuery]: LinkedPage<K>["rows"] } = {
            issues: cursor === null ? [issue] : [outcome === "conflict" ? { ...issue, title: "Changed" } : issue, next],
            statuses: outcome === "missing-status" ? [] : [status],
            blocks: outcome === "missing" ? [{ ...edge, blocked: "absent" }] : [edge, edge],
          };
          const nextCursor = query === "issues" && (cursor === null || outcome === "cycle") && outcome !== "truncated" ? "2" : null;
          return { rows: rows[query], next: nextCursor, complete: nextCursor === null && outcome !== "truncated",
            version: cursor && outcome === "changed" ? "v2" : "v1" };
        },
      };
      const result = linkedResult(adapter, "session");
      assert.ok(result?.binding);
      let returned: DataReturn | undefined;
      await result.binding.read({ target: { resultId: "r", instanceId: "i", viewVersion: 1, selectionVersion: 0, connectionVersion: 1 },
        label: "R1.1", signal: new AbortController().signal, current: result.available,
        approve: async () => outcome !== "declined", finish: value => { returned = value; } });
      if (outcome === "complete") {
        assert.deepEqual(reads, [["issues", null], ["issues", "2"], ["statuses", null], ["blocks", null]]);
        assert.ok(returned && "data" in returned && returned.data.type === "linked-issues");
        const { issues, statuses, blocks, completeness, units, version } = returned.data;
        assert.deepEqual({ issues, statuses, blocks, completeness, units, version }, { issues: [issue, next], statuses: [status],
          blocks: [edge], completeness: "complete", units: { estimateHours: "h" }, version: "v1" });
      } else {
        const failure = outcome === "changed" ? "changed" : outcome === "partial" || outcome === "revoked" ? "unavailable" :
          outcome === "declined" ? "declined" : "incomplete";
        assert.deepEqual(returned, { failure });
        if (outcome === "declined") assert.equal(reads.length, 0);
        if (outcome === "revoked") assert.equal(reads.at(-1)?.[0], "statuses");
      }
    });
  }
});

test("linked registration requires the source, workspace and scope of the current authority", () => {
  for (const denied of [{ ...grant, source: "other" }, { ...grant, workspace: "/other" }, { ...grant, scope: "other" }, undefined]) {
    assert.equal(linkedResult({ authority, grant: () => denied, async read() { assert.fail("registration read the source"); } }, "s"), undefined);
  }
});
