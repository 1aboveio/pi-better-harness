const storageKey = "pi-harness-session-theme";
const choices = new Map([["system", "System"], ["light", "Light"], ["dark", "Dark"]]);
const changeEvent = "sessionthemechange";
const terminalColors = {
  light: { background: "#fcfdfb", foreground: "#1b2922" },
  dark: { background: "#101719", foreground: "#e4e7e7" },
};
let systemScheme, preference, effectiveTheme;
const preferenceListeners = new Set();

function savedPreference() {
  try {
    const saved = window.localStorage.getItem(storageKey);
    return choices.has(saved) ? saved : "system";
  } catch { return undefined; }
}

function applyTheme() {
  const root = document.documentElement;
  const theme = preference === "system" ? (systemScheme.matches ? "dark" : "light") : preference;
  if (effectiveTheme === theme) return;
  effectiveTheme = theme;
  root.dataset.sessionTheme = theme;
  const { background, foreground } = terminalColors[theme];
  root.style.setProperty("--session-terminal-background", background);
  root.style.setProperty("--session-terminal-foreground", foreground);
  root.dispatchEvent(new Event(changeEvent));
}

function updatePreference(value) {
  if (preference === value) return;
  preference = value;
  applyTheme();
  for (const listener of preferenceListeners) listener();
}

export function initializeTheme() {
  if (systemScheme) return;
  systemScheme = window.matchMedia("(prefers-color-scheme: dark)");
  updatePreference(savedPreference() ?? "system");
  systemScheme.addEventListener("change", applyTheme);
  const syncPreference = () => updatePreference(savedPreference() ?? preference);
  window.addEventListener("storage", event => {
    if (event.key === storageKey || event.key === null) syncPreference();
  });
  window.addEventListener("pageshow", event => {
    if (event.persisted) syncPreference();
  });
}

export const themePreference = {
  getSnapshot: () => preference,
  subscribe(listener) {
    preferenceListeners.add(listener);
    return () => preferenceListeners.delete(listener);
  },
  set(value) {
    if (!choices.has(value)) return;
    try { window.localStorage.setItem(storageKey, value); }
    catch { /* Keep the selected theme for this page. */ }
    updatePreference(value);
  }
};

export function getSessionTerminalTheme() {
  if (!effectiveTheme) return undefined;
  const { background, foreground } = terminalColors[effectiveTheme];
  return { background, foreground, cursor: foreground, cursorAccent: background };
}

export function onSessionThemeChange(listener) {
  const root = document.documentElement;
  root.addEventListener(changeEvent, listener);
  return () => root.removeEventListener(changeEvent, listener);
}
