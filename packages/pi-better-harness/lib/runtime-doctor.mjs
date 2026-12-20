import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export async function runDoctor(options) {
  const require = createRequire(import.meta.url);
  const engine = pathToFileURL(require.resolve("pi-better-server/dist/doctor.mjs")).href;
  const { collectDoctorReport, formatDoctorReport } = await import(engine);
  let piModule;
  try { piModule = import.meta.resolve("@earendil-works/pi-coding-agent"); } catch { /* Pi is optional for Doctor. */ }
  const report = await collectDoctorReport({ ...options, piModule, harnessManifest: require.resolve("../package.json") });
  return { report, text: formatDoctorReport(report) };
}

const tones = { pass: "success", fail: "error", warn: "warning", unknown: "muted", "not-tested": "dim" };

export function formatDoctorSummary(report, { color = (_tone, value) => value, detailHint = "" } = {}) {
  const counts = { pass: 0, fail: 0, warn: 0, unknown: 0, "not-tested": 0 };
  const primaryIds = new Set(report.primaryBlockers);
  const blockers = [];
  const otherFailures = [];
  const warnings = [];
  const upgrade = report.checks.find(check => check.id === "execution.embedded.upgrade");
  for (const check of report.checks) {
    counts[check.status]++;
    if (primaryIds.has(check.id)) blockers.push(check);
    else if (check.status === "fail") otherFailures.push(check);
    else if (check.status === "warn") warnings.push(check);
  }
  const priorities = [...blockers, ...otherFailures, ...warnings];
  const limit = 4;
  const hidden = priorities.length - limit;
  const hint = [hidden > 0 ? `${hidden} more findings.` : "", detailHint].filter(Boolean).join(" ");
  return [
    color("accent", "Runtime Doctor") + ` v${report.schemaVersion} (${report.mode}, redacted)`,
    Object.entries(counts).map(([status, count]) => color(count ? tones[status] : "dim", `${count} ${status}`)).join("  "),
    ...(upgrade ? [upgrade.detail] : []),
    "",
    color(blockers.length ? "error" : "muted", `Primary blockers: ${blockers.length || "none observed"}`),
    ...priorities.slice(0, limit).map(({ id, status, detail }) => `${color(tones[status], `[${status}]`)} ${id}\n  ${detail}`),
    ...(hint ? ["", color("muted", hint)] : []),
  ].join("\n");
}

export async function exportDoctorReport(report) {
  const directory = await mkdtemp(join(tmpdir(), "pi-runtime-doctor-"));
  const path = join(directory, "report.json");
  try {
    await writeFile(path, `${JSON.stringify(report, null, 2)}\n`, { flag: "wx", mode: 0o600 });
    return path;
  } catch (error) {
    await rm(directory, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}
