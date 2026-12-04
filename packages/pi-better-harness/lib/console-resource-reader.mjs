import { readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

function skillRows(skills) {
  const packages = new Map();
  return skills.map(skill => {
    const path = skill.filePath, info = skill.sourceInfo;
    const directory = dirname(path);
    let source = basename(path) === "SKILL.md" ? dirname(directory) : directory;
    if (info?.origin === "package") {
      source = info.source.replace(/^npm:/,"");
      if (info.baseDir) {
        if (!packages.has(info.baseDir)) {
          let name;
          try { name = JSON.parse(readFileSync(join(info.baseDir,"package.json"),"utf8")).name; }
          catch (error) { if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error; }
          packages.set(info.baseDir,name);
        }
        source = packages.get(info.baseDir) || source;
      }
    }
    return {name:skill.name,description:skill.description,path,source};
  });
}

// Load host extensions in a short-lived process so their registration hooks are isolated from HTTP.
async function resources(page) {
  const sdk = await import("@earendil-works/pi-coding-agent");
  const dir = process.env.PI_CODING_AGENT_DIR;
  const settingsManager = sdk.SettingsManager.create(dir,dir);
  settingsManager.setProjectTrusted(false);
  const loader = new sdk.DefaultResourceLoader({cwd:dir,agentDir:dir,settingsManager,
    noExtensions:page === "skills",noSkills:page === "tools",noThemes:true,noPromptTemplates:true,noContextFiles:true});
  await loader.reload();
  if (page === "skills") return skillRows(loader.getSkills().skills);
  const tools = new Map();
  for (const factory of ["Read","Bash","PowerShell","Edit","Write","Grep","Find","Ls"]) {
    const tool = sdk["create" + factory + "ToolDefinition"]?.(dir);
    if (tool) tools.set(tool.name,{name:tool.name,description:tool.description,source:"Built-in",status:"Registered"});
  }
  const builtinNames = new Set(tools.keys());
  const {extensions,errors} = loader.getExtensions();
  if (errors.length) throw Error("Host extension failed to load: " + errors.map(error => error.path).join(", "));
  for (const extension of extensions) {
    for (const [name,tool] of extension.tools) {
      const provider = tool.sourceInfo?.source || extension.path;
      const origin = builtinNames.has(name) ? {source:"Built-in",provider} : {source:provider};
      tools.set(name,{name,description:tool.definition.description,...origin,status:"Registered"});
    }
  }
  return [...tools.values()];
}

try { process.send({rows:await resources(process.argv[2])},() => process.exit(0)); }
catch (error) { process.send({error:error.message},() => process.exit(1)); }
