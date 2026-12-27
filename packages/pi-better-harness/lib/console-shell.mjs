import { mountLocalSessions } from "/local-session-ui.mjs";
import { initializeTheme } from "/session-theme.mjs";

export const liveSupervisor = document.querySelector('meta[name="live-supervisor"]')?.content === "1";

const sections = [
  ["server", "Server", "server"], ["sessions", "Sessions", "panels-top-left"],
  ["supervisor/pending", "Supervisor Pending", "bell", true],
  ["supervisor/events", "Supervisor Events", "list", true],
  ["supervisor/profiles", "Supervisor Profiles", "sliders-horizontal"],
  ["supervisor/settings", "Supervisor Settings", "sliders-horizontal", true],
  ["prompts/edit", "Prompts", "sliders-horizontal"], ["catalog", "Agent Catalog", "layout-grid"],
  ["experiments", "Experiments", "flask-conical"],
  ["mcp", "MCP", "network"], ["skills", "Skills", "list"], ["tools", "Tools", "square-terminal"],
  ["settings", "Settings", "sliders-horizontal"]
];

export function icon(name) {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("class", "icon");
  svg.setAttribute("aria-hidden", "true");
  const use = document.createElementNS(ns, "use");
  use.setAttribute("href", "/console-icons.svg#" + name);
  svg.append(use);
  return svg;
}

export function mountShell(sessionList, observeSession) {
  initializeTheme();
  const root = document.querySelector(".rail nav");
  const section = location.pathname.split("/")[1] || "prompts";
  const pending = document.createElement("span");
  pending.className = "count supervisor-count";
  pending.setAttribute("aria-hidden", "true");
  pending.hidden = true;
  for (const [path, label, glyph, requiresLiveSupervisor] of sections) {
    if (requiresLiveSupervisor && !liveSupervisor) continue;
    const a = document.createElement("a");
    a.href = "/" + path;
    a.append(icon(glyph), label);
    if (path === "supervisor/pending") a.append(pending);
    if (path.startsWith("supervisor") ? location.pathname === a.pathname || path === "supervisor/pending" && location.pathname === "/supervisor" : section === path.split("/")[0]) {
      a.setAttribute("aria-current", "page");
      document.querySelector(".crumb strong").textContent = label;
      document.title = label + " · Pi Better Harness";
    }
    root.append(a);
  }
  document.querySelector(".crumb").prepend(icon("monitor"));
  mountLocalSessions(sessionList, observeSession);
  return {
    setSupervisorPending(count) {
      pending.hidden = !Number.isInteger(count) || count < 0;
      if (pending.hidden) {
        pending.parentElement.removeAttribute("aria-label");
        return;
      }
      pending.textContent = String(count);
      pending.parentElement.setAttribute("aria-label", `Supervisor Pending, ${count} ${count === 1 ? "decision" : "decisions"}`);
    }
  };
}

/** Refresh only the badge while this tab is visible. The history page owns its form and refresh. */
export function observeSupervisorPending(read, publish) {
  let timer, inFlight = false;
  async function refresh() {
    clearTimeout(timer);
    if (document.hidden || inFlight) return;
    inFlight = true;
    try { publish((await read()).pendingCount); }
    catch { publish(undefined); }
    finally {
      inFlight = false;
      if (!document.hidden) timer = setTimeout(refresh, 10_000);
    }
  }
  document.addEventListener("visibilitychange", refresh);
  window.addEventListener("pagehide", () => clearTimeout(timer));
  window.addEventListener("pageshow", event => { if (event.persisted) refresh(); });
  // Initial navigation already reads the count together with history.
  if (!document.hidden) timer = setTimeout(refresh, 10_000);
}

export function agentDirectory(path) {
  if (!path) return;
  const target = document.querySelector(".rail-foot code");
  target.textContent = path;
  target.title = path;
  target.parentElement.hidden = false;
}
