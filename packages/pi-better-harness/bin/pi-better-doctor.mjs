#!/usr/bin/env node
import { styleText } from "node:util";
import { exportDoctorReport, formatDoctorSummary, runDoctor } from "../lib/runtime-doctor.mjs";

const usage = "Usage: pi-better-doctor [--probe] [--full | --json | --export]";
const outputFlags = ["--full", "--json", "--export"];
const colors = { accent: "cyan", success: "green", error: "red", warning: "yellow", muted: "gray", dim: "dim" };
const args = process.argv.slice(2);
if (args.includes("--help")) console.log(usage);
else if (args.some(arg => arg !== "--probe" && !outputFlags.includes(arg)) || outputFlags.filter(arg => args.includes(arg)).length > 1) {
  console.error(usage);
  process.exitCode = 2;
} else {
  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.on("SIGINT", cancel).on("SIGTERM", cancel);
  try {
    const { report, text } = await runDoctor({ probe: args.includes("--probe"), signal: controller.signal });
    if (args.includes("--export")) {
      try {
        console.log(await exportDoctorReport(report));
      } catch {
        console.error("Runtime Doctor could not save the report to the system temporary folder.");
        process.exitCode = 1;
      }
    } else if (args.includes("--json")) console.log(JSON.stringify(report, null, 2));
    else if (args.includes("--full") || !process.stdout.isTTY) console.log(text);
    else console.log(formatDoctorSummary(report, {
      color: (tone, value) => styleText(colors[tone], value),
      detailHint: "Use --full for all checks or --export to save a JSON report.",
    }));
  } catch {
    console.error("Runtime Doctor could not load. Check the host Node version and reinstall matching Harness and Server packages.");
    process.exitCode = 1;
  } finally {
    process.off("SIGINT", cancel).off("SIGTERM", cancel);
  }
}
