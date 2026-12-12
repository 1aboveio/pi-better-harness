import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import ts from "typescript";
import { gunzipSync } from "node:zlib";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { tsImport } from "tsx/esm/api";

const { createServerArchiveParts, decodeServerArchive, readIndexedServerArtifact, readPackagedServerArchive, serverArchiveVariant } = await tsImport("../packages/pi-better-server/src/startup/artifact.ts", import.meta.url);
const { NODE_DISTRIBUTIONS, PINNED_NODE_VERSION, BUNDLED_NODE_VERSIONS, digest } = await tsImport("../packages/pi-better-server/scripts/private-runtime/format.ts", import.meta.url);

const root = fileURLToPath(new URL("../", import.meta.url));
const localServer = join(root, "packages/pi-better-server");
const indexedPack = process.env.PI_SERVER_INDEXED_PACK === "1";
const clients = ["pi-better-subagents", "pi-better-background-tasks"];
const selected = process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url ? process.argv[2] : undefined;
if (selected && ![...clients, "pi-better-server"].includes(selected)) throw Error("Unknown runtime package: " + selected);
const platforms = Object.keys(NODE_DISTRIBUTIONS);
async function buildWorkspaceArchives() {
  await import("./sync-runtime-domain.mjs");
  const archiveDir = join(localServer, "runtime-artifacts");
  mkdirSync(archiveDir, {recursive:true});
  const { source, headers, sourcePaths } = createServerArchiveParts(platforms, localServer, BUNDLED_NODE_VERSIONS);
  if (indexedPack) {
    writeFileSync(join(archiveDir, "source-files.json"), JSON.stringify(sourcePaths));
    rmSync(join(archiveDir, "source.gz"), { force: true });
  } else {
    writeFileSync(join(archiveDir, "source.gz"), source);
    rmSync(join(archiveDir, "source-files.json"), { force: true });
  }
  for (const { build, bytes } of headers) {
    writeFileSync(join(archiveDir, `${serverArchiveVariant(build.platform, build.nodeVersion)}.build.gz`), bytes);
  }
}
if (!selected || selected === "pi-better-server") await buildWorkspaceArchives();
for (const name of clients) {
  if (selected && name !== selected) continue;
  const client = join(root, "packages", name, "package.json");
  const pinned = JSON.parse(readFileSync(client, "utf8")).dependencies["pi-better-server"];
  const source = selected ? process.env.PI_RUNTIME_SERVER_PACKAGE_DIR ?? dirname(createRequire(client).resolve("pi-better-server/package.json")) : localServer;
  const manifest = JSON.parse(readFileSync(join(source, "package.json"), "utf8"));
  if (manifest.name !== "pi-better-server" || manifest.version !== pinned) throw Error(name + " requires pi-better-server@" + pinned);
  // A fresh workspace has no generated archives. A supplied published package must be complete.
  if (selected && !process.env.PI_RUNTIME_SERVER_PACKAGE_DIR && source === localServer &&
      [indexedPack ? "source-files.json" : "source.gz", ...platforms.flatMap(platform => BUNDLED_NODE_VERSIONS.map(version => `${serverArchiveVariant(platform, version)}.build.gz`))]
        .some(file => !existsSync(join(source, "runtime-artifacts", file)))) {
    await buildWorkspaceArchives();
  }
  const sourceIndexed = existsSync(join(source, "runtime-artifacts", "source-files.json"));
  const artifacts = platforms.flatMap(platform => BUNDLED_NODE_VERSIONS.flatMap(version => {
    if (version !== PINNED_NODE_VERSION && !existsSync(join(source, "runtime-artifacts", `${serverArchiveVariant(platform, version)}.build.gz`))) return [];
    if (sourceIndexed) {
      // The first gzip member is a partial JSON object shared with the legacy format.
      const header = readFileSync(join(source, "runtime-artifacts", `${serverArchiveVariant(platform, version)}.build.gz`));
      const { build } = JSON.parse(gunzipSync(header).toString("utf8") + "}");
      readIndexedServerArtifact(source, build);
      if (build.platform !== platform || build.serverVersion !== pinned || build.nodeVersion !== version) throw Error("Unexpected pinned Server archive for " + platform);
      return [{ build, source: "package-files" }];
    }
    const bytes = readPackagedServerArchive(source, platform, readFileSync, version);
    const {build} = decodeServerArchive(bytes);
    if (build.platform !== platform || build.serverVersion !== pinned || build.nodeVersion !== version) throw Error("Unexpected pinned Server archive for " + platform);
    return [{build, sha256:digest(bytes)}];
  }));
  const target = join(root, "packages", name, "runtime-client");
  rmSync(target, { recursive: true, force: true });
  const sources = ["src/runtime/client.ts", "src/runtime/root.ts", "src/runtime/windows-directory.ts", "src/runtime/socket.ts", "src/runtime/windows-native.ts", "src/runtime/status-cli.ts", "src/daemon-owner.ts",
    "src/startup/artifact.ts", "src/startup/install.ts", "src/startup/stage-local.ts", "src/startup/runtime.ts", "src/startup/managed-types.ts", "scripts/private-runtime/format.ts"];
  // A client can still pack against a pinned Server release from before this helper.
  const nodeOptions = "src/runtime/node-options.ts";
  if (existsSync(join(source, nodeOptions))) sources.push(nodeOptions);
  for (const path of sources) {
    mkdirSync(dirname(join(target, path)), { recursive: true });
    const output = ts.transpileModule(readFileSync(join(source, path), "utf8"), { compilerOptions: {
      target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, rewriteRelativeImportExtensions: true,
    } }).outputText.replaceAll(/(from\s+["'][^"']+)\.js(["'])/g, "$1.mjs$2").replaceAll(/(import\(["'][^"']+)\.js(["'])/g, "$1.mjs$2");
    writeFileSync(join(target, path.replace(/\.ts$/, ".mjs")), output);
  }
  writeFileSync(join(target, "src/runtime/startup-worker.mjs"), readFileSync(join(source, "src/runtime/startup-worker.mjs")));
  mkdirSync(join(target, "artifacts"), { recursive: true });
  writeFileSync(join(target, "src/runtime/work-client.mjs"), readFileSync(join(source, "src/runtime/work-client.mjs"), "utf8").replace("./windows-native.ts", "./windows-native.mjs"));
  for (const pin of artifacts) {
    writeFileSync(join(target, "artifacts", `${serverArchiveVariant(pin.build.platform, pin.build.nodeVersion)}.json`), JSON.stringify(pin));
  }
}
