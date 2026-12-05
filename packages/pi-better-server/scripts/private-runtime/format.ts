import { createHash } from "node:crypto";
import { isAbsolute, posix, win32 } from "node:path";
import type { RuntimePlatform, ServerBuild, StagedRuntime } from "../../src/startup/managed-types.ts";

export const PINNED_NODE_VERSION = "24.14.1";
// Artifact targets include distributions whose managed installer is still in development.
// Archive hashes come from nodejs.org/dist/v24.14.1/SHASUMS256.txt. Executable hashes
// identify the node binary extracted from each verified archive.
export const NODE_DISTRIBUTIONS = {
  "darwin-arm64": {
    archiveSha256: "25495ff85bd89e2d8a24d88566d7e2f827c6b0d3d872b2cebf75371f93fcb1fe",
    executableSha256: "35d4bc736bbe4161f0c074aa140ddb74586e46969bc2ad63d32c838bec4463ff",
  },
  "darwin-x64": {
    archiveSha256: "2526230ad7d922be82d4fdb1e7ee1e84303e133e3b4b0ec4c2897ab31de0253d",
    executableSha256: "9ab4f6249a8de4671c3205ef58621dfb19d120a9c59fd96ed206571bafb0319c",
  },
  "linux-arm64": {
    archiveSha256: "734ff04fa7f8ed2e8a78d40cacf5ac3fc4515dac2858757cbab313eb483ba8a2",
    executableSha256: "7fac13c04c19207c3e904a7721f8c045e6b99493471e2df85444f764cdd21934",
  },
  "linux-x64": {
    archiveSha256: "ace9fa104992ed0829642629c46ca7bd7fd6e76278cb96c958c4b387d29658ea",
    executableSha256: "bf9112eb83a827dc9f9c8d19bb7bddcbf00f7b2fedae18fdcaee05406981f20a",
  },
  "win32-x64": {
    archiveSha256: "6e50ce5498c0cebc20fd39ab3ff5df836ed2f8a31aa093cecad8497cff126d70",
    executableSha256: "58e74bf02fc5bbacc41dcb8bef089961cd5bddd37830b87784e4fc624d145d1f",
  },
};

export function nodeDistribution(platform: RuntimePlatform) {
  const windows = platform === "win32-x64";
  const directory = `node-v${PINNED_NODE_VERSION}-${windows ? "win-x64" : platform}`;
  const filename = directory + (windows ? ".zip" : ".tar.gz");
  return {
    ...NODE_DISTRIBUTIONS[platform],
    directory,
    url: `https://nodejs.org/dist/v${PINNED_NODE_VERSION}/${filename}`,
    executable: `${directory}/${windows ? "node.exe" : "bin/node"}`,
    nodePath: windows ? "node/node.exe" : "node/bin/node",
    npmPath: windows ? "node/node_modules/npm/bin/npm-cli.js" : "node/lib/node_modules/npm/bin/npm-cli.js",
  };
}

