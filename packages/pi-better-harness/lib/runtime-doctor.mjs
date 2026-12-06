import { createRequire } from "node:module";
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
