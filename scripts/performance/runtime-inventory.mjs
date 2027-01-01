import { readFileSync, globSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import { pathToFileURL } from "node:url";

export function discoverRuntimeEntries(root) {
  const read = path => readFileSync(join(root, path), "utf8");
  const workspace = JSON.parse(read("package.json"));
  const entries = new Set();
  const manifests = ["package.json", ...globSync(workspace.workspaces.map(glob => `${glob}/package.json`), { cwd: root })];
  for (const path of manifests) {
    const manifest = JSON.parse(read(path));
    for (const extension of manifest.pi?.extensions ?? []) {
      entries.add(`extension:${posix.join(dirname(path), extension)}`);
    }
    const bins = typeof manifest.bin === "string" ? { [manifest.name]: manifest.bin } : manifest.bin;
    for (const [name, target] of Object.entries(bins ?? {})) {
      entries.add(`bin:${manifest.name}:${name}:${posix.join(dirname(path), target)}`);
    }
  }
  // Include source entries even when they are selected dynamically by a launcher.
  // Generated Server domains have their own runtime entry paths in the inventory.
  const options = { cwd: root,
    exclude: ["**/node_modules/**", "**/dist/**", "**/runtime-client/**", "**/test/**", "**/tests/**", "**/test-support/**"] };
  const workerNames = "{*-worker,worker,*-bootstrap,*-runner,runner,runner.domain,guardian,embedded,task-runtime,console-resource-reader}";
  for (const path of globSync([`packages/**/${workerNames}.{ts,js,mjs,cts,cjs,mts}`, "packages/pi-better-subagents/child-*.ts"], options)) {
    entries.add(`worker:${path.split(/[/\\]/).join("/")}`);
  }
  // Find direct worker URL registrations even when the entry file has an
  // arbitrary name. The file inventory covers computed paths in our launchers.
  for (const path of globSync("packages/**/*.{ts,js,mjs,cts,cjs,mts}", options)) {
    if (/(?:^|\/)(?:scripts|fixtures|generated)\/|\.(?:test|spec)\./.test(path)) continue;
    const calls = read(path).matchAll(/(?:\bnew\s+Worker|\bfork)\([^;\n]*?new URL\(\s*["'](\.[^"']+)["'],\s*import\.meta\.url\)/g);
    for (const [, target] of calls) entries.add(`worker:${posix.join(dirname(path), target)}`);
  }
  return [...entries].sort();
}

export function checkRuntimeInventory(root, manifest) {
  const discovered = new Set(discoverRuntimeEntries(root));
  const registered = new Map();
  const cases = new Set(manifest.cases.map(entry => entry.id));
  for (const [caseId, entries] of Object.entries(manifest.coveredEntries)) {
    if (!cases.has(caseId)) throw new Error(`Unknown covering case: ${caseId}`);
    for (const entry of entries) register(entry, caseId);
  }
  for (const { entries, rationale } of manifest.exemptions) {
    if (typeof rationale !== "string" || !rationale.trim()) throw new Error("Missing runtime exemption rationale");
    for (const entry of entries) register(entry, rationale);
  }
  function register(entry, proof) {
    if (registered.has(entry)) throw new Error(`Duplicate runtime inventory registration: ${entry}`);
    registered.set(entry, proof);
  }
  const uncovered = [...discovered].filter(entry => !registered.has(entry));
  const stale = [...registered.keys()].filter(entry => !discovered.has(entry));
  if (uncovered.length || stale.length) throw new Error([
    ...uncovered.map(entry => `Uncovered runtime entry: ${entry}`),
    ...stale.map(entry => `Stale runtime entry: ${entry}`),
  ].join("\n"));
  return { discovered: discovered.size, covered: [...Object.values(manifest.coveredEntries)].flat().length };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const root = process.argv[2] ?? process.cwd();
  const manifest = JSON.parse(readFileSync(new URL("./runtime-pr-cases.json", import.meta.url), "utf8"));
  console.log(JSON.stringify(checkRuntimeInventory(root, manifest)));
}