export function digest(value: string | Buffer): string { return createHash("sha256").update(value).digest("hex"); }
export function stable(value: any): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stable(value[key])}`).join(",")}}`;
  return JSON.stringify(value);
}
export function validateBuild(value: any): ServerBuild {
  if (!value || value.format !== 1 || !Object.hasOwn(NODE_DISTRIBUTIONS, value.platform) || value.nodeVersion !== PINNED_NODE_VERSION
    || !/^\d+\.\d+\.\d+$/.test(value.piSdkVersion) || !/^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/.test(value.serverVersion)
    || !Number.isSafeInteger(value.protocolVersion) || value.protocolVersion < 1
    || (value.backgroundResultRecovery !== undefined && value.backgroundResultRecovery !== 1)
    || ![value.contentId, value.sourceDigest, value.dependencyLockDigest].every((v) => typeof v === "string" && /^[a-f0-9]{64}$/.test(v))) throw new Error("Artifact: invalid build metadata or unsupported platform");
  const { contentId, ...identity } = value;
  if (digest(stable(identity)) !== contentId) throw new Error("Artifact: content identity mismatch");
  return value;
}
export interface ArtifactPayload { format: 1; build: ServerBuild; files: { path: string; data: string }[] }
export function safeSourcePath(path: unknown): path is string {
  return typeof path === "string" && path.length <= 512 && !/[<>:"|?*\\]/.test(path) && !/[\0-\x1f\x7f]/.test(path)
    && !isAbsolute(path) && path === posix.normalize(path) && !path.split("/").some((p) => !p || /[ .]$/.test(p) || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(p) || p === ".." || p === "." || p === "node_modules" || p === ".git" || p === "test-support" || p.startsWith(".env") || p === "auth.json" || p === "settings.json")
    && (path.startsWith("src/") || ["package.json", "scripts/private-runtime/format.ts", "scripts/private-runtime/installer.ts", "scripts/private-runtime/package.json", "scripts/private-runtime/package-lock.json"].includes(path));
}
export function validatePayload(value: any): ArtifactPayload {
  if (!value || value.format !== 1 || !Array.isArray(value.files) || value.files.length > 10000) throw new Error("Artifact: invalid file table");
  validateBuild(value.build);
  const paths = new Set<string>();
  const keys = new Set<string>();
  let size = 0;
  for (const file of value.files) {
    if (!file || Object.keys(file).sort().join(",") !== "data,path" || !safeSourcePath(file.path) || keys.has(file.path.toLowerCase())) throw new Error("Artifact: unsafe or duplicate path");
    if (typeof file.data !== "string" || file.data.length > 16 * 1024 * 1024 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(file.data)) throw new Error("Artifact: invalid or oversized file");
    size += Buffer.byteLength(file.data, "base64");
    if (size > 48 * 1024 * 1024) throw new Error("Artifact: decoded size limit");
    paths.add(file.path);
    keys.add(file.path.toLowerCase());
  }
  for (const path of paths) {
    for (let parent = posix.dirname(path); parent !== "."; parent = posix.dirname(parent)) if (keys.has(parent.toLowerCase())) throw new Error("Artifact: file/directory path collision");
  }
  for (const required of ["src/cli.ts", "src/server.ts", "package.json", "scripts/private-runtime/format.ts", "scripts/private-runtime/installer.ts", "scripts/private-runtime/package-lock.json", "scripts/private-runtime/package.json"]) if (!paths.has(required)) throw new Error(`Artifact: missing ${required}`);
  if (digest(stable(value.files)) !== value.build.sourceDigest) throw new Error("Artifact: source integrity mismatch");
  const lock = JSON.parse(Buffer.from(value.files.find((f: any) => f.path === "scripts/private-runtime/package-lock.json").data, "base64").toString());
  if (digest(stable(lock)) !== value.build.dependencyLockDigest || lock.lockfileVersion !== 3 || lock.packages?.[""]?.dependencies?.["@earendil-works/pi-coding-agent"] !== value.build.piSdkVersion) throw new Error("Artifact: dependency lock mismatch");
  for (const [path, pkg] of Object.entries(lock.packages) as [string, any][]) {
    if (!path) continue;
    if (!path.startsWith("node_modules/") || path.includes("..") || pkg.link || !/^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/.test(pkg.version)
      || typeof pkg.resolved !== "string" || !pkg.resolved.startsWith("https://registry.npmjs.org/") || !/^sha512-[A-Za-z0-9+/]{86}==$/.test(pkg.integrity)) throw new Error(`Artifact: dependency lacks official locked integrity: ${path}`);
  }
  return value;
}
export function validateStaged(value: any): StagedRuntime {
  if (!value || value.format !== 1) throw new Error("Staging: invalid runtime manifest");
  validateBuild(value.build);
  const paths = value.build.platform === "win32-x64" ? win32 : posix;
  for (const key of ["root", "node", "entrypoint", "manifestPath", "installRoot"]) {
    const path = value[key];
    if (typeof path !== "string" || !paths.isAbsolute(path) || /[\0\r\n]/.test(path) || paths.normalize(path) !== path) throw new Error(`Staging: invalid ${key}`);
  }
  if (value.root !== paths.join(value.installRoot, "releases", value.build.contentId)
    || value.root.toLowerCase().split(paths.sep).includes("node_modules")
    || value.node !== paths.join(value.root, nodeDistribution(value.build.platform).nodePath)
    || value.entrypoint !== paths.join(value.root, "src/cli.ts") || value.manifestPath !== paths.join(value.root, "runtime.json")) throw new Error("Staging: runtime path identity mismatch");
  return value;
}
