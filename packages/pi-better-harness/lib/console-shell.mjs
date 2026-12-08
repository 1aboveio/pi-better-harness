import { mountLocalSessions } from "/local-session-ui.mjs";
import { initializeTheme } from "/session-theme.mjs";

const sections = [
  ["server", "Server", "server"], ["sessions", "Sessions", "panels-top-left"],
  ["supervisor", "Supervisor", "bell"],
  ["prompts/edit", "Prompts", "sliders-horizontal"], ["catalog", "Agent Catalog", "layout-grid"],
  ["mcp", "MCP", "network"], ["skills", "Skills", "list"], ["tools", "Tools", "square-terminal"],
  ["settings", "Settings", "sliders-horizontal"]
];
const supervisorPages = [
  ["pending", "Pending", "bell"], ["events", "Events", "list"], ["settings", "Policy", "sliders-horizontal"],
];

export function betaBadge() {
  const badge = document.createElement("small");
  badge.className = "beta-badge";
  badge.textContent = "Beta";
  return badge;
}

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
  const crumb = document.querySelector(".crumb");
  const [, section = "", supervisorPage] = location.pathname.split("/");
  const pending = document.createElement("span");
  pending.className = "count supervisor-count";
  pending.setAttribute("aria-hidden", "true");
  pending.hidden = true;

  function navLink(path, label, glyph, current, pageLabel = label) {
    const a = document.createElement("a");
    a.href = "/" + path;
    a.append(icon(glyph), label);
    if (current) {
      a.setAttribute("aria-current", "page");
      crumb.querySelector("strong").textContent = pageLabel;
      document.title = pageLabel + " · Pi Better Harness";
    }
    return a;
  }

  const toggle = document.createElement("button");
  for (const [path, label, glyph] of sections) {
    if (path !== "supervisor") {
      root.append(navLink(path, label, glyph, (section || "prompts") === path.split("/")[0]));
      continue;
    }

    const group = document.createElement("div");
    group.className = "supervisor-nav";
    const links = document.createElement("ul");
    links.id = "supervisor-nav-links";
    for (const [page, name, pageGlyph] of supervisorPages) {
      const item = document.createElement("li");
      // Review and history deep links use the original /supervisor route.
      const current = section === path && (supervisorPage ?? "pending") === page;
      const link = navLink(`${path}/${page}`, name, pageGlyph, current, `${label} ${name}`);
      if (page === "pending") link.append(pending);
      item.append(link);
      links.append(item);
    }
    const text = document.createElement("span");
    text.className = "supervisor-nav-label";
    text.textContent = label;
    text.append(" ", betaBadge());
    toggle.type = "button";
    toggle.className = "supervisor-nav-toggle";
    toggle.setAttribute("aria-controls", links.id);
    toggle.append(icon(glyph), text, icon("chevron-right"));
    function setExpanded(expanded) {
      toggle.setAttribute("aria-expanded", String(expanded));
      links.hidden = !expanded;
    }
    setExpanded(section === path);
    toggle.addEventListener("click", () => setExpanded(links.hidden));
    group.append(toggle, links);
    root.append(group);
  }
  crumb.prepend(icon("monitor"));
  mountLocalSessions(sessionList, observeSession);
  return {
    setSupervisorPending(count) {
      pending.hidden = !Number.isInteger(count) || count < 1;
      if (pending.hidden) {
        pending.textContent = "";
        pending.parentElement.removeAttribute("aria-label");
        return;
      }
      pending.textContent = String(count);
      pending.parentElement.setAttribute("aria-label", `Pending, ${count} ${count === 1 ? "decision" : "decisions"}`);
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
