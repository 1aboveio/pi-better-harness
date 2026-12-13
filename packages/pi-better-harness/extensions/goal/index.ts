import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { loadExtension } from "../compiled.ts";

export default async function activate(pi: ExtensionAPI) {
  const extension = await loadExtension("pi-better-goal/src/index.ts");
  return extension.default(pi);
}
