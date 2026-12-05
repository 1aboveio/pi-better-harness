#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { register as registerLoader } from "node:module";
import { pathToFileURL } from "node:url";
import { register } from "tsx/esm/api";

register();
const { remoteSessionsEnabled } = await import("../src/remote-feature.ts");
if (remoteSessionsEnabled()) {
  // Pi installs extensions with --legacy-peer-deps. An external CLI can use
  // Pi's own SDK when there is no separately installed peer beside the package.
  try {
    import.meta.resolve("@earendil-works/pi-coding-agent");
  } catch (error) {
    if (error.code !== "ERR_MODULE_NOT_FOUND") throw error;
    const lookup = process.platform === "win32" ? "where.exe" : "which";
    const piPath = execFileSync(lookup, ["pi"], { encoding: "utf8" }).trim().split(/\r?\n/)[0];
    registerLoader("./pi-sdk-loader.mjs", import.meta.url, { data: pathToFileURL(realpathSync(piPath)).href });
  }
}
const { main } = await import("../src/remote-cli.ts");
process.exitCode = await main(process.argv.slice(2));
