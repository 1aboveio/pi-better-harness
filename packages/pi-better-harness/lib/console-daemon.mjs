import { createRequire } from "node:module";
import { readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { homedir } from "node:os";
import { pathToFileURL } from "node:url";
import { register } from "tsx/esm/api";

let registered = false;

function registerLoader() {
  if (!registered) { register(); registered = true; }
}

async function serverModule(dir, file) {
  let root;
  for (const from of [import.meta.url, join(resolve(dir),"npm","package.json")]) {
    try { root = dirname(createRequire(from).resolve("pi-better-server/package.json")); }
    catch (error) { if (error.code !== "MODULE_NOT_FOUND") throw error; continue; }
    break;
  }
  if (!root) {
    let launcher = process.env.PI_SERVER_COMMAND || process.env.PI_SERVER_LAUNCHER;
    if (!launcher) {
      try { launcher = JSON.parse(readFileSync(join(homedir(),".pi","remote-server.json"),"utf8")).launcher; }
      catch (error) { if (error.code !== "ENOENT") throw error; }
    }
    if (!launcher) throw Error("The pi-better-server installation is unavailable.");
    root = join(dirname(dirname(realpathSync(launcher))),"server");
    if (JSON.parse(readFileSync(join(root,"package.json"),"utf8")).name !== "pi-better-server") throw Error("Invalid server installation.");
  }
  registerLoader();
  return import(pathToFileURL(join(root,"src",file)));
}

export async function consoleDaemon(dir,args) {
  if (args.action === "supervisor_reviews" || args.action === "supervisor_runtime_status") {
    registerLoader();
    const {observedProfile} = await import("../extensions/shared-runtime-profile.ts");
    const host = observedProfile(dir)?.embedded();
    if (host?.supervisorAvailable) {
      if (args.action === "supervisor_runtime_status") return {status:"Running", sessions:[]};
      const {prepareSupervisorConsoleGrant} = await serverModule(dir,"runtime/supervisor-console-admission.ts");
      const local = host.connect();
      try {
        const {instanceId} = await local.ready;
        if (instanceId !== host.instanceId) throw Error("Supervisor review requires the current Embedded host.");
        const payload = supervisorPayload(args);
        const grant = prepareSupervisorConsoleGrant(host.root, instanceId, payload);
        try { return await local.request("console_supervisor_reviews", {payload,authority:grant.authority}); }
        finally { grant.close(); }
      } finally { local.close(); }
    }
  }
  let serverDir = process.env.PI_SERVER_DIR || join(dir,"server");
  try {
    const registration = JSON.parse(readFileSync(join(dir,"server-registration-v1.json"),"utf8"));
    if (registration.version !== 1 || registration.agentDir !== realpathSync(dir) || registration.serverDir !== realpathSync(registration.serverDir))
      throw Error("Invalid daemon registration.");
    serverDir = registration.serverDir;
  } catch (error) { if (error.code !== "ENOENT") throw error; }
  const {DaemonClient} = await serverModule(dir,"client.ts");
  const {socketPathFor} = await serverModule(dir,"runtime/socket.ts");
  if (args.action === "console_start") {
    const {ensureDaemon} = await serverModule(dir,"startup/ensure.ts");
    await ensureDaemon({agentDir:dir,serverDir});
  }
  let client;
  try {
    let root;
    try { root = realpathSync(dir); } catch (error) { if (error.code !== "ENOENT") throw error; root = resolve(dir); }
    client = await DaemonClient.connect(socketPathFor(serverDir),{signal:AbortSignal.timeout(2500),hello:{runtimeRoot:root}});
  } catch (error) {
    if (!["console_status", "supervisor_runtime_status"].includes(args.action)) throw error;
    if (["ENOENT","ECONNREFUSED"].includes(error.code)) {
      const {inspectDaemonOwner} = await serverModule(dir,"daemon-owner.ts");
      const owner = inspectDaemonOwner(serverDir);
      if (["missing","dead"].includes(owner.status)) return {status:"Stopped",dir,serverDir,observedAt:new Date().toISOString()};
    }
    return {status:error.name === "HandshakeError" ? "Incompatible" : "Unreachable",reason:error.message,dir,serverDir,observedAt:new Date().toISOString()};
  }
  const observedAt = new Date().toISOString();
  const timeout = args.action === "supervisor_reviews" && ["confirm", "progress-record"].includes(args.op) ? 18_000 : 5000;
  const timer = setTimeout(() => client.close(),timeout);
  const call = async (type,fields) => (await client.call({type,...fields})).data;
  try {
    if (args.action === "supervisor_runtime_status") {
      try {
        const {sessions} = await call("list_sessions");
        return {status:"Running", sessions:sessions.filter(row => row.live).map(({sessionId, name, cwd}) => ({sessionId, name, cwd}))};
      } catch (error) {
        return {status:"Running", sessionsError:error.message};
      }
    }
    if (args.action === "supervisor_reviews") {
      const payload = supervisorPayload(args);
      const {prepareSupervisorConsoleGrant} = await serverModule(dir,"runtime/supervisor-console-admission.ts");
      const {instanceId,agentDir} = client.server;
      if (!instanceId || !agentDir) throw Error("Supervisor review requires a current daemon.");
      const grant = prepareSupervisorConsoleGrant(agentDir, instanceId, payload);
      try { return await call("console_supervisor_reviews", {payload,authority:grant.authority}); }
      finally { grant.close(); }
    }
    if (args.action === "console_frame") return await call("console_frame",{sessionId:args.sessionId});
    if (args.action === "console_inventory") return await call("console_inventory",{sessionId:args.sessionId,inventory:args.inventory});
    const {sessions} = await call("list_sessions");
    let upgrade,upgradeError;
    try { upgrade = await call("runtime_upgrade_status"); } catch (error) { upgradeError = error.message; }
    return {dir,serverDir,status:"Running",observedAt,hello:client.server,sessions,upgrade,upgradeError};
  } finally { clearTimeout(timer); client.close(); }
}

function supervisorPayload(args) {
  const {op, id:reviewId, cursor, after, expectedRevision, evidenceRevision, editedText, timing, advice, sessionId, branchAnchor, eventId, at, workspace, trigger, result, includeSubject,
    requestId, answer, commitmentId, commitmentEntry, minutes, head, binding, evidenceUrl, subjectId, eventBranch, evidenceId, behavior, effectEvidence, from, through} = args;
  return {op,reviewId,cursor,after,expectedRevision,evidenceRevision,editedText,timing,advice,sessionId,branchAnchor,eventId,at,workspace,trigger,result,includeSubject,
    requestId,answer,commitmentId,commitmentEntry,minutes,head,binding,evidenceUrl,subjectId,eventBranch,evidenceId,behavior,effectEvidence,from,through};
}
