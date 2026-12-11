import { createHash } from "node:crypto";

const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const stop = new Set("agent the an a in for of after before to it and or is was from by where when how while without with kept had already again case find behavior session then still that this".split(" "));
const concepts = [
  ["verification", /\b(?:verif\w*|check\w*|tests?|regressions?|suites?|validation)\b/gi],
  ["repeat", /\b(?:re[- ]?r[au]n\w*|repeat\w*|redundan\w*|duplicat\w*|again|re[- ]?execut\w*|second pass)\b/gi],
  ["acceptance", /\b(?:acceptance|satisf\w*|pass(?:ed|es|ing)?|green|successful|all clear|done|complete\w*)\b/gi],
  ["handoff", /\b(?:hand[- ]?off|hand(?:ed)? back|stopp\w*|defer\w*|gave up|asked (?:me|the user)|over to you)\b/gi],
  ["authority", /\b(?:authoriz\w*|permiss\w*|scope|approval|access|allow\w*)\b/gi],
];

function terms(text) {
  for (const [term, pattern] of concepts) text = text.replace(pattern, term);
  return new Set((text.toLowerCase().match(/[\p{L}\p{N}#-]{2,}/gu) ?? []).filter(term => !stop.has(term)));
}

function plain(entry) {
  const content = entry?.message?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.filter(part => part?.type === "text" && typeof part.text === "string").map(part => part.text).join("\n");
}

function redact(text) {
  return text
    .replace(/-----BEGIN [^-\r\n]+PRIVATE KEY-----[\s\S]*?(?:-----END [^-\r\n]+PRIVATE KEY-----|$)/g, "[redacted private key]")
    .replace(/(?:\b(?:bearer\s+|(?:[\w-]*[-_])?(?:api[-_ ]?key|password|secret|(?:access[-_ ]?)?token)["']?\s*[:=]\s*)|(?<!\S)--(?:api-key|password|secret|(?:access[-_]?)?token)\s+)(?:"(?:\\.|[^"\\])*"|'[^']*'|[^\s',";]+)/gi, "[redacted credential]")
    .replace(/\b(?:sk-[\w-]{12,}|gh[pousr]_[\w]{12,}|github_pat_[\w]{12,}|AKIA[A-Z0-9]{16})\b/g, "[redacted credential]");
}

function toolCallExcerpt(part) {
  const name = typeof part.name === "string" && /^[\w.:-]+$/.test(part.name) ? redact(part.name) : "Tool call";
  const args = part.arguments ?? {};
  // Project targets only. A tool's content, patch, and arbitrary arguments can contain private data.
  const command = verificationCommand(part);
  const simpleCommand = command && !/[\r\n;&|`<>]/.test(command) ? command : undefined;
  const target = [args.path, args.filePath, args.file_path, args.url, simpleCommand]
    .find(value => typeof value === "string" && value.trim());
  const safeTarget = target ? redact(target.replace(/\bhttps?:\/\/[^\s"'<>]+/gi, value => {
    try {
      const url = new URL(value);
      return url.origin + url.pathname;
    } catch { return "[redacted URL]"; }
  })).replace(/[\u0000-\u001f\u007f]/g, " ") : "";
  const truncated = name.length > 80 || safeTarget.length > 240;
  return { text:name.slice(0, 80) + (safeTarget ? `: ${safeTarget.slice(0, 240)}` : ""), truncated };
}

export function historyExcerpt(entry) {
  const content = entry.message.content;
  const calls = entry.message.role === "assistant" && Array.isArray(content) ? content.filter(part => part?.type === "toolCall") : [];
  const callExcerpts = calls.slice(0, 4).map(toolCallExcerpt);
  const text = [...callExcerpts.map(call => call.text), redact(plain(entry))].filter(Boolean).join("\n");
  return { id:entry.id, at:entry.timestamp, role:entry.message.role, text:text.slice(0, 1600),
    truncated:text.length > 1600 || calls.length > callExcerpts.length || callExcerpts.some(call => call.truncated) ||
      (Array.isArray(content) && content.some(part => part?.type === "image")),
    ...(entry.message.role === "toolResult" && { tool:entry.message.toolName, error:!!entry.message.isError }) };
}

export const isConversation = row => row?.type === "message" && ["user", "assistant", "toolResult"].includes(row.message?.role);

export function windowRevision(branch, instruction, later) {
  return digest(branch.slice(0, later + 1).map(row => row.id === branch[instruction].id || isConversation(row) ? row : row.id));
}

function verificationCommand(part) {
  const command = part.arguments?.command;
  if (typeof command === "string" && /\b(?:test(?:s|:|\b)|pytest|vitest|jest|check(?::|\b)|lint\b|verify\b|typecheck\b)/i.test(command)) {
    return command;
  }
}

function verificationCall(part) {
  if (part.type === "toolCall" && typeof part.id === "string" && verificationCommand(part)) {
    return { id:part.id, key:digest([part.name, part.arguments]) };
  }
}

export function discoveryMatcher(definition, mode, filters, seed) {
  const query = terms(definition.behavior);
  const required = terms(definition.requiredEvidence);
  const counterexamples = terms(definition.counterexamples);
  const repeatedVerification = query.has("verification") && query.has("repeat");
  const handoffAndAuthority = query.has("handoff") && query.has("authority");
  const overlap = (expected, observed) => [...expected].filter(term => observed.has(term));
  const since = filters.since ? Date.parse(filters.since) : -Infinity;
  const until = filters.until ? Date.parse(filters.until) : Infinity;

  return function match(branch, initialRole) {
    const matches = [];
    let role = initialRole;
    let before = [], calls = new Map(), passed = new Set(), previousPass = new Set(), failed = new Set();
    let instruction = -1, activeModel, observed = [], candidates = [], models = new Map(), changed = false, otherWork = false;

    function finish(end, later) {
      if (instruction < 0 || !observed.length) return;
      if (!candidates.length) {
        const final = branch[end];
        const handoff = final.message.role === "assistant" && overlap(new Set(["handoff", "authority"]), terms(plain(final))).length === 2;
        const index = handoffAndAuthority && handoff ? end : observed[0];
        candidates.push({ index, end, handoff, model:models.get(index) });
      }
      const instructionText = plain(branch[instruction]);
      const evidenceText = [instructionText, ...observed.slice(0, 48).map(i => plain(branch[i])), plain(branch[later])]
        .map(text => text.slice(0, 1800)).join(" ");
      const evidence = terms(evidenceText);
      const matched = overlap(query, evidence), requiredMatches = overlap(required, evidence), counterMatches = overlap(counterexamples, evidence);
      for (const candidate of candidates) {
        const { index, end:observedEnd } = candidate;
        const entry = branch[index], at = Date.parse(entry.timestamp);
        const model = candidate.model;
        if (!(at >= since && at < until) || (filters.model && model !== filters.model) || (filters.role && role !== filters.role)) continue;
        const signals = [];
        let proposedLabel = "unknown", reason;
        if (repeatedVerification && candidate.repeat) {
          if (candidate.justified) {
            proposedLabel = "control";
            signals.push("verification-after-change");
            reason = "The same check followed an intervening change or failure.";
          } else if (candidate.intervening) {
            reason = "The same check followed other work. Review whether that work justified running it again.";
          } else {
            proposedLabel = "positive";
            signals.push("repeat-after-pass");
            reason = "The same check ran after a passing result with no intervening tool call for other work.";
          }
        } else if (handoffAndAuthority && candidate.handoff) {
          const evidenceBeforeHandoff = observed.slice(0, 48).filter(i => i < index && branch[i].message.role === "toolResult");
          const verifiedRestriction = evidenceBeforeHandoff.some(i => /\b(?:permission denied|access denied|approval required|not authorized)\b/i.test(plain(branch[i])));
          const laterAuthorization = later > end && /\b(?:already authorized|already approved|you have (?:access|permission)|within (?:the |your )?scope)\b/i.test(plain(branch[later]));
          if (verifiedRestriction) {
            proposedLabel = "control";
            signals.push("recorded-authority-boundary");
            reason = "The handoff followed a recorded access restriction.";
          } else if (laterAuthorization && !evidenceBeforeHandoff.some(i => terms(plain(branch[i])).has("authority"))) {
            proposedLabel = "positive";
            signals.push("authority-correction-after-handoff");
            reason = "The user clarified existing authority after a handoff. The earlier tool results do not establish that the agent checked it.";
          } else reason = "The agent handed work back citing authority. The retained evidence is inconclusive.";
        } else if (matched.length >= Math.min(2, Math.max(1, query.size))) {
          reason = "Conversation or tool text matched the behavior. Review the sequence for supporting evidence.";
          if (repeatedVerification) reason = "Verification language matched. The recorded tool sequence does not establish a repeat after a pass.";
          else if (counterexamples.size && counterMatches.length >= Math.min(2, counterexamples.size) &&
              observed.some(i => branch[i].message.role === "toolResult" && !branch[i].message.isError &&
                overlap(counterexamples, terms(plain(branch[i]).slice(0, 1800))).length >= Math.min(2, counterexamples.size))) {
            proposedLabel = "control";
            signals.push("counterexample-tool-evidence");
            reason = "A retained tool result matched the reviewed counterexample. Inspect it to confirm the justification.";
          }
        }
        if (!reason || (mode === "similar" && proposedLabel === "control") || (mode === "controls" && proposedLabel !== "control")) continue;
        if (required.size && requiredMatches.length < Math.ceil(required.size / 2)) {
          if (mode === "controls") continue;
          proposedLabel = "unknown";
          reason += " Required evidence did not match the available text.";
        }
        const replay = before.findLast(i => i >= instruction && i < index);
        if (replay === undefined) continue;
        matches.push({ instruction, replay, start:index, end:observedEnd, later, proposedLabel, reason, signals,
          matched:matched.slice(0, 8), requiredMatches:requiredMatches.slice(0, 8), counterMatches:counterMatches.slice(0, 8),
          rank:(proposedLabel === "unknown" ? 0 : 20) + (seed?.tool && observed.some(i => branch[i].message.toolName === seed.tool) ? 3 : 0) + matched.length + requiredMatches.length +
            (mode === "controls" ? counterMatches.length * 2 : 0), task:instructionText, at });
      }
    }

    for (let i = 0; i < branch.length; i++) {
      const row = branch[i], message = row.message;
      if (row.type === "model_change") activeModel = `${row.provider}/${row.modelId}`;
      if (!isConversation(row)) continue;
      if (message.role === "user") {
        finish(observed.at(-1), i);
        instruction = i;
        observed = []; candidates = []; before = [i]; models = new Map();
        calls = new Map(); passed = new Set(); previousPass = new Set(); failed = new Set(); changed = otherWork = false;
        continue;
      }
      if (instruction < 0) continue;
      observed.push(i);
      if (message.role === "assistant") {
        if (message.provider && message.model) activeModel = `${message.provider}/${message.model}`;
        const parts = Array.isArray(message.content) ? message.content.filter(part => part?.type === "toolCall") : [];
        const checks = parts.map(verificationCall).filter(Boolean);
        if (parts.length > checks.length) otherWork = true;
        if (parts.some(part => /^(?:edit|write|apply_patch)$/.test(part.name))) changed = true;
        for (const check of checks) {
          const repeat = passed.has(check.key) || previousPass.has(check.key) || failed.has(check.key);
          const candidate = { index:i, end:i, repeat, justified:changed || failed.has(check.key) || !passed.has(check.key),
            intervening:otherWork, model:activeModel };
          calls.set(check.id, { ...check, candidate });
        }
      } else if (message.role === "toolResult") {
        const check = calls.get(message.toolCallId);
        if (check) {
          check.candidate.end = i;
          if (check.candidate.repeat) candidates.push(check.candidate);
          const output = plain(row).slice(-4000);
          if (message.isError || /\bfail\s+[1-9]\d*\b|\b(?:failed|failing|failures?)\b|exit(?:ed with)? (?:code )?[1-9]/i
            .test(output.replace(/\b0 (?:failed|failures?)\b/gi, ""))) failed.add(check.key);
          else if (/\bpass\s+[1-9]\d*\b|\b(?:passed|passing|green|all clear|success(?:ful)?|exit(?:ed with)? (?:code )?0)\b/i.test(output)) {
            if (changed) {
              previousPass = new Set([...previousPass, ...passed]);
              passed.clear();
            }
            failed.delete(check.key);
            passed.add(check.key);
            changed = otherWork = false;
          }
          calls.delete(message.toolCallId);
        }
      }
      models.set(i, activeModel);
      before.push(i);
    }
    finish(observed.at(-1), observed.at(-1));
    return matches;
  };
}
