import { appendFileSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// Only the real daemon reports provenance. Pass through every load unchanged,
// and unregister after the three startup modules have been observed.
const cli = fileURLToPath(new URL("runtime/src/cli.ts", import.meta.url));
if (process.env.PI_SERVER_GUARDED_CHILD === "1" && process.argv[1]?.toLowerCase() === cli.toLowerCase()) {
  const paths = ["src/cli.ts", "src/server.ts", "node_modules/@earendil-works/pi-coding-agent/dist/index.js"];
  const expected = new Set(paths.map(path => new URL(`runtime/${path}`, import.meta.url).href.toLowerCase()));
  const record = fields => appendFileSync(`${process.env.PI_MSIX_MANAGED_LOG}.loads.log`, `${JSON.stringify({ pid: process.pid, ...fields })}\n`);
  const marker = process.env.PI_MSIX_ANCESTOR_MARKER;
  if (process.env.PI_MSIX_MANAGED_VERSION_PROBE === "1") {
    const module = new URL("msix-managed-version.mjs", import.meta.url);
    const { default: packageVersion } = await import(module);
    record({ packageVersion, versionModule: fileURLToPath(module) });
  }
  const cwdResolution = createRequire(join(process.cwd(), "control.cjs")).resolve(marker);
  let codeResolution;
  try { codeResolution = createRequire(cli).resolve(marker); }
  catch (error) { codeResolution = { code: error.code }; }
  record({ cwdResolution, codeResolution });
  const hooks = registerHooks({ load(url, context, next) {
    const result = next(url, context);
    if (expected.delete(url.toLowerCase())) {
      record({ loaded: fileURLToPath(url) });
      if (!expected.size) hooks.deregister();
    }
    return result;
  } });
}
