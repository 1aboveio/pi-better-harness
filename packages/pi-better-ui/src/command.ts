import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export function registerUiGen(pi: ExtensionAPI): void {
  pi.on("input", event => {
    if (event.source === "extension" || !/^\/ui-gen(?:\s|$)/.test(event.text)) return;
    // Let Pi expand the skill in the original turn, preserving images and quoted arguments.
    const question = event.text.slice("/ui-gen".length).trimStart();
    return { action: "transform", text: question ? `/skill:ui-gen ${question}` : "/skill:ui-gen" };
  });
}
