import { createHash } from "node:crypto";

const affinityHeaders = ["session_id", "session-id", "x-session-id", "x-session-affinity", "x-client-request-id"];
const systemRoles = new Set(["system", "developer"]);
const safeFields = new Set([
  "model", "instructions", "tools", "tool_choice", "parallel_tool_calls", "prompt_cache_key", "prompt_cache_retention",
  "reasoning", "reasoning_effort", "temperature", "top_p", "max_tokens", "max_completion_tokens", "max_output_tokens",
  "role", "content", "text", "type", "function", "name", "parameters", "properties", "tool_calls", "arguments",
]);
const json = value => JSON.stringify(value);
export const sha256 = value => createHash("sha256").update(value).digest("hex");

export function requestParts({ body, headers }) {
  const { messages, input, stream, stream_options, tool_stream, ...settings } = body;
  const history = messages ?? input;
  if (!Array.isArray(history) || !history.length || Boolean(messages) === Boolean(input) || !settings.model) {
    throw new Error("Invalid serialized provider request");
  }
  const affinity = Object.fromEntries(affinityHeaders.filter(key => headers[key] != null).map(key => [key, headers[key]]));
  return { key: messages ? "messages" : "input", history, settings, affinity };
}

export function toolNames(capture) {
  return (capture.body.tools ?? []).map(tool => tool.function?.name ?? tool.name);
}

function difference(before, after, path, append = false) {
  if (before === after) return;
  if (Array.isArray(before) && Array.isArray(after)) {
    for (let i = 0; i < Math.min(before.length, after.length); i++) {
      const changed = difference(before[i], after[i], `${path}[${i}]`);
      if (changed) return changed;
    }
    if (before.length > after.length || (!append && before.length < after.length)) return `${path}[${Math.min(before.length, after.length)}]`;
    return;
  }
  if (before && after && typeof before === "object" && typeof after === "object" && !Array.isArray(before) && !Array.isArray(after)) {
    const keys = Object.keys(before);
    const nextKeys = Object.keys(after);
    for (let i = 0; i < Math.min(keys.length, nextKeys.length); i++) {
      const key = keys[i];
      // The engine consumes JSON in wire order. Report the object on an order change,
      // and stop at the container when its keys or values can be user-supplied.
      if (key !== nextKeys[i]) return path;
      const safe = path === "headers" ? affinityHeaders.includes(key) : !path.endsWith(".properties") && safeFields.has(key);
      const changed = safe ? difference(before[key], after[key], `${path}.${key}`)
        : json(before[key]) === json(after[key]) ? undefined : path;
      if (changed) return changed;
    }
    if (keys.length !== nextKeys.length) return path;
    return;
  }
  return path;
}

export function assertPrefix(previous, current, turn, { newHistory = false } = {}) {
  const a = requestParts(previous);
  const b = requestParts(current);
  const path = `body.${a.key}`;
  const changed = a.key !== b.key ? path : difference(a.settings, b.settings, "body") ??
    difference(a.affinity, b.affinity, "headers") ?? (newHistory
      ? difference(a.history.filter(item => systemRoles.has(item.role)), b.history.filter(item => systemRoles.has(item.role)), path)
      : difference(a.history, b.history, path, true));
  if (changed) throw new Error(`${turn}: cached prefix changed at ${changed}`);
}

// Replay the complete conditioning fields in a stable, appendable framing. No credentials or streaming options enter the prompt.
export function enginePrompt(capture) {
  const { key, history, settings, affinity } = requestParts(capture);
  return [json({ key, settings, affinity }), ...history.map(json), ""].join("\n");
}

export function requestDigests(capture) {
  const { history, settings, affinity } = requestParts(capture);
  return { request: sha256(enginePrompt(capture)), settings: sha256(json(settings)), tools: sha256(json(settings.tools ?? [])),
    system: sha256(json([settings.instructions, history.filter(item => systemRoles.has(item.role))])),
    history: sha256(json(history)), affinity: sha256(json(affinity)) };
}
