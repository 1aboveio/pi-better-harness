// Generated from packages/harness-settings/shortcut.ts. Do not edit directly.
import { readHarnessSetting, type HarnessSettingsSeams } from "./shared-harness-settings.ts";

const SHORTCUT_MODIFIER = "(?:ctrl|alt|shift|super)";
const SHORTCUT_KEY = "(?:[a-z0-9]|space|backspace|delete|enter|escape|tab|home|end|left|right|up|down|pageup|pagedown|f[1-9]|f1[0-2])";
const SHORTCUT_PATTERN = new RegExp(`^${SHORTCUT_MODIFIER}(?:\\+${SHORTCUT_MODIFIER})*\\+${SHORTCUT_KEY}$`, "i");

/**
 * The remappable shortcut in global settings.json under `piBetterHarness.<key>`: another
 * modifier+key, or "off" to drop the key. An invalid value yields the fallback plus an
 * `error` naming the setting, which the caller reports wherever its UI exists.
 * The modifier and key names are exactly the ones pi-tui's parseKeyId accepts;
 * anything else would silently degrade, e.g. "meta+x" matching a bare "x".
 */
export function resolveHarnessShortcut(
  key: string, fallback: string, seams: HarnessSettingsSeams = {},
): { key: string | undefined; error?: string } {
  const value = readHarnessSetting(key, seams);
  if (value === undefined) return { key: fallback };
  if (value === "off") return { key: undefined };
  if (typeof value !== "string" || !SHORTCUT_PATTERN.test(value)) {
    return { key: fallback, error: `Invalid piBetterHarness.${key} in global settings.json: expected "off" or one or more modifiers plus a key, e.g. "alt+m".` };
  }
  // pageUp/pageDown are the only keys whose canonical spelling carries a capital.
  return { key: value.toLowerCase().replace("pageup", "pageUp").replace("pagedown", "pageDown") };
}
