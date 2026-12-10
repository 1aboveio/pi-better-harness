// Generated fixed launch domain from packages/pi-better-subagents/catalog-overlay.ts. Do not edit directly.
import { createHash } from "node:crypto";
export function overlayDigest(value = {}) {
    const canonical = Object.fromEntries(Object.keys(value).sort().map(id => [id,
        Object.fromEntries(Object.entries(value[id]).sort(([a], [b]) => a.localeCompare(b))),
    ]));
    return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}
