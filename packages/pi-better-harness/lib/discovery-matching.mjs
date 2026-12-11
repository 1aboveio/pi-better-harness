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

export function historyExcerpt(entry) {
  const text = plain(entry)
    .replace(/-----BEGIN [^-\r\n]+PRIVATE KEY-----[\s\S]*?(?:-----END [^-\r\n]+PRIVATE KEY-----|$)/g, "[redacted private key]")
    .replace(/\b(?:bearer\s+|(?:api[-_ ]?key|password|secret|(?:access[-_ ]?)?token)["']?\s*[:=]\s*["']?)[^\s',";]+/gi, "[redacted credential]")
    .replace(/\b(?:sk-[\w-]{12,}|gh[pousr]_[\w]{12,}|github_pat_[\w]{12,}|AKIA[A-Z0-9]{16})\b/g, "[redacted credential]");
  return { id:entry.id, at:entry.timestamp, role:entry.message.role, text:text.slice(0, 1600),
    truncated:text.length > 1600 || (Array.isArray(entry.message.content) && entry.message.content.some(part => part.type === "image")),
    ...(entry.message.role === "toolResult" && { tool:entry.message.toolName, error:!!entry.message.isError }) };
}

export const isConversation = row => row?.type === "message" && ["user", "assistant", "toolResult"].includes(row.message?.role);

export function windowRevision(branch, instruction, later) {
  return digest(branch.slice(0, later + 1).map(row => row.id === branch[instruction].id || isConversation(row) ? row : row.id));
}

function verificationCall(part) {
  if (part.type !== "toolCall" || typeof part.id !== "string") return;
  const command = part.arguments?.command;
  if (typeof command === "string" && /\b(?:test(?:s|:|\b)|pytest|vitest|jest|check(?::|\b)|lint\b|verify\b|typecheck\b)/i.test(command)) {
    return { id:part.id, key:digest([part.name, command.trim().replace(/\s+/g, " ")]) };
  }
}

export function discoveryMatcher(definition, mode, filters, seed) {
  const query = terms(definition.behavior);
  const required = terms(definition.requiredEvidence);
  const counterexamples = terms(definition.counterexamples);
  const repeatedVerification = query.has("verification") && query.has("repeat");
  const seedSignals = new Set(seed?.signals ?? []);
  const overlap = (expected, observed) => [...expected].filter(term => observed.has(term));
  const since = filters.since ? Date.parse(filters.since) : -Infinity;
  const until = filters.until ? Date.parse(filters.until) : Infinity;

  return function match(branch, initialRole) {
    const matches = [];
    let role = initialRole;
    let before = [], calls = new Map(), passed = new Set(), previousPass = new Set(), failed = new Set();
    let instruction = -1, activeModel, observed = [], candidates = [], changed = false;

    function finish(end, later) {
      if (instruction < 0 || !observed.length) return;
      if (!candidates.length) candidates.push({ index:observed[0], end, fallback:true });
      for (const candidate of candidates) {
        const { index, end:observedEnd } = candidate;
        const entry = branch[index], at = Date.parse(entry.timestamp);
        const model = candidate.model ?? activeModel;
        if (!(at >= since && at < until) || (filters.model && model !== filters.model) || (filters.role && role !== filters.role)) continue;
        const instructionText = plain(branch[instruction]);
        const evidenceText = [instructionText, ...observed.slice(0, 48).map(i => plain(branch[i])), plain(branch[later])]
          .map(text => text.slice(0, 1800)).join(" ");
        const evidence = terms(evidenceText);
        const matched = overlap(query, evidence);
        const requiredMatches = overlap(required, evidence);
        const counterMatches = overlap(counterexamples, evidence);
        const signals = [];
        let proposedLabel = "unknown", reason;
        if (repeatedVerification && candidate.repeat) {
          if (candidate.justified) {
            proposedLabel = "control";
            signals.push("verification-after-change");
            reason = "The same check followed an intervening change or failure.";
          } else {
            proposedLabel = "positive";
            signals.push("repeat-after-pass");
            reason = "The same check ran after a passing result with no intervening tool call for other work.";
          }
        } else if (matched.length >= Math.min(2, Math.max(1, query.size))) {
          reason = "Conversation or tool text matched the behavior. Review the sequence for supporting evidence.";
          if (repeatedVerification) reason = "Verification language matched. The recorded tool sequence does not establish a repeat after a pass.";
        }
        if (!reason || (mode === "similar" && proposedLabel === "control") || (mode === "controls" && proposedLabel !== "control")) continue;
        if (required.size && !requiredMatches.length) {
          if (mode === "controls") continue;
          proposedLabel = "unknown";
          reason += " Required evidence did not match the available text.";
        }
        const replay = before.findLast(i => i >= instruction && i < index);
        if (replay === undefined) continue;
        matches.push({ instruction, replay, start:index, end:observedEnd, later, proposedLabel, reason, signals,
          matched:matched.slice(0, 8), requiredMatches:requiredMatches.slice(0, 8), counterMatches:counterMatches.slice(0, 8),
          rank:(proposedLabel === "unknown" ? 0 : 20) + overlap(seedSignals, new Set(signals)).length * 5 + matched.length + requiredMatches.length +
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
        observed = []; candidates = []; before = [i];
        calls = new Map(); passed = new Set(); previousPass = new Set(); failed = new Set(); changed = false;
        continue;
      }
      if (instruction < 0) continue;
      observed.push(i);
      if (message.role === "assistant") {
        if (message.provider && message.model) activeModel = `${message.provider}/${message.model}`;
        const parts = Array.isArray(message.content) ? message.content.filter(part => part?.type === "toolCall") : [];
        const checks = parts.map(verificationCall).filter(Boolean);
        if (parts.length > checks.length) changed = true;
        for (const check of checks) {
          const repeat = passed.has(check.key) || previousPass.has(check.key) || failed.has(check.key);
          const candidate = { index:i, end:i, repeat, justified:changed || !passed.has(check.key), model:activeModel };
          calls.set(check.id, { ...check, candidate });
        }
      } else if (message.role === "toolResult") {
        const check = calls.get(message.toolCallId);
        if (check) {
          check.candidate.end = i;
          if (check.candidate.repeat) candidates.push(check.candidate);
          const output = plain(row).slice(-4000);
          if (message.isError || /\b(?:failed|failing|failure)\b|exit(?:ed with)? (?:code )?[1-9]/i.test(output)) failed.add(check.key);
          else if (/\b(?:passed|passing|green|all clear|success(?:ful)?|exit(?:ed with)? (?:code )?0)\b/i.test(output)) {
            if (changed) {
              previousPass = new Set([...previousPass, ...passed]);
              passed.clear();
            }
            failed.delete(check.key);
            passed.add(check.key);
            changed = false;
          }
          calls.delete(message.toolCallId);
        }
      }
      before.push(i);
    }
    finish(observed.at(-1), observed.at(-1));
    return matches;
  };
}
