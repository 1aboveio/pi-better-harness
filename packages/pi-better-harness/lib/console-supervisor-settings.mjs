import { accessSync, constants, statSync } from "node:fs";
import { delimiter, join } from "node:path";
import { register } from "tsx/esm/api";
import { consoleDaemon } from "./console-daemon.mjs";

register();
const { readSupervisorSettings, setSupervisorEnabled, setSupervisorGate, setSupervisorScenario, setSupervisorScope, supervisorScenarios } = await import("../extensions/settings/supervisor.ts");
const { resolveDeliveryWatcher } = await import("pi-better-background-tasks/src/delivery-observer.ts");

function gitHubCliAvailable() {
  return (process.env.PATH ?? "").split(delimiter).filter(Boolean).some(dir => {
    const path = join(dir, process.platform === "win32" ? "gh.exe" : "gh");
    try { accessSync(path, constants.X_OK); return statSync(path).isFile(); }
    catch { return false; }
  });
}

function readCapabilities(dir, runtime, catalog, gate) {
  let watcher;
  try { watcher = resolveDeliveryWatcher(dir); }
  catch { /* Discovery is passive. A missing watcher cannot provide queue evidence. */ }
  const managed = runtime.status === "Running";
  const gh = gitHubCliAvailable();
  const model = catalog?.modelAvailable === true;
  const capabilities = {
    "Managed runtime": managed ? "Connected" : runtime.reason ?? runtime.status,
    "Diagnostic model": model ? "Available in the personal model registry" : "Unavailable in the personal model registry",
    "Classifier": classifierAvailability(gate),
    "GitHub CI watcher": gh ? "GitHub CLI installed · eligible CI run required" : "GitHub CLI unavailable",
    "Mergify delivery watcher": watcher ? "Installed · compatible terminal evidence required" : "Watcher unavailable",
    "Goal / wake": "Depends on the owning session’s Goal and resume gate",
  };
  const status = {
    "ci-observation": !gh ? "Unavailable · GitHub CLI missing" : "Conditional · CI watch and owner wake admission required",
    "stall-diagnosis": model ? "Runnable · selected trigger conditions apply" : "Observations available · diagnostic model unavailable",
    "unverified-handoff": model ? "Conditional · terminal report and active Outcome required" : "Observations available · diagnostic model unavailable",
    "outcome-recovery": model ? "Conditional · terminal report and active Outcome with acceptance criteria required" : "Observations available · diagnostic model unavailable",
    "scope-review": "Runnable · active Goal with unfinished Todo required",
    "shared-fault": "Runnable · shared read fault required",
    "shared-decisions": "Terminal only · headless authorization unavailable",
    "commitment-followup": "Runnable · failed recovery commitment required",
    "delivery-drift": watcher ? "Conditional · compatible evidence from watch_delivery required" : "Unavailable · Mergify watcher missing",
  };
  const diagnoses = new Set(["ci-observation", "scope-review", "commitment-followup"]);
  return { capabilities, scenarios: [...supervisorScenarios].map(([id, label]) => ({ id, label,
    availability: !managed ? "Unavailable · Managed runtime disconnected"
      : diagnoses.has(id) && !model ? "Unavailable · personal diagnostic model unavailable" : status[id],
  })) };
}

export function classifierAvailability(gate) {
  if (gate.mode === "Rule") return "Rule checks only";
  if (gate.classifier) return `${gate.classifier} · availability determined by owning Pi`;
  return gate.mode === "Auto" ? "No classifier model configured · Rule fallback" : "No classifier model configured";
}

export async function supervisorSettingsAction(dir, args) {
  const seams = {agentDir: () => dir};
  if (args.action === "supervisor_catalog") {
    const { saveSupervisorDefaults } = await import("./console-catalog.mjs");
    await saveSupervisorDefaults(dir, args);
    return true;
  }
  if (args.op === "enabled" && typeof args.enabled === "boolean") return setSupervisorEnabled(args.enabled, seams);
  if (args.op === "scenario" && typeof args.selected === "boolean") return setSupervisorScenario(args.id, args.selected, seams);
  if (args.op === "scope") return setSupervisorScope(args.scope, args.sessionIds, seams);
  if (args.op === "gate") {
    const settings = setSupervisorGate(args.gate, seams);
    return { ...settings, classifierAvailability: classifierAvailability(settings.gate) };
  }
  if (args.op !== "read") throw Error("Invalid Supervisor settings action.");
  const settings = readSupervisorSettings(seams);
  const runtime = await consoleDaemon(dir, {action:"supervisor_runtime_status"}).catch(error => ({status:"Unavailable", reason:error.message}));
  let catalog, catalogError;
  if (runtime.status === "Running") {
    try { catalog = await (await import("./console-catalog.mjs")).supervisorCatalog(dir); }
    catch (error) { catalogError = error.message; }
  } else catalogError = "Connect the local Managed runtime to view diagnostic preferences.";
  return { dir, settings, sessions:runtime.sessions ?? [], sessionsError:runtime.sessionsError,
    catalog, catalogError, ...readCapabilities(dir, runtime, catalog, settings.gate) };
}
