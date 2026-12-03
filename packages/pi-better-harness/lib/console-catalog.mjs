import { register } from "tsx/esm/api";

register();
const { createCatalogHostAdapter } = await import("pi-better-subagents/catalog-host-admission.ts");
const { openSharedCatalog } = await import("pi-better-subagents/shared-catalog.ts");
const { inspectCatalog } = await import("pi-better-subagents/catalog-resolver.ts");

const { catalogModelChoices } = await import("pi-better-subagents/catalog-editor.ts");
const { EFFORT_LEVELS } = await import("pi-better-subagents/catalog-schema.ts");

async function withPersonalCatalog(dir, run) {
  const host = createCatalogHostAdapter();
  host.noteCatalogHostContext({cwd:dir,isProjectTrusted:()=>false},()=>({}));
  let catalog;
  try {
    catalog = await openSharedCatalog(dir, dir, "web-console", false, undefined, host.catalogHostAuthority, true);
    return await run(catalog);
  } finally { catalog?.close(); host.closeCatalogHost(); }
}

function catalogRows(snapshot) {
  return [...snapshot.roles.values(), ...snapshot.agents.values()].map(entry => ({
    ...inspectCatalog(snapshot, entry.id), name: entry.id, source: entry.kind === "role" ? "Roles" : "Named Agents",
    savedSettings: snapshot.savedSettings?.[entry.id], preferenceSources: snapshot.preferenceSources?.[entry.id]
  }));
}

export function personalCatalog(dir) {
  return withPersonalCatalog(dir, async catalog => catalogRows(await catalog.get()));
}

function modelChoices(ctx) {
  return catalogModelChoices({
    scoped: Array.isArray(ctx.scopedModels) ? ctx.scopedModels : [],
    available: ctx.modelRegistry?.getAvailable().map(model => model.provider + "/" + model.id) ?? []
  }).values;
}

export async function personalCatalogEditor(dir, ctx) {
  try {
    return await withPersonalCatalog(dir, async catalog => {
      const snapshot = await catalog.get();
      return { dir, rows: catalogRows(snapshot),
        editor: { revision: snapshot.revision, models: modelChoices(ctx), efforts: EFFORT_LEVELS } };
    });
  } catch (error) {
    const { consoleDaemon } = await import("./console-daemon.mjs");
    if ((await consoleDaemon(dir, {action:"console_status"})).status === "Stopped") return {dir, rows:[], needsServer:true};
    throw error;
  }
}

export function savePersonalDefaults(dir, ctx, {id, revision, preferences}) {
  if (!preferences || typeof preferences !== "object" || Array.isArray(preferences) || !Object.keys(preferences).length)
    throw Error("Choose a model or reasoning effort to save.");
  for (const [key, value] of Object.entries(preferences)) {
    const choices = key === "model" ? modelChoices(ctx) : key === "effort" ? EFFORT_LEVELS : undefined;
    if (!choices || (value !== null && !choices.includes(value))) throw Error("Invalid personal catalog preference.");
  }
  return withPersonalCatalog(dir, async catalog => {
    const result = await catalog.edit({action:"preferences", catalogId:id, expectedRevision:revision, preferences});
    if (!result.ok) throw Error(result.diagnostics.map(d => d.message).join(" "));
    return result.path;
  });
}
