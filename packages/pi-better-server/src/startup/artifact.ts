import { readFileSync, readdirSync, lstatSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync, gunzipSync } from "node:zlib";
import type { ServerArtifact, ServerBuild, RuntimePlatform, StagedRuntime } from "./managed-types.ts";
import { PINNED_NODE_VERSION, digest, nodeDistribution, safeSourcePath, stable, validateBuild, validatePayload, validateStaged, type ArtifactPayload } from "../../scripts/private-runtime/format.ts";

export const ownPackageDir = fileURLToPath(new URL("../../", import.meta.url));

/** Only shipped source and explicitly named runtime resources enter the build. */
export function createServerArtifact(options: { platform: RuntimePlatform; packageDir?: string; nodeVersion?: string; nodeIntegrity?: ServerBuild["nodeIntegrity"] }): ServerArtifact {
  const { source, headers: [header] } = createServerArchiveParts([options.platform], options.packageDir, [options.nodeVersion ?? PINNED_NODE_VERSION], options.nodeIntegrity);
  const bytes = Buffer.concat([header!.bytes, source]);
  return { build: header!.build, bytes, sha256: digest(bytes) };
}

export function createServerArchiveParts(platforms: readonly RuntimePlatform[], root = ownPackageDir, nodeVersions: readonly string[] = [PINNED_NODE_VERSION], nodeIntegrity?: ServerBuild["nodeIntegrity"]) {
  for (const path of ["package.json", "scripts", "scripts/private-runtime", "scripts/private-runtime/package-lock.json"]) {
    if (lstatSync(join(root, path)).isSymbolicLink()) throw new Error(`Artifact: symlink is forbidden: ${path}`);
  }
  const metadata = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const lock = JSON.parse(readFileSync(join(root, "scripts/private-runtime/package-lock.json"), "utf8"));
  const files: ArtifactPayload["files"] = [];
  function add(path: string) {
    const stat = lstatSync(join(root, path));
    if (stat.isSymbolicLink()) throw new Error(`Artifact: symlink is forbidden: ${path}`);
    if (stat.isDirectory()) {
      for (const name of readdirSync(join(root, path)).sort()) {
        if (["node_modules", ".git", "test-support"].includes(name) || name.startsWith(".env") || ["auth.json", "settings.json"].includes(name)) continue;
        add(`${path}/${name}`);
      }
    } else if (stat.isFile()) {
      if (stat.size > 12 * 1024 * 1024) throw new Error(`Artifact: oversized source file: ${path}`);
      files.push({ path, data: readFileSync(join(root, path)).toString("base64") });
      if (files.length > 10000) throw new Error("Artifact: file count limit");
    }
    else throw new Error(`Artifact: non-regular source: ${path}`);
  }
  add("src");
  for (const name of ["format.ts", "installer.ts", "package.json", "package-lock.json"]) add(`scripts/private-runtime/${name}`);
  files.push({ path: "package.json", data: Buffer.from(stable({ name: metadata.name, version: metadata.version, type: "module" })).toString("base64") });
  files.sort((a, b) => a.path.localeCompare(b.path, "en"));
  const commonIdentity = {
    format: 1 as const, sourceDigest: digest(stable(files)), piSdkVersion: lock.packages[""].dependencies["@earendil-works/pi-coding-agent"],
    dependencyLockDigest: digest(stable(lock)), protocolVersion: 1, serverVersion: metadata.version,
    backgroundResultRecovery: 1 as const,
  };
  const headers = platforms.flatMap(platform => nodeVersions.map(nodeVersion => {
    const identity = { ...commonIdentity, platform, nodeVersion, ...(nodeIntegrity ? { nodeIntegrity } : {}) };
    const build: ServerBuild = { ...identity, contentId: digest(stable(identity)) };
    validatePayload({ format: 1, build, files });
    return { build, bytes: gzipMember(`{"build":${stable(build)}`) };
  }));
  // Concatenated gzip members decode to the existing format-1 payload.
  const source = gzipMember(`,"files":${stable(files)},"format":1}`);
  return { source, headers, sourcePaths: files.map(file => file.path) };
}

function gzipMember(text: string): Buffer {
  const bytes = gzipSync(text, { level: 9 });
  // Normalize the gzip OS field across build hosts.
  bytes[9] = 3;
  return bytes;
}

export function retargetServerArtifact(artifact: ServerArtifact, nodeVersion: string, nodeIntegrity?: ServerBuild["nodeIntegrity"]): ServerArtifact {
  const payload = decodeServerArtifact(artifact);
  const { contentId: _id, nodeIntegrity: _previous, ...original } = payload.build;
  const identity = { ...original, nodeVersion, ...(nodeIntegrity ? { nodeIntegrity } : {}) };
  const build = validateBuild({ ...identity, contentId: digest(stable(identity)) });
  const bytes = Buffer.concat([gzipMember(`{"build":${stable(build)}`), gzipMember(`,"files":${stable(payload.files)},"format":1}`)]);
  return { build, bytes, sha256: digest(bytes) };
}

