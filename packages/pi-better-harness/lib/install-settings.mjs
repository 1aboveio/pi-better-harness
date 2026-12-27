import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import lockfile from "proper-lockfile";

const HARNESS_PACKAGE = "pi-better-harness";
const PLAN_PACKAGE = "pi-better-plan";

// Pi's resource filters narrow the bundle to Harness-owned extensions while the
// other components keep their own package identities. Everything else in the
// bundled manifest is installed separately, so loading it here would duplicate
// those extensions (Goal, Sandbox, Subagents, ...).
export const harnessExtensionFilters = [
  "extensions/harness-server/index.ts",
  "extensions/task-context/index.ts",
  "extensions/user-proxy/index.ts",
  "extensions/settings/index.ts",
  "extensions/harness-instructions/index.ts",
  "extensions/minimal-output/index.ts",
];

// Match Pi's getAgentDir without requiring the Pi SDK in the standalone installer.
export function defaultAgentDir() {
  const dir = process.env.PI_CODING_AGENT_DIR;
  if (!dir) return join(homedir(), ".pi", "agent");
  if (dir === "~") return homedir();
  if (dir.startsWith("~/") || (process.platform === "win32" && dir.startsWith("~\\"))) return join(homedir(), dir.slice(2));
  return dir.startsWith("file://") ? fileURLToPath(dir) : dir;
}

// Workers can read preferences even when their agent directory is read-only.
export function readHarnessDefaults(agentDir = defaultAgentDir()) {
  try {
    return JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf8")).piBetterHarness ?? {};
  } catch (error) {
    if (error.code === "ENOENT") return {};
    throw error;
  }
}

function settingsPath(local, options) {
  if (options.path) return options.path;
  return local ? resolve(".pi/settings.json") : join(defaultAgentDir(), "settings.json");
}

function packageSource(entry) {
  if (typeof entry === "string") return entry;
  if (entry && typeof entry === "object" && !Array.isArray(entry) && typeof entry.source === "string") return entry.source;
  return undefined;
}

function matchesPackage(entry, packageName) {
  const source = packageSource(entry);
  return source !== undefined && new RegExp(`^npm:${packageName}(?:@.*)?$`).test(source);
}

function assertSettingsShape(settings, path) {
  if (!settings || typeof settings !== "object" || Array.isArray(settings)) {
    throw new Error(`Unexpected Pi settings in ${path}: expected a JSON object`);
  }
  if (settings.packages === undefined) return;
  if (!Array.isArray(settings.packages)) {
    throw new Error(`Unexpected Pi settings in ${path}: "packages" must be an array`);
  }
  for (const entry of settings.packages) {
    if (packageSource(entry) === undefined) {
      throw new Error(`Unexpected Pi settings in ${path}: every package needs a source string`);
    }
  }
}

function parseSettings(text, path) {
  let settings;
  try {
    settings = JSON.parse(text);
  } catch (error) {
    throw new Error(`Cannot parse Pi settings in ${path}: ${error.message}`);
  }
  assertSettingsShape(settings, path);
  return settings;
}

// A missing settings file is normal before the first install. A dangling
// symlink is not: replacing it would silently discard the link, so refuse.
function readSettings(path, { allowMissing = false } = {}) {
  let stat;
  try {
    stat = lstatSync(path);
  } catch (error) {
    if (error.code === "ENOENT") {
      if (allowMissing) return undefined;
      throw new Error(`Pi settings not found at ${path}`);
    }
    throw error;
  }
  let text;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if (error.code === "ENOENT" && stat.isSymbolicLink()) {
      throw new Error(`Refusing to replace dangling Pi settings link at ${path}`);
    }
    throw error;
  }
  return parseSettings(text, path);
}

export function writeDestination(path) {
  let stat;
  try {
    stat = lstatSync(path);
  } catch (error) {
    if (error.code === "ENOENT") return path;
    throw error;
  }
  if (!stat.isSymbolicLink()) return path;
  try {
    return realpathSync(path);
  } catch (error) {
    if (error.code === "ENOENT") {
      throw new Error(`Refusing to replace dangling Pi settings link at ${path}`);
    }
    throw error;
  }
}

export function acquire(path) {
  for (let attempt = 0; attempt < 10; attempt++) {
    try {
      return lockfile.lockSync(path, { realpath: false });
    } catch (error) {
      if (error.code !== "ELOCKED" || attempt === 9) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  }
  throw new Error(`Cannot lock Pi settings at ${path}`);
}

export function registeredHarnessPackages(local, names, options = {}) {
  const packages = readSettings(settingsPath(local, options), { allowMissing: true })?.packages ?? [];
  return names.filter(name => packages.some(entry => matchesPackage(entry, name)));
}

// Read-only validation used before the installer asks Pi to touch settings.
// Returns whether the selected scope already has a Harness registration so the
// caller knows whether a failed filter write introduced an unfiltered one.
export function preflightHarnessInstall(local, options = {}) {
  const path = settingsPath(local, options);
  const settings = readSettings(path, { allowMissing: true });
  return {
    path,
    harnessRegistered: settings?.packages?.some((entry) => matchesPackage(entry, HARNESS_PACKAGE)) ?? false,
  };
}

function mutateSettings(path, allowMissing, mutate) {
  const destination = writeDestination(path);
  let release;
  try {
    release = acquire(path);
  } catch (error) {
    if (error.code === "ENOENT") throw new Error(`Pi settings not found at ${path}`);
    throw error;
  }
  let temp;
  try {
    // Read inside the lock and replace atomically so concurrent Pi writes are
    // never clobbered by a stale snapshot.
    const settings = readSettings(path, { allowMissing }) ?? {};
    const result = mutate(settings);
    temp = join(dirname(destination), `.settings-${randomUUID()}.tmp`);
    writeFileSync(temp, `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    renameSync(temp, destination);
    return result;
  } finally {
    if (temp) rmSync(temp, { force: true });
    release();
  }
}

export function updateHarnessDefault(dir, key, update) {
  mkdirSync(dir, { recursive: true });
  return mutateSettings(join(dir, "settings.json"), true, settings => {
    if (!Object.hasOwn(settings, "piBetterHarness")) settings.piBetterHarness = {};
    const values = settings.piBetterHarness;
    if (!values || typeof values !== "object" || Array.isArray(values)) throw Error("Expected piBetterHarness to be an object.");
    const next = update(values[key]);
    if (next === undefined) delete values[key];
    else values[key] = next;
    return next;
  });
}

export function configureHarnessResources(local, options = {}) {
  const path = settingsPath(local, options);
  mutateSettings(path, false, settings => {
    const packages = settings.packages ?? [];
    const harness = packages.find((entry) => matchesPackage(entry, HARNESS_PACKAGE));
    if (!harness) throw new Error("Pi did not register pi-better-harness");

    const filteredHarness = {
      ...(typeof harness === "object" ? harness : { source: harness }),
      extensions: [...harnessExtensionFilters],
      skills: [],
      prompts: [],
      themes: [],
    };

    // Build the replacement registration first, then retire Plan in the same
    // write. Plan is removed only from the selected scope, and only once the
    // filtered Harness registration is ready to take over.
    settings.packages = [
      ...packages.filter(
        (entry) => !matchesPackage(entry, PLAN_PACKAGE) && !matchesPackage(entry, HARNESS_PACKAGE),
      ),
      filteredHarness,
    ];
  });
}
