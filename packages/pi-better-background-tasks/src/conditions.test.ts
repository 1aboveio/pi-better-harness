import { describe, expect, it } from "vitest";
import { evaluateCondition, resolveJsonPath } from "./conditions.js";
import type { CommandResult } from "./types.js";

const baseResult: CommandResult = {
  exitCode: 0,
  signal: null,
  stdout: '{"status":"done","items":[{"name":"first"}],"nested":{"count":2}}',
  stderr: "",
  startedAt: 1,
  endedAt: 2,
};

describe("resolveJsonPath", () => {
  it("resolves dot and array paths", () => {
    expect(resolveJsonPath(baseResult.stdout, "$.items[0].name")).toEqual({ ok: true, value: "first" });
    expect(resolveJsonPath(baseResult.stdout, "$.nested.count")).toEqual({ ok: true, value: 2 });
  });

  it("distinguishes unsupported paths from missing fields", () => {
    expect(resolveJsonPath(baseResult.stdout, "status")).toEqual({ ok: false, error: "unsupported JSON path: status" });
    expect(resolveJsonPath(baseResult.stdout, "$.missing.value")).toEqual({ ok: false, error: "JSON path not found: $.missing.value" });
  });
});

describe("evaluateCondition", () => {
  it("distinguishes retained matches from unknown absence in truncated streams", () => {
    const result = { ...baseResult, captureTruncated: true, stdoutDiscardedBytes: 5 };
    expect(evaluateCondition({ type: "stdout_contains", value: "FAIL" }, result).error).toContain("truncated");
    expect(evaluateCondition({ type: "stdout_contains", value: "done" }, result)).toEqual({ matched: true });
    expect(evaluateCondition({ type: "json_path_exists", path: "$.status" }, result).error).toContain("truncated");
    const condition = { type: "stderr_contains", value: "FAIL" } as const;
    expect(evaluateCondition(condition, result)).toEqual({ matched: false });
    expect(evaluateCondition(condition, { ...result, stderrDiscardedBytes: 8 }).error).toContain("stderr");
  });

  it("matches exit code and stdout", () => {
    expect(evaluateCondition({ type: "exit_code", equals: 0 }, baseResult).matched).toBe(true);
    expect(evaluateCondition({ type: "exit_code", equals: 1 }, baseResult).matched).toBe(false);
    expect(evaluateCondition({ type: "stdout_contains", value: "pending" }, baseResult).matched).toBe(false);
    expect(evaluateCondition({ type: "stdout_contains", value: "done" }, { ...baseResult, stdout: "", stderr: "done" }).matched).toBe(false);
    expect(evaluateCondition({ type: "stdout_contains", value: "done" }, baseResult).matched).toBe(true);
  });

  it("matches JSON path equality and existence", () => {
    expect(evaluateCondition({ type: "json_path_equals", path: "$.status", value: "done" }, baseResult).matched).toBe(true);
    expect(evaluateCondition({ type: "json_path_exists", path: "$.items[0]" }, baseResult).matched).toBe(true);
    expect(evaluateCondition({ type: "json_path_equals", path: "$.status", value: "pending" }, baseResult).matched).toBe(false);
    expect(evaluateCondition({ type: "json_path_exists", path: "$.items[1]" }, baseResult)).toEqual({
      matched: false, error: "JSON path not found: $.items[1]",
    });
  });
});