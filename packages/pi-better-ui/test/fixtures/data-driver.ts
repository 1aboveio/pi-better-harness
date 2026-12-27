import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import type { LinkedPage, LinkedQuery } from "../../src/linked-result.ts";

export default async function (pi: ExtensionAPI) {
  const pkg = process.env.UI_DATA_PACKAGE;
  const { publishControlledResult } = await import(`${pkg}/src/result-data.ts`) as typeof import("../../src/result-data.ts");
  const { linkedResult } = await import(`${pkg}/src/linked-result.ts`) as typeof import("../../src/linked-result.ts");
  const { createIrisSource } = await import(`${pkg}/src/iris-source.ts`) as typeof import("../../src/iris-source.ts");
  const { irisResult } = await import(`${pkg}/src/iris-result.ts`) as typeof import("../../src/iris-result.ts");
  const log = (kind: string, details = {}) => appendFileSync(process.env.UI_TEST_TRACE!, JSON.stringify({ kind, ...details }) + "\n");
  const workspace = process.cwd();
  const grants = ["sample", "summary"].map(permission => ({ subject: randomUUID(), workspace, permission: permission as "sample" | "summary" }));
  const keys = grants.map(() => `iris-test-credential-${randomUUID()}`);
  let account = 0;
  let revoked = false;
  let approvals = 0;
  const iris = createIrisSource({ path: process.env.UI_IRIS_CSV ?? "unused", authenticate: key => revoked && key === keys[0] ? undefined : grants[keys.indexOf(key)] });
  const irisProbe: typeof iris = { ...iris, bindTarget(...args) {
    const target = iris.bindTarget(...args);
    return { ...target, async read(...args) {
      log("sample-read");
      const staged = await target.read(...args);
      if (staged) {
        log("sample-staged");
        if (existsSync(process.env.UI_DATA_CASE_FILE!)) {
          revoked = true;
          pi.events.emit("pi-ui/result:invalidate", undefined);
        }
      }
      return staged;
    } };
  } };
  const irisCase = process.env.UI_TEST_CASE === "page-data-iris";
  const authority = { source: "local-issues", workspace, scope: "release-test" };

  pi.registerProvider("data-proof", {
    baseUrl: "http://127.0.0.1:1", apiKey: "fixture", api: "openai-completions",
    models: [{ id: "proof", name: "Proof", reasoning: false, input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 16000, maxTokens: 1024 }],
    streamSimple(model, context) {
      let irisSelection: boolean | undefined;
      if (irisCase) {
        const message = context.messages.filter(message => message.role === "user").at(-1);
        const blocks = typeof message?.content === "string" ? [] : message?.content ?? [];
        const summary = blocks.find(block => block.type === "text" && block.text.startsWith("Public result selection for this question."));
        const selection = summary?.type === "text" ? JSON.parse(summary.text.split("\n")[1]) : [];
        irisSelection = selection.length === 1 && selection[0].tab === "R1.1" && selection[0].title === "Iris summary" &&
          selection[0].selectedRows === 1 && selection[0].totalRows === 3 &&
          JSON.stringify(selection[0].columns) === '["Species","Count"]' &&
          JSON.stringify(selection[0].sample) === '[["versicolor","50"]]';
      }
      log("model", { restricted: /iris-(sample|test-credential)-/.test(JSON.stringify(context)),
        irisSelection });
      const stream = createAssistantMessageEventStream();
      const tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
      stream.end({ role: "assistant", content: [{ type: "text", text: "Fixture model ready." }], api: model.api, provider: model.provider,
        model: model.id, usage: { ...tokens, totalTokens: 0, cost: { ...tokens, total: 0 } }, stopReason: "stop", timestamp: Date.now() });
      return stream;
    },
  });
  pi.on("agent_settled", (_event, ctx) => ctx.ui.notify("DATA_FIXTURE_READY", "info"));
  pi.on("ui_prompt_end", (_event, ctx) => {
    log("prompt-end");
    ctx.ui.setStatus("data-fixture", `DATA_APPROVAL_ENDED_${++approvals}`);
  });
  pi.registerCommand("fixture-data", {
    description: "Open the registered data scope",
    async handler(_args, ctx) {
      const session = ctx.sessionManager.getSessionId();
      if (irisCase) {
        log("summary-read");
        const prepared = await irisResult(irisProbe, ctx.cwd, session, () => keys[account]);
        if (!prepared) throw new Error("Iris result unavailable.");
        const { total, counts } = prepared.summary;
        ctx.ui.setStatus("iris-summary", `${total} Iris records. Setosa ${counts.setosa}, versicolor ${counts.versicolor}, virginica ${counts.virginica}.`);
        await publishControlledResult(pi, ctx, prepared.result);
      } else {
        const grant = { ...authority, subject: "local-reader", permission: "read" as const, revision: "1" };
        const result = linkedResult({ authority, grant: () => revoked ? undefined : grant,
          async read<Q extends LinkedQuery>(allowed: typeof grant, query: Q, cursor: string | null, signal: AbortSignal): Promise<LinkedPage<Q>> {
            if (allowed.subject !== grant.subject || allowed.workspace !== workspace || allowed.scope !== authority.scope || revoked) throw new Error("Denied");
            const source = JSON.parse(await readFile(process.env.UI_DATA_CASE_FILE!, { encoding: "utf8", signal }));
            log("read", { query, cursor, version: source.version });
            if (query === source.fail) throw new Error("Fixture partial read failed");
            const page = source[query][cursor === null ? 0 : Number(cursor)];
            return { version: page.version ?? source.version, rows: page.rows, next: page.next, complete: page.next === null };
          },
        }, session);
        if (!result) throw new Error("Linked result unavailable.");
        await publishControlledResult(pi, ctx, result);
      }
    },
  });
  pi.registerCommand("fixture-data-revoke", {
    description: "Withdraw the active fixture authority",
    async handler(_args, ctx) {
      revoked = true;
      account = 1;
      pi.events.emit("pi-ui/result:invalidate", undefined);
      ctx.ui.notify("DATA_REVOKED", "info");
    },
  });
  pi.registerCommand("fixture-data-exit", { description: "End the fixture", async handler(_args, ctx) { ctx.shutdown(); } });
}
