import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export function requestsResultPage(text: string): boolean {
  if (/^\s*(?:\/(?:skill:)?ui-gen(?:\s|$)|<skill name="ui-gen" [^\n]+>\n)/.test(text)) return true;
  // Keep opt-in anchored to requests, not mentions of browser pages in questions, code or quotes.
  return /(?:^|[.!?\n]\s*)(?:please\s+)?(?:can you |could you |would you )?(?:show|open|create|make|give|render|provide|build|generate)\b(?!\s+(?:me\s+)?how\b)[^.!?\n]{0,180}\b(?:(?:interactive|filterable)\s+(?:browser\s+)?(?:page|table|view)|(?:local\s+)?(?:browser|result)\s+page)\b/i.test(text) ||
    /(?:^|[。！？；\n])\s*(?:请|能否|能不能|帮我)?(?:用|做|生成|打开|提供|给我|把|以)[^。！？；\n]{0,100}(?:浏览器(?:结果)?页|本机结果页|可筛选(?:的)?(?:表格|页面)|交互(?:式|的)?(?:页面|表格|展示))/.test(text);
}

export function registerUiGen(pi: ExtensionAPI): void {
  pi.on("input", event => {
    if (event.source === "extension" || !/^\/ui-gen(?:\s|$)/.test(event.text)) return;
    // Let Pi expand the skill in the original turn, preserving images and quoted arguments.
    const question = event.text.slice("/ui-gen".length).trimStart();
    return { action: "transform", text: question ? `/skill:ui-gen ${question}` : "/skill:ui-gen" };
  });
}
