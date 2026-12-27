import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { createIrisSource } from "./iris-source.ts";

export const IRIS_SUMMARY_TOOL = "ui_iris_summary";

/** Register only from a configured trusted extension. Pi still controls tool admission. */
export function registerIrisSummaryTool(pi: ExtensionAPI, source: ReturnType<typeof createIrisSource>,
    currentCredential: (ctx: ExtensionContext) => string | undefined) {
  pi.registerTool({
    name: IRIS_SUMMARY_TOOL,
    label: "Iris summary",
    description: "Read the authorized Iris dataset totals by species. This tool returns counts only.",
    exposure: "codemode",
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    parameters: Type.Object({}, { additionalProperties: false }),
    outputSchema: Type.Object({
      source: Type.String(), version: Type.String(), total: Type.Integer(),
      counts: Type.Object({ setosa: Type.Integer(), versicolor: Type.Integer(), virginica: Type.Integer() }),
    }),
    async execute(_id, input, signal, _update, ctx) {
      if (Object.keys(input).length !== 0) throw new Error("Iris summary accepts no arguments.");
      let summary;
      try {
        summary = await source.summarize(ctx.cwd, () => {
          const credential = currentCredential(ctx);
          if (credential) return { workspace: ctx.cwd, credential };
        }, signal);
      } catch {
        throw new Error("Iris source unavailable.");
      }
      if (!summary) throw new Error("Iris summary access denied.");
      return { content: [{ type: "text", text: JSON.stringify(summary) }], details: {}, structuredContent: summary };
    },
  });
}
