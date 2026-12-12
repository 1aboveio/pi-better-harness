import { randomUUID } from "node:crypto";
import { appendFileSync } from "node:fs";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
  const target = process.env.PI_TEST_EMBEDDED_LIFECYCLE;
  if (!target) throw new Error("Missing installed lifecycle evidence path");
  const instance = randomUUID();
  appendFileSync(target, JSON.stringify({ pid: process.pid, instance, phase: "extension-loaded" }) + "\n");
  const record = (phase: string, reason: string, ctx: ExtensionContext) => {
    appendFileSync(target, JSON.stringify({ pid: process.pid, instance, phase, reason,
      sessionId: ctx.sessionManager.getSessionId() }) + "\n");
  };
  pi.on("session_start", (value, ctx) => record("start", value.reason, ctx));
  pi.on("session_shutdown", (value, ctx) => record("shutdown", value.reason, ctx));
  pi.registerCommand("fixture-reload", {
    description: "Invoke the installed Pi extension reload",
    async handler(_args, ctx) { await ctx.reload(); },
  });
}
