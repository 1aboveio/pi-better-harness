import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Never consume or modify the developer's persistent goal preferences.
const agentDir = mkdtempSync(join(tmpdir(), "pi-goal-test-agent-"));
process.env.PI_CODING_AGENT_DIR = agentDir;
process.on("exit", () => rmSync(agentDir, { recursive: true, force: true }));

// The extension snapshots wake configuration when its module loads. Exercise
// the documented defaults regardless of the invoking developer's Pi settings.
const wakeSettings = [
  "PI_BETTER_GOAL_DISABLE_WAKE",
  "PI_BETTER_EXTENSION_DISABLE_WAKE",
  "PI_BETTER_GOAL_IDLE_CONTINUATION_DELAY_MS",
  "PI_BETTER_GOAL_MAX_NO_PROGRESS_RETRIES",
  "PI_BETTER_GOAL_MAX_AUTOMATIC_CONTINUATIONS",
  "PI_BETTER_GOAL_SCOPE_MODE",
] as const;

type WakeSettings = Partial<Record<typeof wakeSettings[number], string>>;

export async function loadGoalExtension(settings: WakeSettings = {}): Promise<typeof import("../src/index.js")> {
  const previous = wakeSettings.map((key) => [key, process.env[key]] as const);
  try {
    for (const key of wakeSettings) {
      if (settings[key] === undefined) delete process.env[key];
      else process.env[key] = settings[key];
    }
    // Give each configuration its own module cache entry.
    const url = new URL("../src/index.ts", import.meta.url);
    url.search = new URLSearchParams(settings).toString();
    return await import(url.href);
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

const loaded = await loadGoalExtension();
export default loaded.default;
export const goalArgumentCompletions = loaded.goalArgumentCompletions;

export function toolContext(ctx: ExtensionContext): Parameters<ToolDefinition["execute"]>[4] {
  const context = {
    ...ctx,
    tools: [],
    async executeTool(): Promise<never> {
      throw new Error("Unexpected nested tool execution in the test fixture.");
    },
  };
  return context;
}
