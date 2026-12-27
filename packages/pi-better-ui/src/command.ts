import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const surface = String.raw`(?:(?:interactive|filterable|searchable)\s+(?:(?:browser|result)\s+)?(?:page|table|view)|interactive\s+(?:chart|graph|diagram|calculator)|(?:local\s+)?(?:browser(?:\s+result)?|result)\s+page)\b(?!\s+(?:example|mockup|screenshot|description|explanation|tutorial|code)\b)`;
const requestedSurface = String.raw`(?:(?:a|an|the|this|that)\s+)?${surface}`;
const requestLead = String.raw`(?:^|[.!?\n])\s*(?:(?:can|could|would)\s+you\s+)?(?:please\s+)?`;
const display = String.raw`(?:show|display|present|render|open|create|make|give|provide|build|generate)\b`;
const englishRequest = new RegExp(
  String.raw`${requestLead}${display}(?:\s+me)?\s+${requestedSurface}|` +
  String.raw`${requestLead}${display}(?!\s+(?:me\s+)?how\b)[^.!?\n]{1,180}?\s+(?:in|on|as|into|with)\s+${requestedSurface}`, "i",
);
const chineseSurface = "(?:浏览器(?:结果)?页面?|本机结果页面?|可筛选(?:的)?(?:表格|页面)|交互(?:式|的)?(?:页面|表格|展示|关系图|图表|图(?!表)|计算器))(?![的面])";
const chineseRequest = new RegExp(
  String.raw`(?:^|[。！？；\n])\s*(?:请|能否|能不能|帮我)?\s*(?:(?:用|做|生成|打开|提供|给我|以)|` +
  String.raw`(?:把|将)[^。！？；\n]{1,100}?(?:做成|制成|转成|放在|放进|展示为|显示在|呈现为|呈现在))\s*(?:一个|一张|一份)?\s*${chineseSurface}`,
);

export function requestsResultPage(text: string): boolean {
  if (/^\s*(?:\/(?:skill:)?ui-gen(?:\s|$)|<skill name="ui-gen" [^\n]+>\n)/.test(text)) return true;
  // The page must be the requested object or the display format for the requested content.
  return englishRequest.test(text) || chineseRequest.test(text);
}

export function registerUiGen(pi: ExtensionAPI): void {
  pi.on("input", event => {
    if (event.source === "extension" || !/^\/ui-gen(?:\s|$)/.test(event.text)) return;
    // Let Pi expand the skill in the original turn, preserving images and quoted arguments.
    const question = event.text.slice("/ui-gen".length).trimStart();
    return { action: "transform", text: question ? `/skill:ui-gen ${question}` : "/skill:ui-gen" };
  });
}
