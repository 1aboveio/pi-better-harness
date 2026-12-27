import { createServer } from "node:http";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { supervisorFeatureEnabled } from "pi-better-server/src/runtime/supervisor-feature.mjs";
import { hostInventories, mcpAuthenticator } from "./console-inventory.mjs";
import { currentInstructions, manageInstructions, validateInstructionsPrompt } from "./instructions.mjs";
import { readHarnessDefaults, updateHarnessDefault } from "./install-settings.mjs";
import { managerAction } from "./prompt-manager.mjs";
import { codexTemplateCatalog, readCodexTemplate } from "./codex-model-prompt.mjs";
import { evaluateSessions, sessionSelection } from "./prompt-sessions.mjs";
import { webUiDisabledMessage, webUiEnabled } from "./web-ui-flag.mjs";

const liveSupervisorPage = /^\/supervisor(?:\/(?:events|pending|settings))?$/;
const liveSupervisorActions = new Set(["supervisor_settings", "supervisor_catalog", "supervisor_reviews", "supervisor_runtime_status"]);
const liveSupervisorDisabled = "Live Supervisor is disabled.";

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 8 * 1024 * 1024) throw Error("Request exceeds 8 MiB");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks));
}

async function listen(dispatch, { ui = false, agentDir, standaloneCatalog = false, liveSupervisor = false } = {}) {
  if (!webUiEnabled()) throw Error(webUiDisabledMessage);
  const token = randomBytes(32).toString("hex");
  let origin;
  let sourceChatBundle;
  const server = createServer(async (req, res) => {
    res.setHeader("cache-control", "no-store");
    res.setHeader("referrer-policy", "no-referrer");
    res.setHeader("x-content-type-options", "nosniff");
    const terminalStyles = /^\/sessions\/[\w-]+(?:\?|$)/.test(req.url) ? " 'unsafe-inline'" : "";
    res.setHeader("content-security-policy", `default-src 'none'; script-src 'self'; style-src 'self'${terminalStyles}; img-src 'self'; connect-src 'self' ws://127.0.0.1:${server.address().port}; frame-ancestors 'none'; base-uri 'none'`);
    if ("http://" + req.headers.host !== origin) { res.writeHead(403).end(); return; }
    const pathname = req.url.split("?")[0];
    if (ui && req.method === "GET" && !liveSupervisor && liveSupervisorPage.test(pathname)) {
      res.writeHead(404).end(); return;
    }
    const assets = { "/": ["prompt.html", "text/html"], "/manager.js": ["prompt-ui.mjs", "text/javascript"],
      "/xterm.mjs":[new URL("xterm.mjs",import.meta.resolve("@xterm/xterm")).href,"text/javascript"],
      "/xterm.css":[new URL("../css/xterm.css",import.meta.resolve("@xterm/xterm")).href,"text/css"],
      "/terminal-view.mjs":["terminal-view.mjs","text/javascript"],
      "/prompts/edit":["prompt.html","text/html"], "/prompts/replay":["prompt.html","text/html"],
      "/prompts/templates":["prompt.html","text/html"],
      "/console.js":["console-ui.mjs","text/javascript"],
      "/experiments-ui.mjs":["experiments-ui.mjs","text/javascript"],
      "/experiments-result.mjs":["experiments-result.mjs","text/javascript"],
      "/discovery-ui.mjs":["discovery-ui.mjs","text/javascript"],
      "/dataset-draft-ui.mjs":["dataset-draft-ui.mjs","text/javascript"],
      "/console-shell.mjs":["console-shell.mjs","text/javascript"],
      "/supervisor-ui.mjs":["supervisor-ui.mjs","text/javascript"],
      "/local-session-ui.mjs":["local-session-ui.mjs","text/javascript"],
      "/session-chat.mjs":["session-chat.bundle.mjs","text/javascript"],
      "/session-chat.css":["session-chat.css","text/css"],
      "/session-theme.mjs":["session-theme.mjs","text/javascript"],
      "/session-theme.css":["session-theme.css","text/css"],
      "/console-logo.png":["console-logo.png","image/png"], "/console-icons.svg":["console-icons.svg","image/svg+xml"],
      "/prompt-layout.mjs":["prompt-layout.mjs","text/javascript"],
      "/markdown.mjs":[import.meta.resolve("marked"),"text/javascript"],
      "/prompt-report.mjs": ["prompt-report.mjs", "text/javascript"], "/manager.css": ["prompt.css", "text/css"] };
    const page = /^\/(?:server|sessions(?:\/[\w-]+)?|supervisor(?:\/(?:settings|events|pending|profiles))?|experiments(?:\/(?:replay|datasets|results|history))?|catalog|skills|tools|mcp|settings)$/.test(pathname) ? ["console.html","text/html"] : assets[pathname];
    if (ui && req.method === "GET" && page && Array.isArray(page)) {
      const [file, type] = page;
      try {
        let body;
        try {
          body = readFileSync(new URL(file, import.meta.url));
        } catch (error) {
          if (file !== "session-chat.bundle.mjs" || error.code !== "ENOENT") throw error;
          // Source checkouts build on first use. Published packages ship the built asset.
          sourceChatBundle ??= import("./build-session-chat.mjs").then(async ({ buildSessionChat }) =>
            (await buildSessionChat()).outputFiles[0].contents);
          body = await sourceChatBundle;
        }
        if (liveSupervisor && type === "text/html") {
          body = body.toString().replace("<head>", '<head><meta name="live-supervisor" content="1">');
        }
        res.writeHead(200, { "content-type": type.startsWith("text/") ? type + "; charset=utf-8" : type }).end(body);
      } catch (error) {
        res.writeHead(error.code === "ENOENT" ? 404 : 500).end();
      }
      return;
    }
    const roleDefaults = standaloneCatalog && req.url === "/api/role-defaults";
    const readDefaults = roleDefaults && req.method === "GET";
    const saveDefaults = roleDefaults && req.method === "PUT";
    const actionRequest = req.method === "POST" && req.url === "/api";
    // Same-origin GET may omit Origin. Mutations still require it.
    const allowedOrigin = req.headers.origin === origin || (readDefaults && req.headers.origin === undefined);
    if ((!readDefaults && !saveDefaults && !actionRequest) || req.headers.authorization !== "Bearer " + token ||
        !allowedOrigin || (!readDefaults && req.headers["content-type"] !== "application/json")) {
      res.writeHead(403).end(); return;
    }
    try {
      const args = readDefaults ? undefined : await readJson(req);
      if (!roleDefaults && ui && !liveSupervisor && liveSupervisorActions.has(args?.action)) {
        res.writeHead(403, { "content-type": "application/json" }).end(JSON.stringify({ error: liveSupervisorDisabled }));
        return;
      }
      let result;
      if (roleDefaults) {
        const catalog = await import("./console-catalog.mjs");
        result = readDefaults ? await catalog.readRoleDefaults(agentDir) : await catalog.saveRoleDefaults(agentDir, args);
      } else result = await dispatch(args);
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ result }));
    } catch (e) {
      const status = saveDefaults && e.message.startsWith("catalog-conflict:") ? 409 : 400;
      res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify({ error: e.message }));
    }
  });
  await new Promise((ok, fail) => server.once("error", fail).listen(0, "127.0.0.1", ok));
  const { port } = server.address();
  origin = "http://127.0.0.1:" + port;
  const local = ui ? (await import("./local-session-console.mjs")).attachLocalConsole(server, agentDir, token) : undefined;
  return { port, token, url: origin + "/#" + token, close: () => { local?.close(); server.close(); server.closeAllConnections(); } };
}

