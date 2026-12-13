// Generated fixed launch domain from packages/pi-better-subagents/runtime-generation-lease.mjs. Do not edit directly.
import { fstatSync, lstatSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
export function assertRuntimeGenerationLease(fd) {
    const lease = fstatSync(fd, { bigint: true });
    if (process.platform !== "win32") {
        if (lease.isFIFO())
            return;
    }
    else if (lease.isFile() && lease.nlink === 1n) {
        // Both the bundled and fixed-domain bootstrap may be inside a retained copy.
        let directory = dirname(fileURLToPath(import.meta.url));
        while (dirname(directory) !== directory) {
            if (basename(dirname(directory)) === "runtime-generations-windows-v1" && /^live-(?:[a-f0-9]{64}|[1-9]\d*-[A-Za-z0-9]{6})$/.test(basename(directory))) {
                const expected = lstatSync(join(directory, "lease-v1"), { bigint: true });
                if (expected.isFile() && expected.nlink === 1n && lease.dev === expected.dev && lease.ino === expected.ino)
                    return;
                break;
            }
            directory = dirname(directory);
        }
    }
    throw new Error("Missing retained runtime generation lease");
}