export function serverArchiveVariant(platform: RuntimePlatform, nodeVersion: string): string {
  return nodeVersion === PINNED_NODE_VERSION ? platform : `${platform}-node-${nodeVersion}`;
}

export function readPackagedServerArchive(packageDir: string, platform: RuntimePlatform, read: (path: string) => Buffer = readFileSync, nodeVersion: string = PINNED_NODE_VERSION): Buffer {
  nodeDistribution(platform, nodeVersion);
  const directory = join(packageDir, "runtime-artifacts");
  let header: Buffer;
  const variant = serverArchiveVariant(platform, nodeVersion);
  try { header = read(join(directory, `${variant}.build.gz`)); }
  catch (error) {
    if (nodeVersion !== PINNED_NODE_VERSION || (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    // Older pinned packages ship a complete archive for each platform.
    return read(join(directory, `${platform}.gz`));
  }
  return Buffer.concat([header, read(join(directory, "source.gz"))]);
}

export function readIndexedServerArtifact(
  packageDir: string,
  build: ServerBuild,
  read: (path: string) => Buffer = readFileSync,
): ServerArtifact {
  validateBuild(build);
  const index = read(join(packageDir, "runtime-artifacts", "source-files.json"));
  if (index.length > 6 * 1024 * 1024) throw new Error("Artifact: source index size limit");
  const paths: unknown = JSON.parse(index.toString("utf8"));
  if (!Array.isArray(paths) || paths.length > 10000) throw new Error("Artifact: invalid source index");
  const keys = new Set<string>();
  let size = 0;
  const files = paths.map(path => {
    if (!safeSourcePath(path) || keys.has(path.toLowerCase())) throw new Error("Artifact: unsafe or duplicate path");
    keys.add(path.toLowerCase());
    let bytes = read(join(packageDir, path));
    if (path === "package.json") {
      const { name, version } = JSON.parse(bytes.toString("utf8"));
      bytes = Buffer.from(stable({ name, version, type: "module" }));
    }
    size += bytes.length;
    if (bytes.length > 12 * 1024 * 1024 || size > 48 * 1024 * 1024) throw new Error("Artifact: source size limit");
    return { path, data: bytes.toString("base64") };
  });
  // The client pins the exact build and its canonical source/dependency digests.
  // The reconstructed gzip bytes can vary between supported host Nodes.
  validatePayload({ format: 1, build, files });
  const bytes = Buffer.concat([gzipMember(`{"build":${stable(build)}`), gzipMember(`,"files":${stable(files)},"format":1}`)]);
  return { build, bytes, sha256: digest(bytes) };
}

export function readPinnedServerArtifact(
  packageDir: string,
  platform: RuntimePlatform,
  pin: { build: ServerBuild; sha256?: string; source?: "package-files" },
  read: (path: string) => Buffer = readFileSync,
  version: string = PINNED_NODE_VERSION,
): ServerArtifact {
  if (pin.source === "package-files") return readIndexedServerArtifact(packageDir, pin.build, read);
  if (typeof pin.sha256 !== "string") throw new Error("Artifact: missing archive checksum");
  const artifact = { build: pin.build, sha256: pin.sha256, bytes: readPackagedServerArchive(packageDir, platform, read, version) };
  decodeServerArtifact(artifact);
  return artifact;
}

export function decodeServerArchive(bytes: Buffer): ArtifactPayload {
  if (bytes.length > 32 * 1024 * 1024) throw new Error("Artifact: compressed size limit");
  return validatePayload(JSON.parse(gunzipSync(bytes, { maxOutputLength: 64 * 1024 * 1024 }).toString("utf8")));
}

export function decodeServerArtifact(artifact: ServerArtifact): ArtifactPayload {
  if (artifact.bytes.length > 32 * 1024 * 1024 || digest(artifact.bytes) !== artifact.sha256) throw new Error("Artifact: compressed integrity mismatch or size limit");
  const payload = decodeServerArchive(artifact.bytes);
  if (stable(payload.build) !== stable(artifact.build)) throw new Error("Artifact: build identity mismatch");
  return payload;
}

export function readOwnBuild(): ServerBuild | undefined {
  try { return validateBuild(JSON.parse(readFileSync(join(ownPackageDir, "managed-build.json"), "utf8"))); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
}

export function readStagedRuntime(manifestPath: string, readJson = (path: string): unknown => JSON.parse(readFileSync(path, "utf8"))): StagedRuntime {
  const runtime = validateStaged(readJson(manifestPath));
  if (runtime.manifestPath !== manifestPath || dirname(manifestPath) !== runtime.root) throw new Error("Staging: manifest location mismatch");
  return runtime;
}

export const ACTIVE_RUNTIME_FILE = "active-runtime.json";

export function readActiveRuntime(serverDir: string): StagedRuntime | undefined {
  try {
    const pointer = JSON.parse(readFileSync(join(serverDir, ACTIVE_RUNTIME_FILE), "utf8"));
    if (pointer.version !== 1 || pointer.serverDir !== realpathSync(serverDir) || !pointer.runtime?.build?.contentId) throw new Error("Invalid active runtime pointer");
    return pointer.runtime;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}