const sessions = dir => join(dir, "harness-prompt-revisions", "connections");
export async function shareSession(dir, name, session) {
  const endpoint = await listen(args => args.action === "describe" ? session.describe() : session.run(args));
  const id = randomUUID();
  const path = join(sessions(dir), id + ".json");
  try {
    mkdirSync(sessions(dir), { recursive: true, mode: 0o700 });
    writeFileSync(path, JSON.stringify({ name, port: endpoint.port, token: endpoint.token }), { flag: "wx", mode: 0o600 });
  } catch (error) { endpoint.close(); throw error; }
  return { close() { endpoint.close(); rmSync(path, { force: true }); } };
}

function connections(dir, id) {
  let files;
  try { files = id === undefined ? readdirSync(sessions(dir)) : [id + ".json"]; }
  catch (e) { if (e.code !== "ENOENT") throw e; return []; }
  return files.filter(f => /^[0-9a-f-]{36}\.json$/.test(f)).flatMap(file => {
    try { return [{ id: file.slice(0, -5), ...JSON.parse(readFileSync(join(sessions(dir), file), "utf8")) }]; }
    catch (e) { if (e.code !== "ENOENT") throw e; return []; }
  });
}
export async function startPromptWeb(dir, catalogContext, promptConnection, experimentPorts) {
  const liveSupervisor = supervisorFeatureEnabled();
  const inventory = hostInventories(dir);
  const authenticate = mcpAuthenticator(dir);
  let experiments;
  const web = await listen(async args => {
    if (args.action === "experiments") {
      const eventRequest = async (op, fields) => {
        if (!liveSupervisor) {
          if (op === "event-history") return { events: [] };
          throw Error(liveSupervisorDisabled);
        }
        const { consoleDaemon } = await import("./console-daemon.mjs");
        return consoleDaemon(dir, {action:"supervisor_reviews", op, ...fields});
      };
      experiments ??= import("./console-experiments.mjs").then(({createConsoleExperiments}) =>
        createConsoleExperiments(dir, {inventory, eventRequest, ...experimentPorts}));
      return (await experiments).dispatch(args);
    }
    if (args.action === "supervisor_settings" || args.action === "supervisor_catalog") {
      const { supervisorSettingsAction } = await import("./console-supervisor-settings.mjs");
      return supervisorSettingsAction(dir, args);
    }
    if (args.action === "mcp_authenticate") return authenticate(args.server);
    if (args.action === "save_personal_defaults" || (args.action === "host_inventory" && args.inventory === "catalog")) {
      const ctx = catalogContext?.();
      if (ctx || (!catalogContext && args.action === "host_inventory")) {
        const { personalCatalogEditor, savePersonalDefaults } = await import("./console-catalog.mjs");
        return args.action === "save_personal_defaults" ? savePersonalDefaults(dir, ctx, args) : personalCatalogEditor(dir, ctx);
      }
      if (args.action === "save_personal_defaults") throw Error("Open the agent editor from the Agents tab in Pi.");
    }
    if (args.action === "host_inventory") return inventory(args.inventory);
    if (args.action === "set_prompt_connection") {
      if (!promptConnection || typeof args.enabled !== "boolean") throw Error("Open Manage prompts in the owning Pi session.");
      return promptConnection.set(args.enabled);
    }
    if (["set_codex_templates", "set_instructions_enabled", "save_instructions_text", "clear_instructions_text"].includes(args.action)) {
      if (args.action === "save_instructions_text" || args.action === "clear_instructions_text") {
        const clear = args.action === "clear_instructions_text";
        if (typeof args.previous !== "string" || (!clear && typeof args.text !== "string")) throw Error("Expected instruction text.");
        const next = clear ? undefined : validateInstructionsPrompt(args.text);
        return manageInstructions("sync", dir, { previous: args.previous,
          saveSource: () => updateHarnessDefault(dir, "instructionsPrompt", () => next) });
      }
      if (typeof args.enabled !== "boolean") throw Error("Expected a boolean setting.");
      if (args.action === "set_codex_templates") {
        return updateHarnessDefault(dir, "openaiModelInstructionTemplate", () => args.enabled);
      }
      if (args.enabled && readHarnessDefaults(dir).instructionsFile === false) {
        updateHarnessDefault(dir, "instructionsFile", current => current === false ? undefined : current);
      }
      manageInstructions(args.enabled ? "enable" : "disable", dir);
      return currentInstructions(dir) !== undefined;
    }
    if (args.action === "codex_template_catalog") return { ...codexTemplateCatalog(),
      enabled: readHarnessDefaults(dir).openaiModelInstructionTemplate === true, connection: promptConnection?.status() ?? null,
      sessions: connections(dir).map(({id, name}) => ({id, name})) };
    if (args.action === "host_prompt_state") return {...await managerAction(dir,{...args,action:"state"},null),agentDir:dir, connection:promptConnection?.status() ?? null};
    if (["console_status","console_start","console_frame","console_inventory","supervisor_reviews"].includes(args.action)) {
      const {consoleDaemon} = await import("./console-daemon.mjs");
      return consoleDaemon(dir,args);
    }
    const needsPeer = args.session || ["state","replay_sources","recommend_fork","recommend_sessions","evaluate_sessions"].includes(args.action);
    const list = needsPeer ? connections(dir, args.action === "codex_template" ? args.session : undefined) : [];
    const selected = list.find(s => s.id === args.session);
    const send = async (request, peer = selected) => {
      if (!peer) throw Error("Pi session disconnected. Open Manage prompts in Pi and connect its session.");
      const origin = "http://127.0.0.1:" + Number(peer.port);
      let response;
      try { response = await fetch(origin + "/api", { method: "POST", redirect: "error",
        headers: { "content-type": "application/json", origin, authorization: "Bearer " + peer.token }, body: JSON.stringify(request) }); }
      catch { throw Error("Pi session closed. Open Manage prompts in Pi and connect its session."); }
      if (response.status === 403) throw Error("Pi session connection expired.");
      const data = await response.json();
      if (!response.ok) throw Error(data.error);
      return data.result;
    };
    if (args.action === "codex_template") return args.session ? send({action:"codex_session_template"}) : readCodexTemplate(args.tag, args.model);
    if (args.action === "replay_sources") {
      const sources = await Promise.allSettled(list.map(async peer => {
        const {captures,suites,models} = await send({action:"describe"},peer);
        return {owner:peer.id,name:peer.name,captures,suites,models};
      }));
      return sources.filter(source => source.status === "fulfilled").map(source => source.value);
    }
    let session = args.session ? { describe: () => send({ action: "describe" }), run: send } : null;
    if (args.action === "recommend_fork" && !args.session) {
      const owners = await Promise.allSettled(list.map(async peer => {
        const points = await send(args,peer);
        return points.map(point => ({...point, owner:peer.id}));
      }));
      return owners.flatMap(owner => owner.status === "fulfilled" ? owner.value : [])
        .sort((left,right) => right.score-left.score || right.turn-left.turn || left.session.localeCompare(right.session));
    }
    if (args.action === "recommend_sessions") {
      const observed = await Promise.allSettled(list.map(async peer=>({owner:peer.id,plan:await send({action:"session_plan"},peer)})));
      return {sessions:sessionSelection(dir,args,observed.flatMap(result=>result.status === "fulfilled" && result.value.plan ? [result.value] : [])),
        unavailable:observed.flatMap((result,i)=>result.status === "rejected" ? [list[i].name + ": " + result.reason.message] : [])};
    }
    if (args.action === "evaluate_sessions") return evaluateSessions(dir,args,list,send);
    if (args.action === "catalog_read") return send({action:"catalog_read",personal:args.personal === true});
    if (args.action !== "state") return managerAction(dir, args, session);
    let problem;
    if (session) {
      try { const description = await session.describe(); session = { describe: () => description, run: send }; }
      catch (e) { problem = e.message; session = null; }
    }
    return { ...await managerAction(dir, args, session), agentDir: dir, problem, connections: list.map(({ id, name }) => ({ id, name })) };
  }, { ui:true, agentDir:dir, standaloneCatalog:!catalogContext, liveSupervisor });
  return { ...web, close() { experiments?.then(service => service.close(), () => {}); web.close(); } };
}

export function openConsolePage(web, path, stdout) {
  const url = new URL(path + "#" + web.token, web.url).href;
  stdout.write(url + "\n");
  if (process.env.BROWSER !== "none") {
    const [cmd, ...args] = process.platform === "darwin" ? ["open"] : process.platform === "win32"
      ? ["rundll32", "url.dll,FileProtocolHandler"] : ["xdg-open"];
    const child = spawn(cmd, [...args, url], { detached: true, stdio: "ignore" });
    child.on("error", () => {}); child.unref();
  }
}

export async function launchPromptWeb(dir, stdout, path = "/prompts/edit") {
  openConsolePage(await startPromptWeb(dir),path,stdout);
  return 0;
}
