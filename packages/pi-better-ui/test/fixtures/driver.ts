import { appendFileSync, readFileSync, watch } from "node:fs";
import { createHash } from "node:crypto";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { Server } from "node:net";
import { dirname, join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createAssistantMessageEventStream, getCurrentTools } from "@earendil-works/pi-ai";
import type { PiUiHandle } from "../../src/interaction.ts";
import { limits } from "../../src/jsx/limits.ts";

const scenario = process.env.UI_TEST_CASE;
const web = process.env.UI_WEB_TEST === "1";
const resultPage = scenario?.startsWith("page-");
const jsxPage = scenario?.startsWith("page-jsx");
const overlap = process.env.UI_TEST_ACTION_OVERLAP === "1";
const staleLabel = scenario === "page-stale-label";
const inspectFollowup = scenario === "page-followup-inspect";
const followup = scenario === "page-followup" || staleLabel || inspectFollowup;
const capacity = scenario === "page-capacity";
const generated = scenario === "page-generated" || scenario === "page-generated-question" || capacity;
const questionPage = scenario === "page-question" || scenario === "page-generated-question";
const capacityTable = () => ({ columns: Array.from({ length: 12 }, (_, i) => `Field ${i + 1}`),
  rows: Array.from({ length: 1800 }, (_, row) => Array.from({ length: 12 }, (_, col) => `Reading ${row}-${col}`)) });
const captured = generated && !capacity ? JSON.parse(readFileSync(new URL("./model-observatory.json", import.meta.url), "utf8")) : undefined;
if (captured && createHash("sha256").update(captured.arguments.jsx).digest("hex") !== captured.provenance.jsxSha256) {
  throw new Error("The captured observatory JSX does not match its recorded hash.");
}
const generatedActions = ["select", "answer", "explain", "update"];
const generatedView = (title: string) => `import { useState } from 'react';
export default function View({ data }) {
  const [clicks, count] = useState(0);
  return <section><h2>${title}</h2><p>{data.selectedRows ? 'Carried selection: ' + data.selectedRows.join(',') : 'Public readings'}</p>
    {data.rows.map(([year, value], row) => <button key={year} data-pi-row={row} onClick={() => count(clicks + 1)}>Select {year} ({value})</button>)}
    <output>Local clicks: {clicks}</output></section>;
}`;
const originalView = capacity ? {
  intent: "result-page", title: "Generated readings", jsx: generatedView("Initial readings"),
  publicTable: { columns: ["Year", "Count"], rows: [[2024, 12], [2025, 19]] },
} : captured?.arguments;
const trace = process.env.UI_TEST_TRACE!;
const marker = "中段_81X";
const source = scenario === "issues" ? "mcp__issues__list" : "mcp__catalog__list";
const log = (kind: string, data = {}) => appendFileSync(trace, JSON.stringify({ kind, ...data }) + "\n");
const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const columns = (...fields: string[]) => fields.map(field => ({ field, label: field[0].toUpperCase() + field.slice(1) }));

