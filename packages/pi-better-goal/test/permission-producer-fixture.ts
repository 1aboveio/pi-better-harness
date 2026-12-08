import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
// @ts-expect-error The shared npm pack parser is a JavaScript build helper.
import { selectPackedResult } from "../../../scripts/stage-harness-dependencies.mjs";
import { discoverAndLoadExtensions, type ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** Exercise the shipped staging script and npm bundle without touching workspace dependencies or running sync hooks. */
export function installedHarnessFixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-goal-installed-harness-")));
  const repo = fileURLToPath(new URL("../../../", import.meta.url));
  try {
    cpSync(join(repo, "packages"), join(root, "packages"), {
      recursive: true, filter: (source) => basename(source) !== "node_modules",
    });
    mkdirSync(join(root, "scripts"));
    for (const file of ["stage-harness-dependencies.mjs", "build-harness-foreground.mjs"]) {
      cpSync(join(repo, "scripts", file), join(root, "scripts", file));
    }
    const env = { ...process.env, npm_config_ignore_scripts: "true" };
    // Staging now includes the router's third-party Ollama dependency. Make
    // installed external dependencies available before assembling the bundle;
    // bundled first-party packages still become real extracted files below.
    symlinkSync(join(repo, "node_modules"), join(root, "node_modules"), "dir");
    execFileSync(process.execPath, [join(root, "scripts/stage-harness-dependencies.mjs")], {
      cwd: root, env, stdio: "pipe",
    });
    const output = execFileSync("npm", ["pack", "--ignore-scripts", "--json", "--pack-destination", root], {
      cwd: join(root, "packages/pi-better-harness"), env, encoding: "utf8", stdio: "pipe",
    });
    const packed = selectPackedResult(output);
    if (!packed?.filename) throw new Error("npm pack did not return the harness tarball filename");
    execFileSync("tar", ["-xzf", join(root, packed.filename), "-C", root], { stdio: "pipe" });
    // The SDK host and external libraries resolve through the link above.
    return { root, installed: join(root, "package"), cleanup: () => rmSync(root, { recursive: true, force: true }) };
  } catch (error) {
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
}

export async function registeredProducerTools(source: string, cwd: string): Promise<ReturnType<ExtensionAPI["getAllTools"]>> {
  const agentDir = join(cwd, "agent");
  mkdirSync(agentDir, { recursive: true });
  const loaded = await discoverAndLoadExtensions([source], cwd, agentDir);
  if (loaded.errors.length) throw new Error(JSON.stringify(loaded.errors));
  return loaded.extensions.flatMap((extension) => [...extension.tools.values()].map((tool) => ({
    name: tool.definition.name, description: tool.definition.description,
    parameters: tool.definition.parameters, sourceInfo: tool.sourceInfo, exposure: "direct" as const,
  })));
}

export function bundledProducerSource(installed: string): string {
  const manifest = JSON.parse(readFileSync(join(installed, "package.json"), "utf8")) as { pi: { extensions: string[] } };
  const entry = manifest.pi.extensions.find((path) => path === "extensions/subagents/index.ts");
  if (!entry) throw new Error("Installed harness does not expose its subagents extension");
  return join(installed, entry);
}
