import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const alias = "/ui-gen";

export function registerUiGen(pi: ExtensionAPI): void {
  pi.on("input", event => {
    if (event.source === "extension" || !event.text.startsWith(alias)) return;
    const suffix = event.text.slice(alias.length);
    const args = suffix.trimStart();
    if (suffix && suffix === args) return;
    // Pi expands the shipped skill on the original message, keeping its images and arguments.
    return { action: "transform", text: args ? `/skill:ui-gen ${args}` : "/skill:ui-gen" };
  });
}
