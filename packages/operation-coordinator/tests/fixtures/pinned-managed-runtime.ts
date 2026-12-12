import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const productionBase = "675852f9e740db1d3e0fa2dbd91b401baa27461a";
const fixture = "packages/operation-coordinator/tests/fixtures/pinned-managed-runtime.ts";

export function preparePinnedRuntime(repo: string, target: string, { primeCache = false } = {}) {
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, maxBuffer: 16 * 1024 * 1024, timeout: 10_000 });
    const { packages } = JSON.parse(git("show", `${productionBase}:package-lock.json`).toString());
    // npm ci validates the original workspace graph, so retain its manifests
    // even though the historical daemon only needs the archived Server source.
    const manifests = Object.values(packages as Record<string, { link?: boolean; resolved: string }>)
        .filter(entry => entry.link).map(entry => `${entry.resolved}/package.json`);
    mkdirSync(target, { mode: 0o700 });
    execFileSync("tar", ["-xf", "-", "-C", target], { timeout: 10_000, input: git("archive", productionBase,
        "package.json", "package-lock.json", ...manifests,
        "packages/pi-better-server/src", "packages/pi-better-server/scripts/private-runtime") });
    const install = spawnSync("npm", ["ci", "--workspace=pi-better-server", "--include-workspace-root",
        "--include=dev", "--include=optional", "--ignore-scripts", "--no-audit", "--no-fund", "--update-notifier=false",
        "--replace-registry-host=never", primeCache ? "--prefer-offline" : "--offline"], {
        cwd: target, encoding: "utf8", timeout: 120_000,
    });
    if (install.status !== 0) {
        const hint = primeCache ? "" : `\nPrime the historical npm cache with: node --import tsx ${fixture} --prime-cache`;
        throw new Error(`Pinned runtime npm ci failed (${install.error ?? install.signal ?? install.status})\n${install.stderr?.trim() ?? ""}${hint}`);
    }
    if (primeCache) process.stdout.write(install.stdout);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
    if (process.argv.slice(2).join(" ") !== "--prime-cache") throw new Error(`Usage: node --import tsx ${fixture} --prime-cache`);
    const scratch = mkdtempSync(join(tmpdir(), "pinned-runtime-cache-"));
    try {
        preparePinnedRuntime(fileURLToPath(new URL("../../../../", import.meta.url)), join(scratch, "prior"), { primeCache: true });
    } finally {
        rmSync(scratch, { recursive: true, force: true });
    }
}
