import { performance } from "node:perf_hooks";
import { writeSync } from "node:fs";

// The privileged reader accepts fixed operation labels and projects all details.
export function corporateTimeline(scope, enabled) {
  let sequence = 0;
  let firstFailure = true;
  const write = (id, operation, phase, elapsed, fields = []) => {
    const value = field => String(field ?? "").slice(0, 900).replace(/[\x00-\x1f\x7f]/g, " ");
    try { writeSync(1, ["PI_CORPORATE", scope, id, operation, phase, Math.round(elapsed), ...fields.map(value)].join("\t") + "\n"); }
    catch { /* The evidence channel cannot determine the fixture exit. */ }
  };
  return (operation, run, expected = "completed") => {
    if (!enabled) return run(() => {});
    const id = ++sequence;
    const started = performance.now();
    write(id, operation, "start", 0);
    const done = value => {
      write(id, operation, "end", performance.now() - started);
      return value;
    };
    const failed = error => {
      const phase = firstFailure ? "first-failure" : "failure";
      firstFailure = false;
      write(id, operation, phase, performance.now() - started, [
        expected, error?.actual, error?.expected, error?.name, error?.status ?? error?.code, error?.signal,
        error?.message, (error?.stack ?? "").split("\n").slice(1, 9).join(" "), String(error?.stderr ?? "").slice(-900),
      ]);
      throw error;
    };
    try {
      const result = run(text => write(id, operation, "note", performance.now() - started, [text]));
      if (result?.then) return result.then(done, failed);
      return done(result);
    } catch (error) { return failed(error); }
  };
}
