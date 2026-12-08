import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { existsSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { join, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { VERSION, type ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default async function (pi: ExtensionAPI) {
  const root = process.env.COEXIST_MODULES!;
  const mailbox = process.env.COEXIST_MAILBOX!;
  const tools = new Map<string, any>();
  const api = new Proxy(pi, { get(target, name) {
    if (name === "registerTool") return (tool: any) => { tools.set(tool.name, tool); target.registerTool(tool); };
    return Reflect.get(target, name);
  } });
  const packages = ["pi-better-background-tasks", "pi-better-subagents"] as const;
  const entries: Array<{ name: string; version: string; entry: string }> = [];
  function add(name: string, dir: string, entry: string) {
    const manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
    entries.push({ name, version: manifest.version, entry });
  }
  const installedEntry = process.env.COEXIST_INSTALLED_ENTRY;
  let generation: unknown, refusal: string | undefined;
  if (installedEntry) {
    try {
      await (await import(pathToFileURL(installedEntry).href)).default(api);
      pi.events.emit("pi-better-harness:runtime-generation-path-v1", { reply(paths: { background: string; subagents: string; root: string; bytes: number; reclaimed: string[] }) {
        generation = { root: paths.root, bytes: paths.bytes, reclaimed: paths.reclaimed };
        add(packages[0], join(paths.background, "../.."), paths.background);
        add(packages[1], join(paths.subagents, ".."), paths.subagents);
      } });
    } catch (error) { refusal = String(error); }
  } else {
    for (const name of packages) {
      const dir = join(root, name);
      const manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
      const entry = realpathSync(join(dir, manifest.pi.extensions[0]));
      await (await import(pathToFileURL(entry).href)).default(api);
      add(name, dir, entry);
    }
  }
  const reply = (name: string, value: unknown) => {
    const path = join(mailbox, name);
    writeFileSync(path + ".tmp", JSON.stringify(value));
    renameSync(path + ".tmp", path);
  };
  pi.on("session_start", async (_event, ctx) => {
    const info = { pid: process.pid, execPath: process.execPath, pi: VERSION, node: process.version,
      owner: { sessionId: ctx.sessionManager.getSessionId(), workspace: ctx.cwd }, entries, generation, refusal };
    reply("ready", info);
    for (let id = 1; id <= 100; id++) {
      const input = join(mailbox, `request-${id}`);
      const deadline = Date.now() + 120_000;
      while (!existsSync(input) && Date.now() < deadline) await delay(30);
      if (!existsSync(input)) break;
      const { tool, params, action } = JSON.parse(readFileSync(input, "utf8"));
      if (action === "quit") break;
      try {
        if (action === "lazy") {
          const dependency = createRequire(entries[0]!.entry).resolve("pi-better-server/package.json");
          const directory = join(dependency, "..");
          const modulePath = join(directory, "src/version.ts");
          const resource = join(entries[0]!.entry, `../../runtime-client/artifacts/${process.platform}-${process.arch}.json`);
          const hash = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
          const marker = { dependencyVersion: JSON.parse(readFileSync(dependency, "utf8")).version, dependency,
            resource, resourceHash: hash(resource), modulePath, moduleHash: hash(modulePath) };
          const cached = Boolean(createRequire(import.meta.url).cache[modulePath]);
          const loaded = await import(pathToFileURL(modulePath).href);
          reply(`reply-${id}`, { ...marker, cached, serverVersion: loaded.SERVER_VERSION });
        } else if (action === "observe") {
          const path = realpathSync(params.path);
          assertPrivateTaskPath(path);
          const { id: taskId, status, callbackOrigin, exitCode } = JSON.parse(readFileSync(path, "utf8"));
          if (taskId !== params.id || callbackOrigin?.sessionId !== params.owner || callbackOrigin?.cwd !== ctx.cwd
              || !["running", "succeeded"].includes(status)) throw new Error("Unrecognized task observation");
          reply(`reply-${id}`, { taskId, status, owner: callbackOrigin, exitCode, path });
        } else {
          const definition = tools.get(tool);
          if (!definition) throw new Error(`No installed tool ${tool}`);
          reply(`reply-${id}`, await definition.execute(`coexistence-${id}`, params, undefined, undefined, ctx));
        }
      } catch (error) { reply(`reply-${id}`, { error: String((error as Error).stack ?? error) }); }
    }
    ctx.shutdown();
  });
  function assertPrivateTaskPath(path: string) {
    if (!path.startsWith(join(process.env.PI_CODING_AGENT_DIR!, "background-direct") + sep)) throw new Error("Task path is outside fixture state");
  }
}
