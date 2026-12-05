import { mountLocalSessions } from "/local-session-ui.mjs";

const sections = [
  ["server", "Server", "server"], ["sessions", "Sessions", "panels-top-left"],
  ["supervisor", "Supervisor", "bell"],
  ["prompts/edit", "Prompts", "sliders-horizontal"], ["catalog", "Agent Catalog", "layout-grid"],
  ["mcp", "MCP", "network"], ["skills", "Skills", "list"], ["tools", "Tools", "square-terminal"]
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
  const root = document.querySelector(".rail nav");
  const section = location.pathname.split("/")[1] || "prompts";
  const pending = document.createElement("span");
  pending.className = "count supervisor-count";
  pending.setAttribute("aria-hidden", "true");
  pending.hidden = true;
  for (const [path, label, glyph] of sections) {
    const a = document.createElement("a");
    a.href = "/" + path;
    a.append(icon(glyph), label);
    if (path === "supervisor") a.append(pending);
    if (section === path.split("/")[0]) {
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
      pending.parentElement.setAttribute("aria-label", `Supervisor, ${count} pending ${count === 1 ? "review" : "reviews"}`);
    }
  };
}

export function agentDirectory(path) {
  if (!path) return;
  const target = document.querySelector(".rail-foot code");
  target.textContent = path;
  target.title = path;
  target.parentElement.hidden = false;
}