export default function (pi: ExtensionAPI) {
  let requests = 0;
  let turns = 0;
  let boundRef: string | undefined;
  let previousRef: string | undefined;
  let viewHandle: PiUiHandle | undefined;
  if (jsxPage || generated) {
    const threads = createRequire(import.meta.url)("node:worker_threads") as typeof import("node:worker_threads");
    const Worker = threads.Worker;
    threads.Worker = new Proxy(Worker, {
      construct(target, args, newTarget) {
        const [file, options] = args;
        if (file instanceof URL && file.pathname.endsWith("/runtime/compiler.mjs")) {
          log("jsx-compiler-start", { bytes: Buffer.byteLength(options.workerData) });
        }
        return Reflect.construct(target, args, newTarget);
      },
    });
    syncBuiltinESMExports();
    pi.on("session_shutdown", () => {
      threads.Worker = Worker;
      syncBuiltinESMExports();
    });
  }
  if (resultPage) {
    const listen = Server.prototype.listen;
    Server.prototype.listen = function (...args: unknown[]) {
      if ((args[0] as { host?: string })?.host === "127.0.0.1") log("listen");
      return Reflect.apply(listen, this, args);
    };
    pi.on("session_start", (_event, ctx) => {
      if (!ctx.hasUI) return;
      ctx.ui.setWidget = new Proxy(ctx.ui.setWidget, {
        apply(target, receiver, args) {
          if (args[0] === "pi-better-ui:result-link" && args[1] !== undefined) log("result-link-widget");
          return Reflect.apply(target, receiver, args);
        },
      });
    });
    pi.registerCommand("fixture-revoke", {
      description: "Revoke fixture browser results",
      async handler(_args, ctx) {
        pi.events.emit("pi-ui/1:invalidate", undefined);
        ctx.ui.notify("FIXTURE_REVOKED", "info");
      },
    });
    pi.registerCommand("fixture-revoke-unknown", {
      description: "Report an unscoped fixture authority change",
      async handler(_args, ctx) {
        pi.events.emit("pi-ui/result:invalidate", { resultId: "unknown" });
        ctx.ui.notify("FIXTURE_REVOKED", "info");
      },
    });
    pi.on("agent_settled", (_event, ctx) => {
      if (questionPage) ctx.ui.notify("FIXTURE_QUESTION_SETTLED", "info");
      if (overlap && turns === 2) ctx.ui.notify("FIXTURE_OVERLAP_SETTLED", "info");
      if (generated || followup || ["page-tabs", "page-actions", "page-question"].includes(scenario!)) return;
      if (turns > 1 || scenario?.startsWith("page-opt-out-") || scenario?.startsWith("page-text-") ||
          ["page-ordinary", "page-invalid", "page-fail", "page-abort", "page-quiet", "page-pasted-skill",
            "page-jsx-ordinary", "page-jsx-unbound", "page-jsx-invalid-fallback"].includes(scenario!)) ctx.shutdown();
    });
    if (generated || followup || ["page-tabs", "page-actions", "page-question"].includes(scenario!)) {
      pi.registerCommand("fixture-exit", { description: "End the result fixture", async handler(_args, ctx) { ctx.shutdown(); } });
    }
    if (generated || scenario === "page-tabs" || followup) {
      pi.registerCommand("fixture-revoke-result", {
        description: "Revoke one fixture result",
        async handler(args, ctx) {
          pi.events.emit("pi-ui/result:invalidate", { resultId: args });
          ctx.ui.notify("FIXTURE_SCOPED_REVOKED", "info");
        },
      });
      if (followup) {
        pi.on("agent_settled", (_event, ctx) => ctx.ui.notify(`FIXTURE_READY_${turns}`, "info"));
        pi.on("input", (event, ctx) => {
          if (event.text === "fixture-draft") {
            ctx.ui.setEditorText("/ui-ask current What is in this selection?");
            ctx.ui.notify("FIXTURE_DRAFT", "info");
            return { action: "handled" as const };
          }
        });
      }
      pi.on("session_start", (event, ctx) => {
        if (event.reason === "new") ctx.ui.notify("FIXTURE_NEW_SESSION", "info");
      });
      pi.events.on("pi-ui/result:selection", value => {
        const selection = value as { label: string; rows: number[]; target: { selectionVersion: number } };
        log("selection", { label: selection.label, rows: selection.rows, version: selection.target.selectionVersion });
      });
    }
  }
  pi.events.on("pi-ui/1:register", value => {
    const { handle } = value as { handle: PiUiHandle };
    if (viewHandle === handle) return;
    viewHandle = handle;
    if (scenario === "claim-revoked") {
      handle.subscribe(availability => {
        if (availability?.status === "claimed") pi.events.emit("pi-ui/1:invalidate", undefined);
        if (availability?.status === "available") {
          const claim = handle.claim(availability.view, "fixture-presenter");
          log("claim", { accepted: claim.ok, disclosed: "present" in claim });
        }
      });
    }
  });
  pi.on("session_start", (event, ctx) => {
    pi.events.emit("pi-ui/1:discover", undefined);
    if (scenario === "capabilities") log("menu", { names: pi.getCommands().map(command => command.name) });
    if (scenario !== "session") return;
    log("session", { reason: event.reason, id: ctx.sessionManager.getSessionId() });
    if (event.reason === "new") {
      // The test deliberately carries the stale reference across Pi's runtime replacement.
      previousRef = readFileSync(trace, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line))
        .find(entry => entry.kind === "binding")?.ref;
      ctx.ui.notify("NEW_SESSION", "info");
    }
  });
  if (web && process.env.UI_WEB_REFRESH) {
    const path = process.env.UI_WEB_REFRESH;
    let watcher: ReturnType<typeof watch> | undefined;
    pi.on("session_start", (_event, ctx) => {
      watcher = watch(path, { persistent: false }, () => {
        const command = readFileSync(path, "utf8");
        if (command === "refresh") pi.setSessionName("Fixture conversation updated");
        if (command === "quit") ctx.shutdown();
      });
    });
    pi.on("session_shutdown", () => watcher?.close());
  }
  if (scenario === "branch") {
    pi.registerCommand("redirect-fixture", {
      description: "Move to the initial user message for the isolation check",
      async handler(_args, ctx) {
        const target = ctx.sessionManager.getBranch().find(entry => entry.type === "message" && entry.message.role === "user");
        if (!target) throw new Error("Missing first user entry");
        const result = await ctx.navigateTree(target.id);
        if (result.cancelled) throw new Error("Tree navigation was cancelled");
        ctx.ui.notify("BRANCH_CHANGED", "info");
      },
    });
  }
  pi.on("tool_call", (event, ctx) => {
    if (scenario === "deny" && event.toolName === source) return { block: true, reason: "Synthetic permission denied" };
    if (event.toolName === "ui_render" || event.toolName === "ui_capabilities") {
      log("declaration", { id: event.toolCallId, input: event.input });
      if ((web || scenario === "cancel" || (scenario === "reuse" && requests === 2)) && ctx.hasUI) ctx.ui.setEditorText("DRAFT_IN_PROGRESS");
      if (scenario === "revoked") pi.events.emit("pi-ui/1:invalidate", undefined);
    }
  });
  pi.on("tool_execution_start", event => {
    if ((scenario === "concurrent" || scenario === "late") && event.toolName === source) {
      log("source-start", { id: event.toolCallId, parent: event.parentToolCallId });
    }
  });
  pi.on("tool_result", event => {
    if (scenario === "redact" && event.toolName === source) return { content: [{ type: "text", text: "Withheld" }] };
    if (scenario === "late" && event.toolName === source) {
      log("invalidate", { pending: event.toolCallId });
      pi.events.emit("pi-ui/1:invalidate", undefined);
    }
  });
  pi.on("tool_execution_end", (event, ctx) => {
    const text = event.result.content.map(item => item.type === "text" ? item.text : "").join("");
    if (event.toolName === "ui_bind" && !event.isError) {
      previousRef = boundRef;
      boundRef = text;
      log("binding", { ref: boundRef });
    }
    if (event.toolName.startsWith("mcp__")) {
      const path = (event.result.details as { fullOutputPath?: string })?.fullOutputPath;
      log("capture", { id: event.toolCallId, error: event.isError, markerText: text.includes(marker), markerStructured: JSON.stringify(event.result.structuredContent ?? null).includes(marker),
        markerTemp: path ? readFileSync(path, "utf8").includes(marker) : false });
    }
    if (event.toolName === "ui_render" || event.toolName === "ui_capabilities") log("render", { id: event.toolCallId, text, draft: ctx.ui.getEditorText(), closed: !viewHandle?.current() });
    if (scenario === "page-abort" && event.toolName === "ui_render") ctx.abort();
  });
  pi.on("agent_end", (event, ctx) => {
    log("turn", { number: ++turns, requests, draft: ctx.ui.getEditorText() });
    if (resultPage) return;
    const last = event.messages.at(-1);
    if (scenario?.startsWith("live") && last?.role === "assistant" && last.stopReason === "error") {
      log("provider-error", { message: (last.errorMessage ?? "Unknown provider error").replaceAll(process.env.OPENAI_API_KEY ?? "<unset>", "[redacted]").slice(0, 250) });
      ctx.shutdown();
      return;
    }
    const waitsForInput = ((scenario === "reuse" || scenario === "live") && turns < 3) ||
      ((scenario === "branch" || scenario === "refresh" || (scenario === "session" && boundRef)) && turns === 1);
    if (waitsForInput) ctx.ui.notify(`READY_${turns}`, "info");
    else if (ctx.mode === "tui" && !web) ctx.shutdown();
  });

  if (scenario?.startsWith("live")) {
    pi.on("context_with_system", event => {
      const encoded = JSON.stringify(event.messages);
      const system = createHash("sha256").update(JSON.stringify(event.messages[0])).digest("hex");
      log("request", { number: ++requests, marker: encoded.includes(marker), padding: encoded.includes("z".repeat(100)),
        actions: event.messages.filter(message => message.role === "toolResult" && message.toolName === "ui_render" &&
          message.content.some(block => block.type === "text" && block.text.includes('"action":"continue"'))).length, system });
    });
    return;
  }

  // The provider is deterministic. Pi still executes the installed extension, Codemode and MCP.
  let firstPrompt: string | undefined;
  pi.registerProvider("synthetic-ui", {
    api: "synthetic-ui-api", apiKey: "fixture", baseUrl: "http://127.0.0.1",
    models: [{ id: "fixture", name: "Fixture", reasoning: false, input: ["text"], cost: zero, contextWindow: 128000, maxTokens: 4096 }],
    streamSimple(model, context) {
      const stream = createAssistantMessageEventStream();
      const encoded = JSON.stringify(context.messages);
      const leading = context.messages[0];
      // Compare provider-visible fields independently of property order and transcript timestamps.
      const system = JSON.stringify(inspectFollowup && leading?.role === "system"
        ? [leading.content, leading.sections, leading.toolsAdded, leading.toolsRemoved] : leading);
      firstPrompt ??= system;
      const results = context.messages.filter(message => message.role === "toolResult");
      const resultText = results.map(message => message.content.map(block => block.type === "text" ? block.text : "").join("")).join("\n");
      const user = context.messages.find(message => message.role === "user");
      const prompt = typeof user?.content === "string" ? user.content :
        user?.content.map(block => block.type === "text" ? block.text : "").join("");
      const skill = prompt?.match(/^<skill name="ui-gen" [^>]+>\n[\s\S]+?\n<\/skill>\n\n([\s\S]+)$/);
      const lastUser = context.messages.filter(message => message.role === "user").at(-1);
      const [lastPrompt, ...summaries] = typeof lastUser?.content === "string" ? [lastUser.content] :
        lastUser?.content.flatMap(block => block.type === "text" ? [block.text] : []) ?? [];
      const frozen = scenario === "page-actions" && lastPrompt?.startsWith("What do the visible rows show?\nExplain only") ?
        JSON.parse(lastPrompt.split("\n").at(-1)!) : undefined;
      const tools = scenario === "page-actions" && [...new Set(context.messages.flatMap(message =>
        message.role === "system" ? (message.toolsAdded ?? []).map(tool => tool.name) : []))];
      log("request", { number: ++requests, marker: encoded.includes(marker), padding: encoded.includes("z".repeat(100)),
        actions: resultText.split('"action":"continue"').length - 1, stablePrefix: system === firstPrompt,
        skill: !!skill, question: skill?.[1], ...(resultPage ? { resultCredential: /#[a-f0-9-]{36}\.[A-Za-z0-9_-]{43}/.test(encoded) } : {}),
        ...(scenario === "page-actions" ? { tools, ...(overlap && requests > 2 ? {
          lastPrompt, summaries, activeTools: getCurrentTools(context.messages).map(tool => tool.name),
        } : {}) } : {}) });
      if (followup) {
        log("followup-request", { prompt: lastPrompt, summaries,
          entireRequestSummaryCount: encoded.split("Public result selection for this question.").length - 1 });
      }
      const call = (name: string, args: Record<string, unknown>) => ({ type: "toolCall", id: `ui-test-${requests}-${name}`, name, arguments: args });
      const reopeningPrevious = (scenario === "refresh" && requests === 4) || (scenario === "session" && !boundRef && previousRef);
      const visibleRefs = resultText.match(/[a-f0-9]{8}-[a-f0-9-]{27}/g) ?? [];
      const currentRef = scenario === "refresh" ? visibleRefs.at(-1) : visibleRefs[0];
      const ref = (reopeningPrevious ? previousRef : currentRef ??
        ((scenario === "parentfail" || scenario === "branch") ? boundRef : undefined)) ?? "missing";
      let content;
      let replyGate = false;
      if (questionPage && requests > 1) {
        const result = results.at(-1);
        const selection = JSON.parse(resultText);
        const rows = generated ? originalView.publicTable.rows : [["North", 12], ["South", 19], ["West <img src=x>", 15]];
        const row = rows[selection.ids?.[0]];
        log("resumed-question", { request: requests, selection, toolCallId: result?.toolCallId, original: skill?.[1],
          userMessages: context.messages.filter(message => message.role === "user").length });
        content = [{ type: "text", text: `Continuing the original task with ${row?.[0]} (${row?.[1]}).` }];
      } else if (generated) {
        const text = lastPrompt ?? "";
        const update = [text, ...summaries].find(part => part.startsWith("The user explicitly requests an in-place update"));
        const precedingTool = context.messages.at(-1)?.role === "toolResult";
        if (scenario === "page-generated-question") {
          content = [call("ui_render", { ...originalView, actions: generatedActions, publicQuestion: "Which year should Pi use?" })];
        } else if (update) {
          const { instruction, summary } = JSON.parse(update.split("\n").at(-1)!);
          const byYear = instruction === "按年份比较".repeat(80);
          const title = byYear ? "By year" : "Revised readings";
          const oversized = instruction === "Change with oversized JSX";
          log("generated-update", { instruction, summary, precedingTool });
          replyGate = !precedingTool && byYear;
          content = precedingTool ? [{ type: "text", text: oversized
            ? "The oversized update leaves the public readings at 12 and 19."
            : "The public readings remain 12 and 19." }] :
            [call("ui_render", { intent: "result-page", title, actions: instruction.includes("clear") ? ["update"] : generatedActions,
              ...(oversized ? { publicTable: originalView.publicTable } : {}),
              jsx: oversized ? generatedView(title).padEnd(limits.sourceBytes + 1) :
                instruction.includes("startup") ? "export default function Broken() { throw new Error('fixture startup'); }" :
                instruction.includes("compile") ? 'import x from "other"; export default () => <p>{x}</p>;' : generatedView(title) })];
        } else if (capacity && turns === 1) {
          content = precedingTool ? [{ type: "text", text: "The public station table has 1,800 readings." }] :
            [call("ui_render", { intent: "result-page", title: "Public station table", publicTable: capacityTable() })];
        } else if (text.startsWith("What do the visible rows show?\n")) {
          const { rows } = JSON.parse(text.split("\n").at(-1)!);
          log("generated-explanation", { request: requests, rows });
          replyGate = true;
          content = [{ type: "text", text: `Selected year is ${rows[0][0]}.` }];
        } else if (summaries.length === 1) {
          const [summary] = JSON.parse(summaries[0].split("\n").at(-1)!);
          content = [{ type: "text", text: `Pi sees ${summary.tab}: ${summary.sample[0][0]}.` }];
        } else {
          content = precedingTool ? [{ type: "text", text: "Public fixture: 2024 has 12 and 2025 has 19." }] :
            [call("ui_render", { ...originalView, actions: generatedActions })];
        }
      } else if (jsxPage) {
        const asciiOverflow = scenario === "page-jsx-ascii-limit" || scenario === "page-jsx-invalid-fallback";
        const calculator = () => readFileSync(new URL("./local-calculator.jsx", import.meta.url), "utf8");
        const jsx = scenario === "page-jsx-invalid" ? 'import thing from "other"; export default () => <p>{thing}</p>;' :
          asciiOverflow ? "export default () => <p/>".padEnd(limits.sourceBytes + 1) :
          scenario === "page-jsx-at-limit" ? calculator().padEnd(limits.sourceBytes) :
          scenario === "page-jsx-limit" ? "/* " + "点".repeat(25_000) + " */ export default () => <p>Hello</p>;" :
          scenario === "page-jsx-dynamic" ? 'export default () => <button onClick={() => import("react")}>Load</button>;' :
          scenario === "page-jsx-dom" ? 'export default () => <p>{[typeof fetch, typeof document, typeof localStorage, typeof process].join(",")}</p>;' :
          scenario === "page-jsx-stall" ? 'export default () => <button onClick={() => { while (true) {} }}>Stall</button>;' :
          calculator();
        const publicTable = asciiOverflow
          ? { columns: ["Guests"], rows: scenario === "page-jsx-invalid-fallback" ? [[4, 80]] : [[4]] }
          : { columns: ["Guests", "Grams per guest"], rows: [[4, 80]] };
        content = requests === 1 ? [call("ui_render", { title: asciiOverflow ? "Fallback" : "Purchase amount", jsx,
          ...(scenario === "page-jsx-ordinary" ? {} : { intent: "result-page" }),
          publicTable, actions: ["reset"],
          ...(scenario === "page-jsx" ? { ref: null, path: null, key: null, columns: null, details: null, fields: null, includeKeys: null, publicQuestion: null } : {}),
          ...(scenario === "page-jsx-unbound" ? { ref: "untrusted" } : {}),
        })] : [{ type: "text", text: requests === 2 ? "Four guests need 320 g at 80 g per guest." : "Next question answered." }];
      } else if (resultPage) {
        const rows = [["North", 12], ["South", 19], ["West <img src=x>", 15]];
        if (scenario === "page-actions" && frozen) {
          log("explanation", { turn: requests, rows: frozen.rows, tools,
            prior: encoded.includes("South is highest with 19. North has 12") });
          content = [{ type: "text", text: `Reading for ${frozen.rows[0][0]} is ${frozen.rows[0][1]}.` }];
        } else if (scenario === "page-question" && requests === 1) {
          content = [call("ui_render", { intent: "result-page", title: "Public readings", publicQuestion: "Which station should Pi use?",
            publicTable: { columns: ["Station", "Count"], rows } })];
        } else if (overlap && requests > 2) {
          content = [{ type: "text", text: `Terminal reply for: ${lastPrompt}.` }];
        } else if (inspectFollowup && turns === 2) {
          const last = context.messages.at(-1);
          if (last?.role === "toolResult" && last.toolName === "ui_result_context") {
            const result = last.content.find(block => block.type === "text");
            const summary = result && JSON.parse(result.text.split("\n").at(-1)!);
            log("inspect-result", { summary });
            content = [{ type: "text", text: "Follow-up answered." }];
          } else {
            content = [call("ui_result_context", { mode: "inspect" })];
          }
        } else if (followup && turns >= 2) {
          content = [{ type: "text", text: "Follow-up answered." }];
        } else if (staleLabel) {
          const title = turns === 0 ? "Original" : "Replacement";
          content = requests % 2 === 1 ? [call("ui_render", { intent: "result-page", title, publicTable: { columns: ["Value"], rows: [[title]] } })] :
            [{ type: "text", text: `${title} is ready.` }];
        } else if (scenario === "page-tabs" || followup) {
          const second = turns === 1;
          const failed = turns === 2;
          content = requests % 2 === 1 ? [call("ui_render", { intent: "result-page", title: second ? "Public temperatures" : "Public readings", publicTable: {
            columns: ["Station", "Count"], rows: failed ? [[12]] : second ? [["Oslo", 6], ["Lima", 24]] : rows,
          } })] : [{ type: "text", text: failed ? "Invalid fixture table answered." : second ? "Lima is highest with 24." : "South is highest with 19." }];
        } else {
          // These scenarios supply tool inputs to test host admission. Live provider tests cover semantic choices.
          const naked = scenario?.startsWith("page-text-") || scenario?.startsWith("page-opt-out-") ||
            scenario === "page-ordinary" || scenario === "page-pasted-skill";
          content = requests === 1 ? [call("ui_render", { ...(naked ? {} : { intent: "result-page" }), title: "Public readings", publicTable: {
            columns: ["Station", "Count"], rows: scenario === "page-invalid" ? [[12]] : rows,
          } })] : [{ type: "text", text: requests === 2 ? "South is highest with 19. North has 12 and West has 15." : "Next question answered." }];
        }
      } else if (scenario === "capabilities" && requests === 1) {
        content = [call("codemode", { code: 'return await describeNamespace("mcp__catalog")' })];
      } else if (requests === 2 && (scenario === "capabilities" || scenario?.startsWith("catalog-"))) {
        const block = results.at(-1)?.content.at(-1);
        if (block?.type !== "text" || results.at(-1)?.isError) throw new Error("Catalog discovery failed");
        const result = JSON.parse(block.text);
        if (scenario === "capabilities") {
          if (!result.tools?.length) throw new Error("No tools discovered");
          content = [call("ui_capabilities", { namespace: result.name, groups: [{ label: "Data", tools: result.tools }], catalogStatus: "not_read" })];
        } else {
          const catalogStatus = result.count === 0 ? "empty" : result.error;
          content = [call("ui_capabilities", { namespace: "mcp__catalog", groups: [], catalogStatus })];
        }
      } else if ((requests === 1 && scenario !== "resume" && !reopeningPrevious) || (scenario === "refresh" && requests === 3)) {
        const read = `tools.${source}({})`;
        const result = scenario === "concurrent" ? `(await Promise.all([${read}, ${read}]))[0]` : `await ${read}`;
        const code = `const { ref } = await tools.ui_bind({name: '${source}'}); const value = ${result};
          ${scenario === "ambiguous" ? `await tools.${source}({});` : ""}
          ${scenario === "parentfail" ? "throw Error('Synthetic parent failure after read');" : ""}
          if (value.isError) return {ref, error: value.content.some(block => block.text?.includes('insufficient_capability')) ? 'denied' : 'unavailable'};
          const data = value.structuredContent ?? JSON.parse(value.content[0].text);
          const path = Object.keys(data)[0]; return {ref, path, count: data[path].length, fields: Object.keys(data[path][0] ?? {})}`;
        content = [call("codemode", { code })];
      } else if ((requests === 1 && (scenario === "resume" || reopeningPrevious)) ||
          (requests === 2 && !(scenario === "session" && !boundRef)) ||
          ((scenario === "reuse" || scenario === "branch") && requests === 3) ||
          (scenario === "refresh" && (requests === 4 || requests === 5))) {
        const fees = scenario === "reuse" && requests === 3;
        const input = scenario === "issues" ? { ref, title: "Browse issues", path: ["nodes"], key: "number", columns: columns("title", "state") } :
          { ref, title: fees ? "Compare fee sources" : "Browse catalog", path: ["items"], key: "id", fields: "fields",
            columns: fees ? columns("name", "unit", "basis", "date") : columns("name", "question"),
            details: ["description", "capabilities"], ...(fees ? { includeKeys: ["d7", "d8"] } : {}) };
        content = [call("ui_render", input)];
        if (scenario === "mixed") content.push(call("codemode", { code: "return 'Other tool ran'" }));
      } else {
        content = [{ type: "text", text: (scenario === "print" || scenario === "resume") ? resultText.split("\n").slice(1).join("\n") : "Follow-up received" }];
      }
      const message = { role: "assistant", content: [], api: model.api, model: model.id, provider: model.provider,
        timestamp: Date.now(), stopReason: "pending", usage: { ...zero, totalTokens: 0, cost: { ...zero, total: 0 } } } as any;
      const respond = () => {
        stream.push({ type: "start", partial: message });
        for (const block of content) {
          const contentIndex = message.content.length;
          message.content.push(block);
          const kind = block.type === "toolCall" ? "toolcall" : "text";
          stream.push({ type: `${kind}_start`, contentIndex, partial: message } as any);
          stream.push({ type: `${kind}_end`, contentIndex, partial: message, toolCall: block, content: (block as any).text } as any);
        }
        message.stopReason = content[0].type === "toolCall" ? "toolUse" : scenario === "page-fail" ? "length" : "stop";
        stream.push({ type: "done", reason: message.stopReason, message });
        stream.end();
      };
      if (replyGate || scenario === "page-actions" && process.env.UI_TEST_ACTION_GATE === "1" &&
          (overlap ? requests === 3 || (requests === 5 && !frozen) : !!frozen)) {
        const directory = dirname(trace);
        const name = `release-${requests}`;
        const watcher = watch(directory, (_kind, file) => {
          if (file !== name) return;
          watcher.close();
          clearTimeout(deadline);
          respond();
        });
        const deadline = setTimeout(() => { watcher.close(); respond(); }, 12_000);
        try { readFileSync(join(directory, name)); watcher.close(); clearTimeout(deadline); queueMicrotask(respond); } catch { /* Wait for the browser. */ }
      } else queueMicrotask(respond);
      return stream;
    },
  });
}
