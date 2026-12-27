import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const surface = String.raw`(?:(?:interactive|filterable|searchable)\s+(?:(?:browser|result)\s+)?(?:page|table|view)|(?:local\s+)?(?:browser(?:\s+result)?|result)\s+page)\b(?!\s+(?:example|mockup|screenshot|description|explanation|tutorial|code)\b)`;
const requestedSurface = String.raw`(?:(?:a|an|the|this|that)\s+)?${surface}`;
const requestLead = String.raw`(?:^|[.!?\n])\s*(?:(?:can|could|would)\s+you\s+)?(?:please\s+)?`;
const display = String.raw`(?:show|display|present|render|open|create|make|give|provide|build|generate)\b`;
const format = String.raw`(?:in|on|as|into|with)`;
const englishRequest = new RegExp(
  String.raw`${requestLead}${display}(?:\s+me)?\s+${requestedSurface}|` +
  String.raw`${requestLead}${display}(?!\s+(?:me\s+)?how\b)[^.!?\n]{1,180}?\s+${format}\s+${requestedSurface}`, "i",
);
const englishOptOut = new RegExp(
  String.raw`\b(?:not|no|rather\s+than|instead\s+of)\s+(?:${format}\s+)?${requestedSurface}|` +
  String.raw`\b(?:do\s+not|don['’]t|never|avoid|skip)\s+${display}\s+(?:[^,.!?;\n]{1,180}?\s+${format}\s+)?${requestedSurface}|` +
  String.raw`${requestLead}${display}[^.!?\n]{0,180}?\s+without\s+(?:(?:opening|creating|generating|using|displaying|making)\s+)?${requestedSurface}|` +
  String.raw`(?:^|[,;.!?\n])\s*(?:please\s+)?(?:(?:plain\s+)?text\s+only|(?:just|only)\s+(?:plain\s+)?text)(?:\s+please)?\s*(?=[,;.!?\n]|$)`, "i",
);
const chineseSurface = "(?:浏览器(?:结果)?页面?|本机结果页面?|可筛选(?:的)?(?:表格|页面)|交互(?:式|的)?(?:页面|表格|展示))(?![的面])";
const chineseResult = String.raw`(?:一个|一张|一份)?\s*${chineseSurface}`;
const chineseRequest = new RegExp(
  String.raw`(?:^|[。！？；\n])\s*(?:请|能否|能不能|帮我)?\s*(?:(?:用|做|生成|打开|提供|给我|以)|` +
  String.raw`(?:把|将)[^。！？；\n]{1,100}?(?:做成|制成|转成|放在|放进|展示为|显示在|呈现为|呈现在))\s*${chineseResult}`,
);
const chineseOptOut = new RegExp(
  String.raw`(?:不要|不用|无需|不必|别|不需要|不)\s*(?:(?:使用|用|以|给我|做成|生成|打开|提供|改成|展示为|显示在)\s*)?${chineseResult}|` +
  String.raw`(?:^|[，。！？；\n])\s*(?:请\s*)?(?:只|仅)(?:需要|需|要|用|给|提供|输出|显示|展示|回复)?\s*(?:纯文本|文字)(?:回答|说明|回复)?\s*(?=[，。！？；\n]|$)`,
);

export function requestsResultPage(text: string): boolean {
  if (/^\s*(?:\/(?:skill:)?ui-gen(?:\s|$)|<skill name="ui-gen" [^\n]+>\n)/.test(text)) return true;
  // A declined format can also look like the requested format inside a display request.
  return (englishRequest.test(text) || chineseRequest.test(text)) && !englishOptOut.test(text) && !chineseOptOut.test(text);
}

export function registerUiGen(pi: ExtensionAPI): void {
  pi.on("input", event => {
    if (event.source === "extension" || !/^\/ui-gen(?:\s|$)/.test(event.text)) return;
    // Let Pi expand the skill in the original turn, preserving images and quoted arguments.
    const question = event.text.slice("/ui-gen".length).trimStart();
    return { action: "transform", text: question ? `/skill:ui-gen ${question}` : "/skill:ui-gen" };
  });
}
