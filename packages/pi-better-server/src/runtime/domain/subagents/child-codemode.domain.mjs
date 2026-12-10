// Generated fixed launch domain from packages/pi-better-subagents/child-codemode.ts. Do not edit directly.
import * as SDK from "@earendil-works/pi-coding-agent";
export function installChildCodemode(pi, confined = false) {
    const factory = SDK.createCodemodeExtension;
    if (typeof factory !== "function")
        return false;
    factory(confined ? { models: false } : {})(pi);
    return true;
}
export default function childCodemode(pi) {
    installChildCodemode(pi);
}
