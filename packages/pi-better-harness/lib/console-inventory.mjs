import { execFile, fork } from "node:child_process";
import { promisify } from "node:util";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

async function config(dir, file) {
  try { return JSON.parse(await readFile(join(dir,file),"utf8")); }
  catch (error) {
    if (error.code === "ENOENT") return {};
    throw Error("Could not read " + file + " in the agent directory.");
  }
}

async function mcpServers(dir) {
  const {mcpServers = {}} = await config(dir,"mcp.json");
  return Object.entries(mcpServers).map(([name,server]) => {
    const disabled = server?.disabled === true || server?.enabled === false;
    const oauth = !disabled && typeof server?.url === "string" && !server.auth && !server.bearerTokenEnvVar &&
      !Object.keys(server.headers || {}).some(key => key.toLowerCase() === "authorization");
    return {name,source:"Host configuration",status:disabled ? "Disabled" : "Configured",...(oauth && {canAuthenticate:true})};
  });
}

export function mcpAuthenticator(dir) {
  const active = new Map();
  return async name => {
    const servers = await mcpServers(dir);
    if (typeof name !== "string" || name.startsWith("-") || !servers.some(s => s.name === name && s.canAuthenticate))
      throw Error("OAuth sign-in is unavailable for this server.");
    if (!active.has(name)) {
      const env = {...process.env,PI_CODING_AGENT_DIR:dir};
      if (env.BROWSER === "none") delete env.BROWSER;
      const login = promisify(execFile)("pi",["mcp","login",name,"--timeout","300"],{cwd:dir,env,timeout:310000})
        .then(() => true, error => { throw Error(error.code === "ENOENT" ? "Pi is unavailable on this host." : "Sign-in did not complete. Retry authentication."); })
        .finally(() => active.delete(name));
      active.set(name,login);
    }
    return active.get(name);
  };
}

function discover(dir, inventory) {
  return new Promise((resolve,reject) => {
    const worker = fork(new URL("./console-resource-reader.mjs",import.meta.url),[inventory],{
      cwd:dir, env:{...process.env, PI_CODING_AGENT_DIR:dir}, execArgv:[],
      stdio:["ignore","ignore","ignore","ipc"], timeout:45000, killSignal:"SIGKILL"
    });
    worker.once("message",message => message.error ? reject(Error(message.error)) : resolve(message.rows));
    worker.once("error",reject);
    worker.once("exit",() => reject(Error("Pi resource discovery stopped before returning the host inventory.")));
  });
}

export function hostInventories(dir) {
  const pending = new Map();
  async function read(page) {
    if (page === "mcp") return mcpServers(dir);
    if (page === "catalog") {
      const {personalCatalog} = await import("./console-catalog.mjs");
      return personalCatalog(dir);
    }
    if (page !== "tools" && page !== "skills") throw Error("Unknown host inventory.");
    const rows = await discover(dir,page);
    if (page === "tools") {
      const servers = await mcpServers(dir);
      const cache = await config(dir,"mcp-cache.json");
      const names = new Set(rows.map(row => row.name));
      for (const server of servers) {
        if (server.status === "Disabled") continue;
        for (const tool of cache.servers?.[server.name]?.tools || []) {
          const name = "mcp__" + server.name + "__" + tool.name;
          if (!names.has(name)) rows.push({name,description:tool.description,source:"MCP · " + server.name,status:"Cached"});
        }
      }
    }
    return rows;
  }
  return page => {
    if (!pending.has(page)) pending.set(page,read(page).then(rows => ({dir,rows})).finally(() => pending.delete(page)));
    return pending.get(page);
  };
}
