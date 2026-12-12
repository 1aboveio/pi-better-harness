import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import { Type } from "@earendil-works/pi-ai";
import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function install(pi: ExtensionAPI) {
  const owner = randomUUID();
  let service: ReturnType<typeof open> | undefined;
  async function open() {
    const [{ createReviewedDatasets }, { consoleExperimentSources }] = await Promise.all([
      import("../../lib/reviewed-datasets.mjs"), import("../../lib/console-experiment-sources.mjs"),
    ]);
    const curation = await createReviewedDatasets(getAgentDir());
    return { curation, sources:consoleExperimentSources(curation.agentDir, curation.scope) };
  }

  pi.on("session_shutdown", () => { void service?.then(({curation}) => curation.discovery.close(), () => {}); });
  pi.registerTool({
    name:"review_native_cases",
    label:"Review native cases",
    description:"Discover and curate native Pi evaluation cases in this workspace. Historical excerpts open only in the local review UI. Dataset writes require a separate operator confirmation.",
    promptGuidelines:[
      "Use review_native_cases for behavior discovery: start a local search and request status or a page. Inspect promising cases in the local UI and ask the user to review labels, cutoffs, intervention needs and splits. Call save only when the user asks to save the reviewed draft. Keep original logs and excerpts out of model requests.",
    ],
    parameters:Type.Object({
      operation:Type.Union([Type.Literal("start"), Type.Literal("status"), Type.Literal("page"), Type.Literal("cancel"),
        Type.Literal("inspect"), Type.Literal("datasets"), Type.Literal("review"), Type.Literal("save")]),
      input:Type.Object({}, {additionalProperties:true, description:
        "start: {definition:{behavior,requiredEvidence?,counterexamples?},filters?:{sessionId,issue,since,until,model,role},mode?,seed?:{reference,filters,label},budget?}. " +
        "status/cancel: {id}; page: {id,cursor?,size?,label?}; inspect: {reference,filters,replayEntryId?}. " +
        "review: {name,previous?,reviewer,cases:[{reference,filters,label:positive|control|unknown,intervention:required|optional|unnecessary|unknown,split:train|validation|holdout,taskGroup?,expected?,contains?,excludes?}]}. " +
        "save: {id returned by review}. datasets: {} lists existing version destinations."}),
    }),
    async execute(_id, {operation, input}, signal, _update, ctx) {
      // This extension is explicitly loaded by a local operator. The model cannot set the history directory or workspace.
      if (!ctx.hasUI) throw Error("Native case curation requires a local interactive Pi session.");
      signal?.throwIfAborted();
      const workspace = await realpath(ctx.cwd);
      const {curation, sources} = await (service ??= open());
      const {discovery} = curation;
      const args = input as Record<string, any>;
      const scoped = (filters = {}) => ({...filters, workspace});
      const authority = {workspace, owner:`${owner}:${ctx.sessionManager.getSessionId()}:${workspace}`};
      let result;
      switch (operation) {
        case "start": {
          const {seed, filters, ...search} = args;
          result = await discovery.start({...search, filters:scoped(filters), ...(seed && {seed:{...seed, filters:scoped(seed.filters)}})});
          break;
        }
        case "status": result = discovery.status(args.id); break;
        case "page": result = await discovery.page(args.id, args); break;
        case "cancel": result = discovery.cancel(args.id); break;
        case "inspect": {
          const {rows, ...metadata} = await discovery.inspect({ reference:args.reference, filters:scoped(args.filters), replayEntryId:args.replayEntryId });
          const view = rows.map(row => `${row.phase} | ${row.role} | ${row.id}\n${row.text}`).join("\n\n");
          await ctx.ui.editor("Native case evidence (local review)", view);
          result = metadata;
          break;
        }
        case "datasets": {
          result = (await curation.list()).filter(item => item.annotations.every(annotation => annotation.workspace === workspace))
            .map(({version, name, current}) => ({version, name, current}));
          break;
        }
        case "review": {
          const cases = Array.isArray(args.cases) ? args.cases.map(item => ({...item, filters:scoped(item.filters)})) : args.cases;
          result = await curation.review({...args, cases}, sources, authority);
          break;
        }
        case "save": {
          const draft = curation.pending(args.id, authority);
          const summary = [draft.name, `Reviewer: ${draft.reviewer}`, `Destination: ${draft.previous ?? "New dataset"}`,
            ...draft.rows.map(row => {
              const {source, window} = row.reference;
              return [ `${source.sessionId} / ${source.branchId}`, `Replay ${source.entryId} at ${source.cutoff}`,
                `Observed ${window.start} through ${window.end} | ${row.label} | intervention ${row.intervention}`,
                `${row.split} | task group ${row.taskGroup}`, row.expected, row.contains && `Must contain: ${row.contains}`,
                row.excludes && `Must exclude: ${row.excludes}` ].filter(Boolean).join("\n");
            })].join("\n\n");
          if (await ctx.ui.editor("Review the frozen dataset draft (edits are ignored)", summary) === undefined) {
            result = {saved:false}; break;
          }
          if (!await ctx.ui.confirm("Save reviewed dataset version?", `${draft.name} | ${draft.rows.length} cases`, {signal})) {
            result = {saved:false}; break;
          }
          signal?.throwIfAborted();
          const {version, name} = await curation.save({id:args.id, confirmed:true}, sources, authority);
          result = {saved:true, version, name};
          break;
        }
      }
      return {content:[{type:"text", text:JSON.stringify(result)}], details:result};
    },
  });
}
