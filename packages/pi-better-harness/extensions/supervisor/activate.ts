import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { fileURLToPath } from "node:url";
import { supervisorFeatureEnabled } from "pi-better-server/src/runtime/supervisor-feature.mjs";
import { loadExtension } from "../compiled.ts";

export default async function activate(pi: ExtensionAPI) {
  if (!supervisorFeatureEnabled()) return;
  const source = fileURLToPath(new URL("./index.ts", import.meta.url));
  const extension = await loadExtension("pi-better-harness/extensions/supervisor/index.ts", source);
  return extension.default(pi);
}
