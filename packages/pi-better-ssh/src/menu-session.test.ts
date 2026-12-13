import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { inspectMenuSession } from "./menu-session.js";

it.skipIf(spawnSync("tmux", ["-V"]).status !== 0)("reads two diagnostics from the same terminal and rejects a disconnected pane", async () => {
  const id = randomUUID();
  const socket = `pi-menu-test-${id}`;
  const tmux = (...args: string[]) => execFileSync("tmux", ["-L", socket, ...args], { stdio: "ignore" });
  tmux("-f", "/dev/null", "new-session", "-d", "/bin/sh");
  try {
    expect(await inspectMenuSession({ id, socket }, "identity", true)).toBe([
      execFileSync("hostname", { encoding: "utf8" }).trim(),
      execFileSync("id", ["-un"], { encoding: "utf8" }).trim(),
    ].join("\n"));
    expect(await inspectMenuSession({ id, socket }, "disk")).toContain("Filesystem");
    tmux("kill-server");
    await expect(inspectMenuSession({ id, socket }, "identity")).rejects.toThrow();
  } finally {
    spawnSync("tmux", ["-L", socket, "kill-server"], { stdio: "ignore" });
  }
}, 15000);
