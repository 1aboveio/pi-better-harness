import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { loadExtension } from "../compiled.ts";

export default async function activate(pi: ExtensionAPI) {
  const extension = await loadExtension("pi-better-sandbox/index.ts");
  return extension.default(pi);
}
