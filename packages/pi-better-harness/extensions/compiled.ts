import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import * as agent from "@earendil-works/pi-coding-agent";
import * as ai from "@earendil-works/pi-ai";
import * as tui from "@earendil-works/pi-tui";
import * as typebox from "typebox";

const peers = { "@earendil-works/pi-coding-agent": agent, "@earendil-works/pi-ai": ai, "@earendil-works/pi-tui": tui, typebox };

export async function loadExtension(specifier: string, source = createRequire(import.meta.url).resolve(specifier)) {
  const entry = specifier.slice(specifier.indexOf("/") + 1);
  const root = entry.split("/").reduce(dir => dirname(dir), source);
  const compiled = join(root, "dist", "extensions", entry);
  if (existsSync(compiled + ".json") && existsSync(compiled + ".cjs")) {
    const require = createRequire(source);
    const imports: Record<string, unknown> = { ...peers };
    const loaded = new Map<string, Record<string, unknown>>();
    const { dependencies } = JSON.parse(readFileSync(compiled + ".json", "utf8")) as { dependencies: string[] };
    for (const name of dependencies) {
      const [pkg, ...parts] = name.split("/");
      const directory = dirname(require.resolve(pkg + "/package.json"));
      const path = join(directory, "dist/extensions/support");
      if (!loaded.has(directory) && existsSync(path + ".json") && existsSync(path + ".cjs")) {
        loaded.set(directory, require(path + ".cjs")(directory, peers));
      }
      imports[name] = loaded.get(directory)?.[parts.join("/")] ?? await import(pathToFileURL(require.resolve(name)).href);
    }
    return require(compiled + ".cjs")(root, imports);
  }
  return import(pathToFileURL(source).href);
}
