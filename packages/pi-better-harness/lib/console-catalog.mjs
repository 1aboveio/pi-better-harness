import { register } from "tsx/esm/api";
import { join } from "node:path";

register();
const { createCatalogHostAdapter } = await import("pi-better-subagents/catalog-host-admission.ts");
const { openSharedCatalog } = await import("pi-better-subagents/shared-catalog.ts");
const { inspectCatalog } = await import("pi-better-subagents/catalog-resolver.ts");

const { catalogModelChoices } = await import("pi-better-subagents/catalog-editor.ts");
const { EFFORT_LEVELS, kindForId, serializeDefinition } = await import("pi-better-subagents/catalog-schema.ts");
const { ModelRuntime } = await import("@earendil-works/pi-coding-agent");
const supervisorId = "role.supervisor";

async function withPersonalCatalog(dir, run) {
  const host = createCatalogHostAdapter();
  host.noteCatalogHostContext({cwd:dir,isProjectTrusted:()=>false},()=>({}));
  let catalog;
  try {
    catalog = await openSharedCatalog(dir, dir, "web-console", false, undefined, host.catalogHostAuthority, true);
    return await run(catalog);
  } finally { catalog?.close(); host.closeCatalogHost(); }
}

function catalogRow(snapshot, entry) {
  return {
    ...inspectCatalog(snapshot, entry.id), name: entry.id, source: entry.kind === "role" ? "Roles" : "Named Agents",
    savedSettings: snapshot.savedSettings?.[entry.id], preferenceSources: snapshot.preferenceSources?.[entry.id]
  };
}

function catalogRows(snapshot) {
  return [...snapshot.roles.values(), ...snapshot.agents.values()].map(entry => catalogRow(snapshot, entry));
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

async function personalRegistryModels(dir) {
  const runtime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: join(dir, "models.json"),
    allowModelNetwork: false });
  const available = runtime.getAvailableSnapshot().map(model => model.provider + "/" + model.id);
  return catalogModelChoices({ scoped: [], available }).values;
}

export function readRoleDefaults(dir) {
  return withPersonalCatalog(dir, async catalog => {
    const snapshot = await catalog.get();
    const models = await personalRegistryModels(dir);
    return { roles: [...snapshot.roles.values()].map(entry => catalogRow(snapshot, entry)),
      editor: { revision: snapshot.revision, models } };
  });
}

export async function saveRoleDefaults(dir, args) {
  const { id, revision, preferences } = args ?? {};
  if (typeof id !== "string" || kindForId(id) !== "role" || typeof revision !== "string" || !revision)
    throw Error("Expected a catalog role id and revision.");
  if (!preferences || typeof preferences !== "object" || !Object.hasOwn(preferences, "model") || Object.keys(preferences).length !== 1)
    throw Error("Expected a model preference.");
  await saveRegistryDefaults(dir, { id, revision, preferences });
  return true;
}

export async function supervisorCatalog(dir) {
  return withPersonalCatalog(dir, async catalog => {
    const snapshot = await catalog.get();
    const row = { ...inspectCatalog(snapshot, supervisorId), preferenceSources:snapshot.preferenceSources?.[supervisorId] };
    const models = await personalRegistryModels(dir);
    return { row, editor: { revision: snapshot.revision, efforts: EFFORT_LEVELS, models },
      modelAvailable: row.launchable && models.includes(row.fields?.model?.value) };
  });
}

export async function saveSupervisorDefaults(dir, {op, revision, preferences, instructions}) {
  if (op === "instructions") {
    if (typeof instructions !== "string" || !instructions.trim() || Buffer.byteLength(instructions) > 64 * 1024)
      throw Error("Enter Supervisor instructions between 1 and 65,536 bytes.");
    return withPersonalCatalog(dir, async catalog => {
      const snapshot = await catalog.get();
      if (snapshot.revision !== revision) throw Error("Catalog changed. Refresh before editing Supervisor instructions.");
      const entry = snapshot.roles.get(supervisorId);
      if (!entry?.schemaLaunchable || entry.definition?.kind !== "role") throw Error("Supervisor role unavailable.");
      const serialized = serializeDefinition({...entry.definition, body:instructions});
      if (!serialized.ok) throw Error(serialized.diagnostics.map(d => d.message).join(" "));
      return applyEdit(catalog, {action:"definition", catalogId:supervisorId, expectedRevision:revision,
        scope:"user", replace:entry.scope === "user", markdown:serialized.markdown});
    });
  }
  if (op === "preferences") return saveRegistryDefaults(dir, { id: supervisorId, revision, preferences });
  if (op !== "reset-runtime" && op !== "reset-definition") throw Error("Unknown Supervisor catalog action.");
  return editPersonalCatalog(dir, {action:op, catalogId:supervisorId, expectedRevision:revision, preferences});
}

export async function personalCatalogEditor(dir, ctx) {
  try {
    return await withPersonalCatalog(dir, async catalog => {
      const snapshot = await catalog.get();
      const inventory = { dir, rows: catalogRows(snapshot) };
      if (ctx) return { ...inventory, editor: { revision: snapshot.revision, models: modelChoices(ctx), efforts: EFFORT_LEVELS } };
      try {
        return { ...inventory, roleEditor: { revision: snapshot.revision, models: await personalRegistryModels(dir) } };
      } catch (error) { return { ...inventory, roleEditorError: error.message }; }
    });
  } catch (error) {
    const { consoleDaemon } = await import("./console-daemon.mjs");
    if ((await consoleDaemon(dir, {action:"console_status"})).status === "Stopped") return {dir, rows:[], needsServer:true};
    throw error;
  }
}

function validatePreferences(preferences, models) {
  if (!preferences || typeof preferences !== "object" || Array.isArray(preferences) || !Object.keys(preferences).length)
    throw Error("Choose a model or reasoning effort to save.");
  for (const [key, value] of Object.entries(preferences)) {
    const choices = key === "model" ? models : key === "effort" ? EFFORT_LEVELS : undefined;
    if (!choices || (value !== null && !choices.includes(value))) throw Error("Invalid personal catalog preference.");
  }
}

async function saveRegistryDefaults(dir, {id, revision, preferences}) {
  const models = Object.hasOwn(preferences ?? {}, "model") && preferences.model !== null ? await personalRegistryModels(dir) : [];
  validatePreferences(preferences, models);
  return editPersonalCatalog(dir, {action:"preferences", catalogId:id, expectedRevision:revision, preferences});
}

function editPersonalCatalog(dir, edit) {
  return withPersonalCatalog(dir, catalog => applyEdit(catalog, edit));
}

async function applyEdit(catalog, edit) {
  const result = await catalog.edit(edit);
  if (!result.ok) throw Error(result.diagnostics.map(d => d.message).join(" "));
  return result.path;
}

export function savePersonalDefaults(dir, ctx, {id, revision, preferences}) {
  validatePreferences(preferences, modelChoices(ctx));
  return editPersonalCatalog(dir, {action:"preferences", catalogId:id, expectedRevision:revision, preferences});
}
