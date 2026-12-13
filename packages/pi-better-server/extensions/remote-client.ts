import * as agent from "@earendil-works/pi-coding-agent";
import * as tui from "@earendil-works/pi-tui";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

export default async function activate(pi: agent.ExtensionAPI) {
  const file = fileURLToPath(new URL("../dist/extensions/src/remote-client/extension.ts", import.meta.url));
  const extension = existsSync(file + ".json") && existsSync(file + ".cjs")
    ? createRequire(import.meta.url)(file + ".cjs")(fileURLToPath(new URL("../", import.meta.url)),
      { "@earendil-works/pi-coding-agent": agent, "@earendil-works/pi-tui": tui })
    : await import("../src/remote-client/extension.ts");
  return extension.default(pi);
}
