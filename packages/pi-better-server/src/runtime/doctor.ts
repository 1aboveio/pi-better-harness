import { accessSync, closeSync, constants, fstatSync, lstatSync, openSync, opendirSync, readSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir, release, tmpdir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { decodeServerArtifact, decodeServerArchive, readPackagedServerArchive, readStagedRuntime } from "../startup/artifact.ts";
import { checkDirectory, checkLocalRuntimeRoot, localRuntimeRootCandidates, probeWindowsRuntimeLayout, RuntimeDirectoryError } from "../startup/stage-local.ts";
import { digest, nodeDistribution, PINNED_NODE_VERSION } from "../../scripts/private-runtime/format.ts";
import { releasedManagedPlatforms, runtimeStatus } from "./client.ts";
import { checkWindowsContents, checkWindowsFile, ensureWindowsDirectory, verifiedWindowsTemp, WindowsDirectoryError, WindowsExecuteAccessError } from "./windows-directory.ts";
import { isPrivateRuntimePath, windowsApi } from "./windows-native.ts";
import { readOnlyRuntimeAgentStateNames, readRuntimeRegistration, runtimeDurablePath, runtimeTemporaryNames } from "./root.ts";
import { inspectDaemonOwner, ownerIdentityVerified } from "../daemon-owner.ts";
import { socketPathFor } from "./socket.ts";
import type { RuntimePlatform, ServerBuild } from "../startup/managed-types.ts";
import { observeWindowsPolicy, probePrivateStorage, probeProcess, type ExecutePolicyCommand } from "./doctor-probe.ts";
import { readRuntimeModeSnapshot, type RuntimeFailure, type RuntimeModeStatus, type RuntimeProfileStatus } from "./domain/subagents/shared-runtime-mode.ts";
import { windowsPiLauncher } from "./domain/subagents/spawn.ts";

type Status = "pass" | "fail" | "warn" | "unknown" | "not-tested";
type Evidence = Record<string, string | number | boolean | null | readonly string[]>;
type Check = { id: string; stage: string; status: Status; severity: "info" | "warning" | "error";
  confidence: "observed" | "inferred" | "unavailable" | "not-probed"; reason: string; detail: string; evidence: Evidence; remedy?: string };
type Options = { harnessManifest: string; agentDir?: string; piManifest?: string; piModule?: string; probe?: boolean; signal?: AbortSignal;
  runtimeModes?: readonly RuntimeModeStatus[]; runtimeProfile?: RuntimeProfileStatus;
  embeddedUpgrade?: { installedBuild: string | null; servingBuild: string; serverVersion?: string; status: string;
    required: readonly { id: string; status: "pass" | "fail" | "unknown" }[]; risks: readonly string[]; handoffCause?: string } };
type Operations = { executePolicyCommand?: ExecutePolicyCommand; runProbeProcess?: typeof probeProcess };
const windows = process.platform === "win32";
const mib = 1024 * 1024;
const codeOf = (error: unknown) => (error as NodeJS.ErrnoException)?.code;
const version = (value: unknown): string | null => typeof value === "string" && /^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(value) ? value : null;
class InspectionLimit extends Error {}

function readBytes(path: string, limit: number) {
  const stat = lstatSync(path);
  if (!stat.isFile()) throw new Error("Expected a regular file");
  const fd = openSync(path, constants.O_RDONLY | (windows ? 0 : constants.O_NONBLOCK | constants.O_NOFOLLOW));
  try {
    const file = fstatSync(fd);
    if (!file.isFile() || file.size > limit) throw new InspectionLimit();
    const buffer = Buffer.alloc(file.size);
    let offset = 0;
    while (offset < buffer.length) {
      const read = readSync(fd, buffer, offset, buffer.length - offset, null);
      if (!read) throw new Error("File changed during inspection");
      offset += read;
    }
    return buffer;
  } finally { closeSync(fd); }
}
const readJson = (path: string) => JSON.parse(readBytes(path, mib).toString("utf8"));

function launchEvidence(failure: RuntimeFailure): Evidence {
  const evidence: Evidence = {};
  if (["infrastructure-unavailable", "policy-refused", "unsafe-trust-boundary", "cancelled", "unsupported-capability", "outcome-unknown"].includes(failure.reason)) {
    evidence.failureReason = failure.reason;
  }
  if (["runtime-cache-root", "runtime-cache-miss", "runtime-platform", "runtime-installation", "runtime-startup", "runtime-settings", "shared-runtime-state", "launch-receipt", "embedded-coordination"].includes(failure.stage)) evidence.failureStage = failure.stage;
  if (["not-submitted", "confirmed-not-admitted", "unknown", "partial", "admitted"].includes(failure.admission)) evidence.admission = failure.admission;
  return evidence;
}

function packageManifest(request: NodeRequire, name: string, piModule?: string) {
  try { return request.resolve(`${name}/package.json`); }
  catch (error) { if (name !== "@earendil-works/pi-coding-agent" || codeOf(error) !== "ERR_PACKAGE_PATH_NOT_EXPORTED") throw error; }
  if (!piModule) throw new Error("Pi entrypoint unavailable");
  let directory = dirname(fileURLToPath(piModule));
  for (let depth = 0; depth < 4; depth++) {
    const path = join(directory, "package.json");
    try { if (readJson(path).name === name) return path; }
    catch (error) { if (codeOf(error) !== "ENOENT") throw error; }
    directory = dirname(directory);
  }
  throw new Error("Pi package metadata unavailable");
}

// Only fixed product components and numeric positions may cross the output boundary.
const pathComponents = new Set([...readOnlyRuntimeAgentStateNames, ...runtimeTemporaryNames, "managed-runtime", "releases", "locks", "server",
  "server-registration-v1.json", "daemon-owner", "activation.json", "subagents", "runtime.json", "artifact.gz", "node", "node.exe", "bin", "PiBetter", "Programs"]);
function objectLocation(target: string, rejected: string) {
  const rel = relative(target, rejected);
  if (!rel) return "root";
  if (rel.split(sep).every(part => part === "..")) return `ancestor-up-${rel.split(sep).length}`;
  const components = rel.split(sep);
  if (isAbsolute(rel) || components.includes("..")) return "outside-requested-root";
  return components.slice(0, 12).map(part => pathComponents.has(part) ? part : "<redacted>").join("/");
}

const rootRemedy = "Ask IT to verify the reported directory and access grant. For the code cache, use an approved private runtime directory.";
function directoryProblem(error: unknown, path: string): Pick<Check, "status" | "reason" | "detail" | "evidence" | "remedy"> {
  if (error instanceof WindowsDirectoryError) {
    const { reason, ace, ntstatus } = error;
    const evidence: Evidence = { object: objectLocation(path, error.path) };
    if (ace) {
      return { status: "fail", reason: "untrusted-allow", detail: "Production refused an untrusted Allow ACE.", remedy: rootRemedy,
        evidence: { ...evidence, principal: "untrusted-or-unresolved", rightsMask: `0x${ace.mask.toString(16)}`, scope: ace.scope,
          aceFlags: `0x${ace.flags.toString(16)}`, inherited: Boolean(ace.flags & 16), inheritsToFiles: Boolean(ace.flags & 1),
          inheritsToDirectories: Boolean(ace.flags & 2), inheritOnly: Boolean(ace.flags & 8) } };
    }
    if (ntstatus === 0xc0000034 || ntstatus === 0xc000003a) return { status: "warn", reason: "missing", detail: "A verified path component is absent.", evidence };
    if (ntstatus !== undefined) evidence.ntstatus = `0x${ntstatus.toString(16)}`;
    if (ntstatus === 0xc0000103 || ntstatus === 0xc00000ba) return { status: "fail", reason: "unsafe-object", detail: "Production refused a component with the wrong object type.", evidence, remedy: rootRemedy };
    const unsafe = /^(?:reparse point|unexpected object type|untrusted owner|missing DACL|unsupported ACE type \d+|expected (?:NTFS|a canonical path on a local fixed volume)|redirected drive root|ambiguous Windows path|noncanonical path)(?: during verification)?$/.test(reason);
    if (reason === "untrusted owner") evidence.principal = "untrusted-or-unresolved";
    return { status: unsafe ? "fail" : "unknown", reason: unsafe ? "unsafe-windows-path" : "windows-path-unverified",
      detail: unsafe ? `Production refused the path: ${reason}.` : "The production Windows validator could not verify this path.", remedy: rootRemedy, evidence };
  }
  if (error instanceof RuntimeDirectoryError) return { status: "fail", reason: error.reason, detail: "Production refused the runtime directory.", remedy: rootRemedy,
    evidence: { object: error.path ? objectLocation(path, error.path) : "root" } };
  if (codeOf(error) === "ENOENT") return { status: "warn", reason: "missing", detail: "The directory or object is absent.", evidence: {} };
  return { status: "unknown", reason: error instanceof InspectionLimit ? "inspection-limit" : "unverified", detail: "Could not verify this path.", evidence: {}, remedy: rootRemedy };
}

function footprint(root: string) {
  let bytes = 0, entries = 0;
  const deadline = performance.now() + 250;
  function walk(path: string, depth: number) {
    if (depth > 24 || ++entries > 2500 || performance.now() > deadline) throw new InspectionLimit();
    const stat = lstatSync(path);
    if (stat.isFile()) bytes += stat.size;
    if (!stat.isDirectory() || stat.isSymbolicLink()) return;
    const children = opendirSync(path);
    try {
      let entry;
      while ((entry = children.readSync())) walk(join(path, entry.name), depth + 1);
    } finally { children.closeSync(); }
  }
  try { walk(root, 0); return { bytes, partial: false }; }
  catch { return { bytes, partial: true }; }
}

export async function collectDoctorReport(options: Options, operations: Operations = {}) {
  const checks: Check[] = [];
  function add(id: string, stage: string, status: Status, reason: string, detail: string, evidence: Evidence = {}, remedy?: string,
    confidence: Check["confidence"] = status === "unknown" ? "unavailable" : status === "not-tested" ? "not-probed" : "observed") {
    checks.push({ id, stage, status, severity: status === "fail" ? "error" : ["warn", "unknown"].includes(status) ? "warning" : "info",
      confidence, reason, detail, evidence, ...(remedy ? { remedy } : {}) });
  }
  function inspectPath<T>(id: string, stage: string, path: string, inspect: () => T): T | undefined {
    try {
      const result = inspect();
      if (result === false || result === undefined) add(id, stage, "warn", "missing", "The directory is absent.");
      else add(id, stage, "pass", "verified", "Existing objects passed the directory checks.");
      return result;
    } catch (error) {
      const { status, reason, detail, evidence, remedy } = directoryProblem(error, path);
      add(id, stage, status, reason, detail, evidence, remedy);
      return undefined;
    }
  }
  const request = createRequire(options.harnessManifest);
  const agentDir = resolve(options.agentDir ?? process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent"));
  const target = `${process.platform}-${process.arch}`;
  const supported = releasedManagedPlatforms.includes(target);
  add("host", "environment", "pass", "host-observed", "Doctor host environment.",
    { os: process.platform, build: /^\d+(?:\.\d+){0,4}/.exec(release())?.[0] ?? null, arch: process.arch, node: process.versions.node,
      launch: options.piManifest ? "active-pi" : "standalone-node" });
  add("target", "artifact", supported ? "pass" : "fail", supported ? "supported" : "unsupported-target", "Released managed runtime targets.",
    { target, supportedTargets: releasedManagedPlatforms, pinnedNode: PINNED_NODE_VERSION });
  const externalCommand = Boolean(process.env.PI_SERVER_COMMAND);
  if (externalCommand) add("managed.command", "cache", "warn", "managed-install-opt-out", "PI_SERVER_COMMAND opts out of managed staging. Its command line is private.");

  const packagePaths = new Map<string, string>();
  for (const name of ["pi-better-harness", "pi-better-server", "pi-better-subagents", "pi-better-background-tasks", "@earendil-works/pi-coding-agent"]) {
    try {
      const path = name === "pi-better-harness" ? options.harnessManifest : name.startsWith("@") && options.piManifest
        ? options.piManifest : packageManifest(request, name, options.piModule);
      const pkg = readJson(path);
      if (pkg.name !== name) throw new Error("Package identity differs");
      packagePaths.set(name, path);
      add(`package.${name}`, "environment", "pass", "package-found", "Package metadata is readable.", { version: version(pkg.version) });
    } catch (error) {
      add(`package.${name}`, "environment", "unknown", codeOf(error) === "MODULE_NOT_FOUND" ? "package-unresolved" : "package-unverified", "Package version could not be observed.");
    }
  }
  if (windows && supported) {
    try { windowsApi(); add("native.windows", "environment", "pass", "native-available", "The production Windows native dependency loaded."); }
    catch { add("native.windows", "environment", "fail", "native-unavailable", "The production Windows native dependency did not load.", {}, "Reinstall for Windows x64 under a supported host Node."); }
  }

  const pins = new Map<string, ServerBuild>();
  if (supported) for (const name of ["pi-better-subagents", "pi-better-background-tasks"]) {
    const manifest = packagePaths.get(name);
    const id = `artifact.${name}`;
    if (!manifest) { add(id, "artifact", "not-tested", "package-required", "Skipped because its consumer package could not be located."); continue; }
    let phase = "pin";
    try {
      const pin = readJson(join(dirname(manifest), "runtime-client", "artifacts", `${target}.json`));
      const expected = version(readJson(manifest).dependencies?.["pi-better-server"]);
      phase = "server-version";
      const server = createRequire(manifest).resolve("pi-better-server/package.json");
      const installed = version(readJson(server).version);
      if (!expected || installed !== expected || pin.build?.serverVersion !== expected || pin.build?.platform !== target) throw new Error("Pin differs");
      phase = "archive";
      let remainingBytes = 32 * mib;
      const bytes = readPackagedServerArchive(dirname(server), target as RuntimePlatform, path => {
        const part = readBytes(path, remainingBytes);
        remainingBytes -= part.length;
        return part;
      });
      const { build } = decodeServerArtifact({ ...pin, bytes });
      pins.set(name, build);
      add(id, "artifact", "pass", "pin-and-archive-verified", "The pinned archive passed the production integrity decoder.",
        { server: build.serverVersion, node: build.nodeVersion, pi: build.piSdkVersion, protocol: build.protocolVersion });
    } catch (error) {
      const missing = ["ENOENT", "MODULE_NOT_FOUND"].includes(codeOf(error) ?? "");
      add(id, "artifact", "fail", `${phase}-${missing ? "missing" : "invalid"}`, `Cannot verify the managed runtime ${phase}.`, {},
        "Reinstall the matching task package and its pinned Server dependency together.");
    }
  }

  const cacheChecks: string[] = [];
  const verifiedCaches: { id: string; root: string }[] = [];
  for (const { role, path } of localRuntimeRootCandidates(agentDir)) {
    const id = `cache.${role}`;
    cacheChecks.push(id);
    const root = inspectPath(id, "cache", path, () => checkLocalRuntimeRoot(path));
    if (!root) continue;
    const layout = inspectPath(`${id}.layout`, "cache", root, () => {
      return ["locks", "releases"].every(name => {
        const dir = join(root, name);
        if (windows) { ensureWindowsDirectory(dir, false); return true; }
        return checkDirectory(dir, false);
      });
    });
    if (!layout) { if (windows) cacheChecks.push(`${id}.layout`); continue; }
    verifiedCaches.push({ id, root });
    const size = footprint(join(root, "releases"));
    add(`${id}.footprint`, "footprint", size.partial ? "warn" : "pass", "retained-release-bytes", "Logical bytes sampled under releases.", size);
  }

  const budgets = () => {
    const deadline = performance.now() + 500;
    let remaining = 2048;
    return () => { if (--remaining < 0 || performance.now() > deadline) throw new InspectionLimit(); };
  };
  function tree(path: string, names?: readonly string[]) {
    if (windows) { ensureWindowsDirectory(path, false); checkWindowsContents(path, names, budgets()); return true; }
    return checkDirectory(path, false);
  }
  const observedExecutables = [process.execPath];
  let cachedNode: { root: string; node: string } | undefined;
  for (const { id, root } of verifiedCaches) {
    for (const build of new Map([...pins.values()].map(build => [build.contentId, build])).values()) {
      const releasePath = join(root, "releases", build.contentId);
      const releaseId = `${id}.release${pins.size > 1 && new Set([...pins.values()].map(value => value.contentId)).size > 1 ? `.${build.contentId.slice(0, 12)}` : ""}`;
      if (!inspectPath(releaseId, "release", releasePath, () => tree(releasePath, []))) continue;
      try {
        const manifest = join(releasePath, "runtime.json");
        const archive = join(releasePath, "artifact.gz");
        if (windows) { checkWindowsFile(manifest); checkWindowsFile(archive); }
        const bytes = readBytes(archive, 32 * mib);
        const staged = readStagedRuntime(manifest, readJson);
        const decoded = decodeServerArchive(bytes);
        if (staged.build.contentId !== build.contentId || decoded.build.contentId !== build.contentId) throw new Error("Release identity differs");
        const distribution = nodeDistribution(build.platform, build.nodeVersion, build.nodeIntegrity);
        const node = join(releasePath, distribution.nodePath);
        if (windows) checkWindowsFile(node);
        if (!checkDirectory(dirname(node), false) || digest(readBytes(node, 128 * mib)) !== distribution.executableSha256) throw new Error("Node integrity differs");
        cachedNode ??= { root, node };
        add(`${releaseId}.integrity`, "release", "pass", "release-node-verified", "Cached release identity, archive and pinned Node passed. The dependency closure has its own startup check.");
      } catch (error) {
        add(`${releaseId}.integrity`, "release", "fail", codeOf(error) === "ENOENT" ? "cache-file-missing" : "cache-integrity-invalid",
          "The retained release identity, archive or Node could not be validated.", {}, "Keep the failing cache for inspection and review recovery with your maintainer.");
      }
    }
  }
  const agent = inspectPath("state.agent", "state", agentDir, () => tree(agentDir, []));
  // On Windows only these agent-state names participate in the production check.
  if (agent && windows) inspectPath("state.admission", "state", agentDir, () => tree(agentDir, readOnlyRuntimeAgentStateNames));
  const registrationPath = join(agentDir, "server-registration-v1.json");
  let registration: ReturnType<typeof readRuntimeRegistration> | undefined;
  if (agent) registration = inspectPath("state.registration", "registration", agentDir, () => {
    lstatSync(registrationPath);
    try { return readRuntimeRegistration(realpathSync(agentDir), readJson, path => {
      if (windows) ensureWindowsDirectory(path, false);
      else if (!checkDirectory(path, false)) throw new RuntimeDirectoryError("unsafe-object", "Unverified transport", path);
    }); }
    catch (error) {
      if (error instanceof WindowsDirectoryError || error instanceof InspectionLimit) throw error;
      throw new RuntimeDirectoryError("unsafe-object", "Invalid registration", registrationPath);
    }
  });
  else add("state.registration", "registration", "not-tested", "agent-directory-required", "Skipped because the agent directory is absent or unverified.");
  const registeredTransport = registration?.serverDir;
  const configuredTransport = resolve(process.env.PI_SERVER_DIR ?? join(agentDir, "server"));
  const transport = registeredTransport ?? configuredTransport;
  const transportSafe = inspectPath("state.transport", "transport", transport, () => {
    socketPathFor(transport);
    return tree(transport);
  });
  const durable = runtimeDurablePath(agentDir);
  inspectPath("state.durable", "state", durable, () => tree(durable));

  const temp = inspectPath("direct.temp", "direct", tmpdir(), () => windows ? verifiedWindowsTemp(tmpdir()) : realpathSync(tmpdir()));
  if (temp) for (const name of runtimeTemporaryNames) {
    const root = join(temp, name);
    inspectPath(`state.temp.${name}`, "state", root, () => tree(root));
  }
  const subagentsDir = packagePaths.get("pi-better-subagents");
  const piManifest = packagePaths.get("@earendil-works/pi-coding-agent");
  let modes: ReturnType<typeof readRuntimeModeSnapshot> | undefined;
  try {
    modes = readRuntimeModeSnapshot(agentDir, path => {
      if (windows && lstatSync(path, { throwIfNoEntry: false })) checkWindowsFile(path);
      return readJson(path);
    });
  } catch { /* An unreadable settings document cannot establish the saved modes. */ }
  const processProfile = options.runtimeProfile;
  if (processProfile) {
    add("execution.profile", "managed", processProfile.managed === "unavailable" ? "warn" : processProfile.managed === "pending" ? "unknown" : "pass",
      processProfile.managed, "Startup capabilities for this Pi process. New execution settings take effect in a new process.", {
        enabled: processProfile.enabled, unavailable: processProfile.unavailable,
        ...(processProfile.failure && launchEvidence(processProfile.failure)),
      });
  }
  const embedded = processProfile?.embedded;
  const upgrade = options.embeddedUpgrade;
  if (upgrade) {
    const descriptions: Record<string, string> = {
      current: "This foreground is serving the installed build.",
      "install-unverified": "The installed candidate could not be verified. Complete the update or reinstall the matching packages.",
      checking: "This foreground is checking the installed build.",
      blocked: "This foreground could not verify or complete the handoff. The previous runtime remains serving.",
      "awaiting-answer": "The current runtime remains serving while the shared review awaits an answer.",
      declined: "The shared review declined this candidate. The current runtime remains serving.",
      unanswered: "The shared review closed without an answer. The current runtime remains serving.",
      ready: "The candidate passed preflight in this foreground.",
      "restart-required": "Start a new Pi process to use this verified build. This foreground does not support live handoff.",
      deferred: "This foreground deferred handoff and is still serving the original build.",
      switched: "This foreground switched to the verified build.",
    };
    const id = (value: string | null) => value && /^[a-f0-9]{64}$/.test(value) ? value : null;
    const status = Object.hasOwn(descriptions, upgrade.status) ? upgrade.status : "checking";
    const handoffDetails: Record<string, string> = {
      "serving-unavailable": "The serving Embedded host became unavailable before handoff.",
      "replacement-start-failed": "The replacement Embedded host could not be staged.",
      "replacement-incompatible": "The replacement Embedded host has incompatible scope or capabilities.",
      "subscription-restore-failed": "The replacement Embedded host could not restore its verified subscriptions.",
      "subscription-changed": "A subscription scope changed while the replacement Embedded host was staging.",
      "recipient-changed": "The Subagent recipient changed while the replacement Embedded host was staging.",
      "candidate-unverified": "The candidate could no longer be verified for activation.",
      "activation-failed": "The Embedded host could not complete activation.",
    };
    const cause = status === "blocked" && upgrade.handoffCause && Object.hasOwn(handoffDetails, upgrade.handoffCause) ? upgrade.handoffCause : undefined;
    add("execution.embedded.upgrade", "embedded-upgrade", status === "blocked" ? "fail"
      : ["current", "ready", "switched"].includes(status) ? "pass" : "warn", status, descriptions[status]!, {
      installedBuild: id(upgrade.installedBuild), servingBuild: id(upgrade.servingBuild),
      installedServerVersion: version(upgrade.serverVersion), restartRequired: status === "restart-required",
      advisoryRisks: upgrade.risks.filter(risk => risk === "supervisor-recipient-unverified"),
    });
    if (cause) add("execution.embedded.upgrade.handoff", "embedded-upgrade", "fail", cause, handoffDetails[cause]!);
    add("execution.embedded.upgrade.install", "embedded-upgrade", upgrade.installedBuild ? "pass" : "unknown",
      upgrade.installedBuild ? "commit-verified" : "commit-unverified", "Verification of the installed runtime package generation.", {},
      upgrade.installedBuild ? undefined : "Complete the Pi npm update or explicitly reinstall matching packages.");
    for (const check of upgrade.required) {
      if (!["policy", "abi", "sdk", "capabilities", "ownership", "durable"].includes(check.id)) continue;
      add(`execution.embedded.upgrade.${check.id}`, "embedded-upgrade", check.status, `required-${check.status}`,
        `Required Embedded upgrade check for ${check.id} in this Pi process.`, {}, check.status === "pass" ? undefined
          : "Inspect this foreground's startup, permissions and active owners before attempting handoff.");
    }
  }
  if (embedded) {
    const contract = embedded.contract;
    const refusal = embedded.compatibilityRefusal;
    add("execution.embedded", "embedded", embedded.coordination === "shared" ? "pass" : "warn",
      embedded.coordination === "shared" ? "embedded-shared" : "embedded-unavailable",
      refusal?.cause === "unsupported-schema" ? "The shared Background database uses an unsupported storage schema. Its records were left in place."
        : refusal?.cause === "incompatible-layout" ? "The database is outside the supported shared Background layout. Its records were left in place."
        : "Process-local Background host and coordination contract.", {
        host: "embedded", coordination: embedded.coordination, pid: embedded.pid ?? null, instanceId: embedded.instanceId ?? null,
        retainedGeneration: embedded.generation ? basename(dirname(embedded.generation)) === "releases"
          ? basename(embedded.generation) : basename(dirname(dirname(embedded.generation))) : null,
        serverVersion: embedded.serverVersion ?? null,
        serverIdentity: embedded.serverIdentity ?? null,
        migration: contract ? "none" : refusal?.migration ?? "not-attempted",
        ...(contract && { ...contract, observedSchema: contract.storageSchema, supportedSchema: contract.storageSchema }),
        ...(refusal && { refusalCause: refusal.cause, observedSchema: refusal.observedSchema, supportedSchema: refusal.supportedSchema }),
        ...(embedded.refusal && launchEvidence(embedded.refusal)),
      });
    if (embedded.coordination === "shared") {
      add("execution.embedded.owners", "embedded", embedded.owners ? "pass" : "unknown", embedded.owners ? "reservation-owners" : "owners-unavailable",
        "Execution owners recorded by the active Background reservations.", {
          owners: embedded.owners?.map(({ instanceId, pid, status }) => `${pid}/${instanceId}/${status}`) ?? null,
        });
      for (const [capability, { state, reason }] of Object.entries(embedded.activity ?? {})) {
        const failure = reason?.match(/\b(coordination-compatibility|permission-unavailable|store-busy|runtime-unhealthy|runtime-overloaded)\b/)?.[1];
        const observation = capability.startsWith("observation-");
        add(`execution.embedded.${capability}`, "embedded", reason ? "warn" : "pass", failure ?? state,
          observation && state === "restart-required" && reason ? reason : `Embedded ${capability} activity in this Pi process.`,
          { capability, state, ...(observation && { restartRequired: state === "restart-required" }) });
      }
    }
  }
  for (const [component, label, suffix] of [["subagents", "Subagents", ""], ["backgroundTasks", "Background Tasks", ".background-tasks"]] as const) {
    const selection = modes?.[component];
    if (selection) {
      const { requestedMode, effectiveMode, source: modeSource } = selection;
      // Keep the v1 Subagents mode and settings-origin fields for existing consumers.
      const source = modeSource === "default" ? "product-default" : modeSource === "component" && component === "subagents" && modes?.subagentsLegacy
        ? "legacy-settings" : "harness-settings";
      add(`direct.mode${suffix}`, "direct", "pass", "mode-resolved", `Saved ${label} execution mode.`,
        { mode: effectiveMode, source, requestedMode, effectiveMode, modeSource });
    } else {
      add(`direct.mode${suffix}`, "direct", "unknown", "settings-unverified", `Could not read the saved ${label} execution mode.`);
    }
    const observed = options.runtimeModes?.find(status => status.version === 1 && status.component === component);
    if (observed) {
      const restartRequired = observed.restartRequired || (selection ? selection.requestedMode !== observed.requestedMode || selection.effectiveMode !== observed.effectiveMode || selection.source !== observed.source : null);
      add(`execution.process${suffix}`, "direct", "pass", "process-mode", `${label} process mode.`, {
        requestedMode: observed.requestedMode, effectiveMode: observed.effectiveMode, source: observed.source,
        backend: observed.backend ?? null, restartRequired,
      });
    }
    for (const backend of ["managed", "direct"] as const) {
      const info = observed?.backends?.[backend];
      const availability = info?.availability;
      const id = `execution.${backend}${suffix}`;
      if (availability?.status === "unavailable") {
        add(id, backend, "warn", "backend-unavailable", `${label} observed a backend failure.`, launchEvidence(availability.failure));
      } else if (availability?.status === "available") {
        add(id, backend, "pass", "backend-observed", `${label} verified backend availability.`);
      } else {
        add(id, backend, "not-tested", "no-backend-observation", `${label} has no observation for this backend.`,
          typeof info?.supported === "boolean" ? { supported: info.supported } : {});
      }
    }
    if (observed?.backend === "direct" && observed.fallback) {
      add(`auto.fallback${suffix}`, "direct", "pass", "fallback-observed", `${label} selected Direct after a classified startup failure.`,
        { backend: "direct", ...launchEvidence(observed.fallback) });
    } else {
      add(`auto.fallback${suffix}`, "direct", "unknown", "no-launch-receipt",
        `Auto requires an eligible Managed failure before submission and verified shared state. Doctor did not observe a ${label} fallback receipt.`);
    }
  }
  let directLauncher: string | undefined;
  let directBootstrap: string | undefined;
  if (subagentsDir) {
    const base = dirname(subagentsDir);
    directBootstrap = join(base, "child-runtime.mjs");
    try {
      if (windows && piManifest) {
        directLauncher = windowsPiLauncher(() => dirname(piManifest));
      } else if (!windows) {
        directLauncher = (process.env.PATH ?? "/usr/bin:/bin").split(delimiter).slice(0, 64).map(dir => resolve(dir, "pi")).find(path => {
          try { accessSync(path, constants.X_OK); return lstatSync(realpathSync(path)).isFile(); }
          catch { return false; }
        });
      }
    } catch { /* A missing or malformed launcher is handled below. */ }
  }
  add("direct.launcher", "direct", directLauncher ? "pass" : "unknown", directLauncher ? "launcher-resolved" : "launcher-unresolved",
    "Foreground worker launcher resolution.", { kind: windows ? "sdk-bin" : "path-pi" }, undefined, directLauncher && !windows ? "inferred" : undefined);
  add("direct.eligibility", "direct", "not-tested", "request-specific", "Direct requires a live foreground. Workflow assignments, continuation and nested delegation require Managed. Model, tool and permission preflight depends on the requested launch.");

  async function probe(id: string, parent: string, file: string, args: string[]) {
    try {
      const run = operations.runProbeProcess ?? probeProcess;
      const outcome = await probePrivateStorage(parent, (cwd, env) => run(file, args, cwd, env, options.signal));
      add(id, "probe", outcome.reason === "exited-zero" ? "pass" : outcome.reason === "cancelled" ? "not-tested" : "fail",
        outcome.reason, "Ran a bounded launcher check in private disposable storage.");
      if (!outcome.cleanup) add(`${id}.cleanup`, "probe", "warn", "cleanup-incomplete", "The disposable probe directory could not be removed.");
      return outcome.reason;
    } catch { add(id, "probe", "fail", "storage-refused", "Could not safely create disposable probe storage."); }
  }
  let executionStop: "prior-os-denial" | "prior-execute-access-refusal" | undefined;
  if (options.probe && !options.signal?.aborted) {
    const cache = externalCommand ? undefined : (cachedNode && verifiedCaches.find(candidate => candidate.root === cachedNode?.root)) ?? verifiedCaches.at(0);
    if (cache && windows) {
      let cleanupFailed = false;
      try {
        probeWindowsRuntimeLayout(cache.root, join(cache.root, "locks"), join(cache.root, "releases"), () => { cleanupFailed = true; });
        add("probe.managed-layout", "probe", "pass", "layout-probe-passed", "The production NTFS write, execute-access and rename checks passed.");
      } catch (error) {
        if (error instanceof WindowsExecuteAccessError) {
          const denied = [5, 577, 1260, 1314].includes(error.win32Code);
          executionStop = denied ? "prior-os-denial" : "prior-execute-access-refusal";
          add("probe.managed-layout", "probe", "fail", denied ? "os-execution-denied" : "execute-access-unverified",
            "Windows refused to open the disposable probe file for execute access.", { win32Code: error.win32Code }, rootRemedy);
        } else {
          const result = directoryProblem(error, cache.root);
          add("probe.managed-layout", "probe", "fail", result.reason, "The production NTFS layout probe refused this cache.", result.evidence, result.remedy);
        }
        cachedNode = undefined;
      }
      if (cleanupFailed) add("probe.managed-layout.cleanup", "probe", "warn", "cleanup-incomplete", "The disposable layout probe directory could not be removed.");
    }
    if (cachedNode && cache && !options.signal?.aborted) {
      observedExecutables.push(cachedNode.node);
      if (await probe("probe.managed-node", cache.root, cachedNode.node, ["--version"]) === "os-execution-denied") executionStop = "prior-os-denial";
    } else add("probe.managed-node", "probe", "not-tested", executionStop ?? "verified-cache-required",
      executionStop ? "Skipped after Windows refused execute access." : "A verified cached executable and layout are required for the Managed process probe.");
    if (executionStop) add("probe.direct-launcher", "probe", "not-tested", executionStop, "Stopped process probes after the operating system refused execute access.");
    else if (temp && !options.signal?.aborted) {
      // Use the Direct worker bootstrap only for the known SDK's version command.
      // A PATH wrapper can run arbitrary code, so a different launcher is left untested.
      let sdkBin: string | undefined;
      try {
        if (piManifest) {
          const pkg = readJson(piManifest), root = dirname(piManifest);
          const entry = typeof pkg.bin === "string" ? pkg.bin : pkg.bin?.pi;
          const resolved = realpathSync(join(root, entry));
          const local = relative(realpathSync(root), resolved);
          if (!isAbsolute(local) && local.split(sep).every(part => part !== "..")) sdkBin = resolved;
        }
        if (sdkBin && directLauncher && realpathSync(directLauncher) === sdkBin && directBootstrap) {
          if (windows) { checkWindowsFile(sdkBin); checkWindowsFile(directBootstrap); }
          else if (!checkDirectory(dirname(sdkBin), false) || !checkDirectory(dirname(directBootstrap), false)
            || [sdkBin, directBootstrap].some(path => {
              const stat = lstatSync(path);
              return !stat.isFile() || (stat.uid !== 0 && stat.uid !== process.getuid?.()) || (stat.mode & 0o022) !== 0;
            })) sdkBin = undefined;
        } else sdkBin = undefined;
      } catch { sdkBin = undefined; }
      const tempParent = join(temp, "pi-better-subagents");
      let directParent: string | undefined = temp;
      try {
        const stat = lstatSync(tempParent);
        directParent = stat.isDirectory() && (windows ? isPrivateRuntimePath(tempParent, stat) : stat.uid === process.getuid?.() && (stat.mode & 0o022) === 0) ? tempParent : undefined;
      } catch (error) { if (codeOf(error) !== "ENOENT") directParent = undefined; }
      if (sdkBin && directBootstrap && directParent) {
        if (windows && /\.exe$/i.test(sdkBin)) observedExecutables.push(sdkBin);
        if (await probe("probe.direct-launcher", directParent, process.execPath, [directBootstrap, sdkBin, "--version"]) === "os-execution-denied") executionStop = "prior-os-denial";
      } else add("probe.direct-launcher", "probe", "not-tested", "verified-launcher-and-storage-required", "Skipped because the canonical SDK launcher or existing Direct storage could not be verified.");
    } else add("probe.direct-launcher", "probe", "not-tested", "verified-temp-required", "Skipped because temporary storage is unverified or collection was cancelled.");
  } else add("probe", "probe", "not-tested", options.probe ? "cancelled" : "opt-in-required", "Active checks require an explicit --probe.");
  if (windows && executionStop) {
    add("policy.applocker", "execution-policy", "not-tested", executionStop, "Skipped launching the policy reader after an execution refusal.");
    add("policy.code-integrity", "execution-policy", "not-tested", executionStop, "Skipped launching the policy reader after an execution refusal.");
  } else if (windows) {
    const policy = await observeWindowsPolicy(observedExecutables, options.signal, operations.executePolicyCommand, temp);
    for (const [index, name] of ["applocker", "code-integrity"].entries()) {
      const result = policy[index];
      add(`policy.${name}`, "execution-policy", result === "denial" || result === "audit" ? "warn" : "unknown", `policy-${result}`,
        "Checked recent events for observed executables. A missing match leaves policy unknown.", { lookbackMinutes: 5, maximumEvents: 32 });
    }
  } else add("policy", "execution-policy", "unknown", "policy-evidence-unavailable", "Operating-system execution policy was not independently observed.");
  let ownerVerified = false;
  if (transportSafe && registeredTransport && !(executionStop && process.platform === "darwin")) {
    try {
      if (!windows) {
        const lock = join(transport, "daemon-owner");
        if (lstatSync(lock, { throwIfNoEntry: false }) && (!checkDirectory(lock, false) || !isPrivateRuntimePath(lock, lstatSync(lock)))) throw new Error("Unverified owner directory");
        const socket = socketPathFor(transport);
        const stat = lstatSync(socket, { throwIfNoEntry: false });
        if (stat && (!stat.isSocket() || stat.uid !== process.getuid?.())) throw new Error("Unverified socket");
      }
      const owner = inspectDaemonOwner(transport);
      ownerVerified = owner.status === "live" && ownerIdentityVerified(owner.owner);
      add("managed.owner", "owner", ownerVerified ? "pass" : owner.status === "missing" || owner.status === "dead" ? "warn" : "unknown",
        ownerVerified ? "owner-verified" : `owner-${owner.status}`, "Inspected the registered transport owner without claiming it.");
    } catch { add("managed.owner", "owner", "unknown", "owner-unverified", "The transport owner could not be verified."); }
  } else if (transportSafe && registeredTransport && executionStop) {
    add("managed.owner", "owner", "not-tested", executionStop, "Skipped launching the owner reader after an execution refusal.");
  } else add("managed.owner", "owner", "not-tested", "verified-registration-required", "Skipped because the registered transport is absent or unverified.");
  if (ownerVerified && registration && pins.size && !options.signal?.aborted) {
    const distinct = new Map([...pins].map(([name, build]) => [name, build]));
    const receipts = new Map<string, Promise<unknown>>();
    for (const [name, build] of distinct) {
      try {
        let receipt = receipts.get(build.contentId);
        if (!receipt) {
          receipt = runtimeStatus(socketPathFor(transport), registration.agentDir, { build });
          receipts.set(build.contentId, receipt);
        }
        await receipt;
        add(`managed.ipc.${name}`, "ipc", "pass", "compatible-service", "The verified running owner answered the production status handshake.");
      } catch (error) {
        const mismatch = error instanceof Error && error.message.startsWith("capability-mismatch:");
        add(`managed.ipc.${name}`, "ipc", mismatch ? "fail" : "unknown", mismatch ? "capability-mismatch" : "no-verified-status",
          "The registered service did not return a compatible status.");
      }
    }
  } else add("managed.ipc", "ipc", "not-tested", "verified-owner-and-pin-required", "Skipped because a verified owner and artifact pin are required.");

  for (const [name, manifest] of packagePaths) {
    if (name.startsWith("@")) continue;
    const size = footprint(dirname(manifest));
    add(`footprint.${name}`, "footprint", size.partial ? "warn" : "pass", "package-bytes", "Logical package bytes sampled.", size);
  }
  const failures = checks.filter(check => check.status === "fail");
  const cacheBlocked = cacheChecks.length > 0 && cacheChecks.filter(id => !id.endsWith(".layout")).every(id =>
    failures.some(check => check.id === id || check.id === `${id}.layout`));
  const primaryBlockers = failures.filter(check => check.stage !== "cache" || cacheBlocked).map(check => check.id);
  return { schemaVersion: 1, redacted: true, mode: options.probe ? "probe" : "passive", primaryBlockers, checks };
}

export function formatDoctorReport(report: Awaited<ReturnType<typeof collectDoctorReport>>) {
  return [`Runtime Doctor v${report.schemaVersion} (${report.mode}, redacted)`,
    `Primary blockers: ${report.primaryBlockers.join(", ") || "none observed"}`,
    ...report.checks.map(({ id, status, reason, detail, evidence, remedy }) => {
      const fields = Object.entries(evidence).map(([key, value]) => `${key}=${value}`).join(" ");
      return `[${status}] ${id} (${reason}) ${detail}${fields ? ` ${fields}` : ""}${remedy ? `\n  ${remedy}` : ""}`;
    })].join("\n");
}
