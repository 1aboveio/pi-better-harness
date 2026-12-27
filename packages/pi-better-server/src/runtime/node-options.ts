import { isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";

const installerPreload = "PI_SERVER_INSTALLER_PRELOAD";
const npmCredentialName = /^(?:npm_token|npm_auth_token|node_auth_token|npm_config_(?:(?:\/\/.+:)?(?:_auth(?:token)?|_password|username)|key))$/i;
const npmNetworkUrlName = /^(?:(?:npm_config_)?(?:(?:https?|all)[_-])?proxy|npm_config_(?:@[^:]+:)?registry)$/i;

function hasNpmCredential(key: string, value: string | undefined): boolean {
  if (npmCredentialName.test(key)) return true;
  if (!npmNetworkUrlName.test(key) || !value?.includes("@")) return false;
  const url = URL.parse(value);
  // Some proxy consumers also accept user:password@host without a scheme.
  const proxyOrRegistry = url?.host ? url : URL.parse(`http://${value.trim().replace(/^\/\//, "")}`);
  return Boolean(proxyOrRegistry?.username || proxyOrRegistry?.password);
}

function isInstallerPreload(specifier: string, designated?: string): boolean {
  if (designated && specifier === designated) return true;
  let path = specifier;
  if (specifier.startsWith("file:")) {
    try { path = fileURLToPath(specifier); }
    catch { return false; }
  }
  if (!isAbsolute(path)) return false;
  if (process.platform === "win32") path = path.replaceAll("\\", "/");
  return /\/\.tmp\/pi-update-use-cached-node-\d{8}\.mjs$/.test(path);
}

function installerPreloadIndices(args: string[], designated?: string): Set<number> {
  const removed = new Set<number>();
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    const inline = /^(?:--import|--require)=(.*)$/s.exec(arg);
    if (inline) {
      if (isInstallerPreload(inline[1]!, designated)) removed.add(index);
    } else if (arg === "--import" || arg === "--require" || arg === "-r") {
      if (isInstallerPreload(args[index + 1] ?? "", designated)) {
        removed.add(index);
        removed.add(index + 1);
      }
      index++;
    }
  }
  return removed;
}

function filterNodeOptions(options: string, designated?: string): string {
  // Node splits NODE_OPTIONS on spaces outside double quotes. Inside quotes,
  // backslash escapes the next character. Keep the original spelling of retained tokens.
  const tokenPattern = /(?:[^" ]|"(?:[^"\\]|\\[\s\S])*")+/g;
  const raw = options.match(tokenPattern) ?? [];
  // Leave malformed quoting to Node rather than rewriting it into valid arguments.
  if (options.replaceAll(tokenPattern, "").replaceAll(" ", "")) return options;
  const args = raw.map(token => token.replaceAll(/"((?:[^"\\]|\\[\s\S])*)"/g, (_, quoted: string) => quoted.replaceAll(/\\([\s\S])/g, "$1")));
  const removed = installerPreloadIndices(args, designated);
  return removed.size ? raw.filter((_, index) => !removed.has(index)).join(" ") : options;
}

/** Keep installer-scoped Node preloads and npm credentials out of managed children. */
export function managedNodeLaunch(inherited: NodeJS.ProcessEnv = process.env, execArgv: string[] = []) {
  const env = { ...inherited };
  // Windows child processes match environment names without regard to case.
  const windows = process.platform === "win32";
  const envName = (key: string) => windows ? key.toUpperCase() : key;
  const keys = Object.keys(env);
  const marker = windows ? keys.filter(key => envName(key) === installerPreload).sort()[0] : installerPreload;
  const designated = marker === undefined ? undefined : env[marker];
  for (const key of keys) {
    if (envName(key) === installerPreload || hasNpmCredential(key, env[key])) delete env[key];
    else if (envName(key) === "NODE_OPTIONS" && env[key] !== undefined) env[key] = filterNodeOptions(env[key], designated);
  }
  const removed = installerPreloadIndices(execArgv, designated);
  return { env, execArgv: removed.size ? execArgv.filter((_, index) => !removed.has(index)) : execArgv };
}
