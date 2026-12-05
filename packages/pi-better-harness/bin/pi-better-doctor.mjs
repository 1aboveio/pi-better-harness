#!/usr/bin/env node
import { runDoctor } from "../lib/runtime-doctor.mjs";

const usage = "Usage: pi-better-doctor [--json] [--probe]";
const args = process.argv.slice(2);
if (args.includes("--help")) console.log(usage);
else if (args.some(arg => arg !== "--json" && arg !== "--probe")) {
  console.error(usage);
  process.exitCode = 2;
} else {
  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.on("SIGINT", cancel).on("SIGTERM", cancel);
  try {
    const { report, text } = await runDoctor({ probe: args.includes("--probe"), signal: controller.signal });
    console.log(args.includes("--json") ? JSON.stringify(report, null, 2) : text);
  } catch {
    console.error("Runtime Doctor could not load. Check the host Node version and reinstall matching Harness and Server packages.");
    process.exitCode = 1;
  } finally {
    process.off("SIGINT", cancel).off("SIGTERM", cancel);
  }
}
