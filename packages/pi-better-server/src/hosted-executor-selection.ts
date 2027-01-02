import { createRequire } from "node:module";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const durablePackage = "@earendil-works/pi-durable";
const durableVersion = "1.12.0";
const require = createRequire(import.meta.url);

export function assertHostedExecutorId(executor: unknown): void {
  if (executor !== undefined && executor !== "native" && executor !== "pi-durable") {
    throw new Error("Unsupported hosted executor");
  }
}

function resolveDurable() {
  let file: string;
  let manifest: { version?: string; exports?: Record<string, { import?: string }> };
  try {
    file = require.resolve(`${durablePackage}/package.json`);
    manifest = require(file);
  } catch {
    throw new Error(`Pi Durable executor unavailable: ${durablePackage}@${durableVersion} is missing or unreadable on the host`);
  }
  if (manifest.version !== durableVersion) {
    throw new Error(`Pi Durable executor unavailable: requires ${durablePackage}@${durableVersion}`);
  }
  return { file, manifest };
}

/** Native admission never loads the optional SDK. */
export function assertHostedExecutorAvailable(executor: unknown): void {
  assertHostedExecutorId(executor);
  if (executor === "pi-durable") resolveDurable();
}

export async function loadDurableSdk() {
  const { file, manifest } = resolveDurable();
  try {
    const exported = (key: string) => {
      const entry = manifest.exports?.[key]?.import;
      if (!entry?.startsWith("./dist/")) throw new Error("Missing SDK export");
      return pathToFileURL(resolve(dirname(file), entry)).href;
    };
    const chordPackage = "@earendil-works/chord";
    const chord = createRequire(file).resolve.paths(chordPackage)?.map(path => resolve(path, chordPackage, "package.json"))
      .find(path => existsSync(path));
    if (!chord) throw new Error("Missing Chord dependency");
    const chordManifest = JSON.parse(readFileSync(chord, "utf8"));
    const chordContext = chordManifest.exports?.["./context"]?.import;
    if (chordManifest.version !== durableVersion || chordContext !== "./dist/context/index.js") throw new Error("Unsupported Chord context");
    const [sdk, storage, context] = await Promise.all([
      import(exported(".")), import(exported("./storage/sqlite/node")), import(pathToFileURL(resolve(dirname(chord), chordContext)).href),
    ]);
    if (typeof sdk.Harness?.open !== "function" || typeof sdk.createRegistry !== "function" ||
        typeof sdk.defineDoc !== "function" || typeof sdk.defineTool !== "function" ||
        typeof sdk.defineExtension !== "function" || typeof sdk.hook !== "function" || !sdk.GenerationTask || !sdk.LiveDoc || !sdk.InboxDoc ||
        typeof storage.openNodeSqliteStorage !== "function" || !context.BACKGROUND_CONTEXT) throw new Error("Missing SDK capability");
    return { sdk, openStorage: storage.openNodeSqliteStorage, context: context.BACKGROUND_CONTEXT };
  } catch {
    throw new Error(`Pi Durable ${durableVersion} executor unavailable: required SDK exports could not be loaded`);
  }
}
