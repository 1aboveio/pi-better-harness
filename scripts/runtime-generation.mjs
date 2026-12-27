import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import ts from "typescript";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { tsImport } from "tsx/esm/api";

const { createServerArchiveParts, decodeServerArchive, readPackagedServerArchive, serverArchiveVariant } = await tsImport("../packages/pi-better-server/src/startup/artifact.ts", import.meta.url);
const { NODE_DISTRIBUTIONS, PINNED_NODE_VERSION, BUNDLED_NODE_VERSIONS, digest } = await tsImport("../packages/pi-better-server/scripts/private-runtime/format.ts", import.meta.url);

const root = fileURLToPath(new URL("../", import.meta.url));
const localServer = join(root, "packages/pi-better-server");
const clients = ["pi-better-subagents", "pi-better-background-tasks"];
const platforms = Object.keys(NODE_DISTRIBUTIONS);

async function buildWorkspaceArchives(work) {
  const { stageRuntimeDomain } = await import("./sync-runtime-domain.mjs?stage");
  await stageRuntimeDomain(work);
  const archiveDir = join(work, "runtime-artifacts");
  mkdirSync(archiveDir);
  const { source, headers } = createServerArchiveParts(platforms, localServer, BUNDLED_NODE_VERSIONS, undefined, join(work, "generated"));
  writeFileSync(join(archiveDir, "source.gz"), source);
  for (const { build, bytes } of headers) {
    writeFileSync(join(archiveDir, `${serverArchiveVariant(build.platform, build.nodeVersion)}.build.gz`), bytes);
  }
  return archiveDir;
}

function generateClient(source, pinned, target, archiveRoot) {
  const artifacts = platforms.flatMap(platform => BUNDLED_NODE_VERSIONS.flatMap(version => {
    if (version !== PINNED_NODE_VERSION && !existsSync(join(archiveRoot, "runtime-artifacts", `${serverArchiveVariant(platform, version)}.build.gz`))) return [];
    const bytes = readPackagedServerArchive(archiveRoot, platform, readFileSync, version);
    const {build} = decodeServerArchive(bytes);
    if (build.platform !== platform || build.serverVersion !== pinned || build.nodeVersion !== version) throw Error("Unexpected pinned Server archive for " + platform);
    return [{build, sha256:digest(bytes)}];
  }));
  const sources = ["src/runtime/client.ts", "src/runtime/root.ts", "src/runtime/windows-directory.ts", "src/runtime/socket.ts", "src/runtime/windows-native.ts", "src/runtime/status-cli.ts", "src/daemon-owner.ts",
    "src/startup/artifact.ts", "src/startup/install.ts", "src/startup/stage-local.ts", "src/startup/runtime.ts", "src/startup/managed-types.ts", "scripts/private-runtime/format.ts"];
  // A client can still pack against a pinned Server release from before this helper.
  const nodeOptions = "src/runtime/node-options.ts";
  if (existsSync(join(source, nodeOptions))) sources.push(nodeOptions);
  const recovery = "src/runtime/workspace-publication.ts";
  const guarded = existsSync(join(source, recovery));
  if (guarded) sources.push(recovery);
  for (const path of sources) {
    mkdirSync(dirname(join(target, path)), { recursive: true });
    const output = ts.transpileModule(readFileSync(join(source, path), "utf8"), { compilerOptions: {
      target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, rewriteRelativeImportExtensions: true,
    } }).outputText.replaceAll(/(from\s+["'][^"']+)\.js(["'])/g, "$1.mjs$2").replaceAll(/(import\(["'][^"']+)\.js(["'])/g, "$1.mjs$2");
    const generated = path.replace(/\.ts$/, ".mjs");
    if (guarded && generated === "src/runtime/client.mjs") {
      // Link the generated module graph only after repairing an interrupted
      // publication. Its static imports may still belong to different builds.
      writeFileSync(join(target, "src/runtime/client-impl.mjs"), output);
      writeFileSync(join(target, generated), `import { recoverPendingPublication } from "./workspace-publication.mjs";
await recoverPendingPublication();
export const { WorkClient, releasedManagedPlatforms, ensureRuntimeInBackground, runtimeStatus,
  readClientArtifact, ensureRuntime, waitForRuntimeOwner } = await import("./client-impl.mjs");
`);
    } else writeFileSync(join(target, generated), output);
  }
  writeFileSync(join(target, "src/runtime/startup-worker.mjs"), readFileSync(join(source, "src/runtime/startup-worker.mjs")));
  mkdirSync(join(target, "artifacts"), { recursive: true });
  writeFileSync(join(target, "src/runtime/work-client.mjs"), readFileSync(join(source, "src/runtime/work-client.mjs"), "utf8").replace("./windows-native.ts", "./windows-native.mjs"));
  for (const { build, sha256 } of artifacts) {
    writeFileSync(join(target, "artifacts", `${serverArchiveVariant(build.platform, build.nodeVersion)}.json`), JSON.stringify({ build, sha256 }));
  }
}

export async function generateRuntime(work, selected) {
  if (!selected || selected === "pi-better-harness") {
    copyFileSync(join(localServer, "src/foreground/installed-build.ts"), join(work, "installed-build.ts"));
  }
  const single = clients.includes(selected);
  const source = single ? process.env.PI_RUNTIME_SERVER_PACKAGE_DIR ?? dirname(
    createRequire(join(root, "packages", selected, "package.json")).resolve("pi-better-server/package.json")
  ) : localServer;
  // Decide before visiting either consumer. The second package may have
  // requested the rebuild, but the first must follow the same local Server.
  const localArchives = join(localServer, "runtime-artifacts");
  const missing = single && !process.env.PI_RUNTIME_SERVER_PACKAGE_DIR && source === localServer &&
    ["source.gz", ...platforms.flatMap(platform => BUNDLED_NODE_VERSIONS.map(version => `${serverArchiveVariant(platform, version)}.build.gz`))]
      .some(file => !existsSync(join(localArchives, file)));
  const archives = !selected || selected === "pi-better-server" || missing ? await buildWorkspaceArchives(work) : undefined;
  let workspaceClient;
  for (const name of clients) {
    const target = join(root, "packages", name, "runtime-client");
    // A Server-only rebuild also refreshes any existing local consumers.
    if (selected && name !== selected && !(archives && existsSync(target))) continue;
    const client = join(dirname(target), "package.json");
    const pinned = JSON.parse(readFileSync(client, "utf8")).dependencies["pi-better-server"];
    const manifest = JSON.parse(readFileSync(join(source, "package.json"), "utf8"));
    if (manifest.name !== "pi-better-server" || manifest.version !== pinned) throw Error(name + " requires pi-better-server@" + pinned);
    const staged = join(work, name);
    if (workspaceClient) cpSync(workspaceClient, staged, { recursive: true });
    else generateClient(source, pinned, staged, archives ? work : source);
    workspaceClient = staged;
  }
}
