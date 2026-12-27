import { Worker } from "node:worker_threads";
import { fits, limits } from "./limits.ts";

export type Compilation = { ok: true; code: string } | { ok: false; reason: "invalid" | "limit" | "unavailable" | "cancelled" };

/** Compiles a single JSX module without evaluating it or resolving project modules. */
export async function compileJsx(source: string, signal?: AbortSignal): Promise<Compilation> {
  if (signal?.aborted) return { ok: false, reason: "cancelled" };
  if (!fits(source, limits.sourceBytes)) return { ok: false, reason: "limit" };
  let worker: Worker;
  try {
    worker = new Worker(new URL("../../runtime/compiler.mjs", import.meta.url), {
      workerData: source,
      execArgv: [],
      env: {},
      resourceLimits: { maxOldGenerationSizeMb: 32, maxYoungGenerationSizeMb: 8, stackSizeMb: 2 },
    });
  } catch {
    return { ok: false, reason: "unavailable" };
  }
  return new Promise(resolve => {
    let settled = false;
    const finish = (result: Compilation) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      // Wait for this compiler to release its slot before allowing another attempt.
      void worker.terminate().then(() => resolve(result), () => resolve(result));
    };
    const abort = () => finish({ ok: false, reason: "cancelled" });
    const timer = setTimeout(() => finish({ ok: false, reason: "limit" }), limits.compileMs);
    signal?.addEventListener("abort", abort, { once: true });
    worker.once("message", finish);
    worker.once("error", (error: Error & { code?: string }) => finish({ ok: false,
      reason: error.code === "ERR_WORKER_OUT_OF_MEMORY" ? "limit" : "unavailable" }));
    worker.once("exit", () => finish({ ok: false, reason: "unavailable" }));
  });
}
