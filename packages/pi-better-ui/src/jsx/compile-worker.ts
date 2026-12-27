import { parentPort, workerData } from "node:worker_threads";
import { parse } from "acorn";
import { transform } from "sucrase";
import { fits, limits } from "./limits.ts";
import type { Compilation } from "./compiler.ts";

function compile(source: string): Compilation {
  try {
    const { code } = transform(source, { transforms: ["jsx"], jsxRuntime: "automatic", production: true, filePath: "answer.jsx" });
    if (!fits(code, limits.codeBytes)) return { ok: false, reason: "limit" };
    const program = parse(code, { ecmaVersion: "latest", sourceType: "module" });
    if (!program.body.some(node => node.type === "ExportDefaultDeclaration")) return { ok: false, reason: "invalid" };
    // Check the actual output, including imports inserted by the JSX transform.
    const remaining: unknown[] = [program];
    let visited = 0;
    while (remaining.length) {
      const node = remaining.pop();
      if (typeof node !== "object" || node === null) continue;
      if (++visited > 25_000) return { ok: false, reason: "limit" };
      const entry = node as { type?: string; source?: { value?: unknown } };
      if (entry.type === "ImportExpression" || entry.type === "MetaProperty") return { ok: false, reason: "invalid" };
      if ((entry.type === "ImportDeclaration" || entry.type?.startsWith("Export")) && entry.source &&
          entry.source.value !== "react" && entry.source.value !== "react/jsx-runtime") return { ok: false, reason: "invalid" };
      for (const value of Object.values(entry)) if (typeof value === "object" && value !== null) remaining.push(value);
    }
    return { ok: true, code };
  } catch (error) {
    return { ok: false, reason: error instanceof RangeError ? "limit" : "invalid" };
  }
}

parentPort?.postMessage(compile(workerData as string));
