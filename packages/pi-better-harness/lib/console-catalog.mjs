import { register } from "tsx/esm/api";

register();
const { createCatalogHostAdapter } = await import("pi-better-subagents/catalog-host-admission.ts");
const { openSharedCatalog } = await import("pi-better-subagents/shared-catalog.ts");
const { inspectCatalog } = await import("pi-better-subagents/catalog-resolver.ts");

export async function personalCatalog(dir) {
  const host = createCatalogHostAdapter();
  host.noteCatalogHostContext({cwd:dir,isProjectTrusted:()=>false},()=>({}));
  let catalog;
  try {
    catalog = await openSharedCatalog(dir,dir,"web-console",false,undefined,host.catalogHostAuthority,true);
    const snapshot = await catalog.get();
    return [...snapshot.roles.values(),...snapshot.agents.values()].map(entry => ({
      ...inspectCatalog(snapshot,entry.id), name:entry.id, source:entry.kind === "role" ? "Roles" : "Named Agents",
      savedSettings:snapshot.savedSettings?.[entry.id], preferenceSources:snapshot.preferenceSources?.[entry.id]
    }));
  } finally { catalog?.close(); host.closeCatalogHost(); }
}
