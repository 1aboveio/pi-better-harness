import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
// @ts-expect-error The shared npm pack parser is a JavaScript build helper.
import { selectPackedResult } from "../../../scripts/npm-pack-result.mjs";
import { discoverAndLoadExtensions, type ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** Load both packed extension entries with normal sibling dependency resolution. */
export function installedHarnessFixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-goal-installed-harness-")));
  const repo = fileURLToPath(new URL("../../../", import.meta.url));
  try {
    // Host and external libraries resolve through the fixture's parent.
    symlinkSync(join(repo, "node_modules"), join(root, "node_modules"), "dir");
    const modules = join(root, "project", "node_modules");
    for (const name of ["pi-better-harness", "pi-better-subagents"]) {
      const output = execFileSync("npm", ["pack", "--ignore-scripts", "--json", "--pack-destination", root, "-w", name], {
        cwd: repo, encoding: "utf8", stdio: "pipe",
      });
      const packed = selectPackedResult(output);
      if (!packed?.filename) throw new Error(`npm pack did not return a tarball for ${name}`);
      const installed = join(modules, name);
      mkdirSync(installed, { recursive: true });
      execFileSync("tar", ["-xzf", join(root, packed.filename), "--strip-components=1", "-C", installed], { stdio: "pipe" });
    }
    return { root, installed: join(modules, "pi-better-harness"), subagents: join(modules, "pi-better-subagents/index.ts"),
      cleanup: () => rmSync(root, { recursive: true, force: true }) };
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

export function harnessProducerSource(installed: string): string {
  const manifest = JSON.parse(readFileSync(join(installed, "package.json"), "utf8")) as { pi: { extensions: string[] } };
  const entry = manifest.pi.extensions.find((path) => path === "extensions/subagents/index.ts");
  if (!entry) throw new Error("Installed harness does not expose its subagents extension");
  return join(installed, entry);
}
