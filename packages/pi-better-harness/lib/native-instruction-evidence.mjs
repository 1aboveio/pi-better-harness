import { createHash } from "node:crypto";
import { nativeInstructionEntry } from "pi-better-subagents/native-instruction-recording.mjs";
import { codexSectionEntry } from "./codex-model-prompt.mjs";

const maxEntries = 50_000;
const modelSectionOpen = "<model_instructions>\n";
const modelSectionClose = "\n</model_instructions>";

function officialSectionRevision(proof, model, text) {
  if (!proof || !model || proof.model !== `${model.provider}/${model.id}` ||
      typeof text !== "string" || !text.startsWith(modelSectionOpen) || !text.endsWith(modelSectionClose)) return;
  const body = text.slice(modelSectionOpen.length, -modelSectionClose.length);
  if (createHash("sha256").update(body).digest("hex") === proof.sha256) {
    return { tag: proof.tag, entryId: proof.entryId };
  }
}

/** Read an already authorized native SessionManager at an inclusive branch point. */
export function reconstructNativeInstructions(manager, source, verifiedRequest) {
  const result = { source, fidelity: "incomplete", sections: [], tools: [], gaps: [] };
  function gap(code, blocking = true, entryId) {
    result.gaps.push({ code, blocking, ...(entryId && { entryId }) });
    return result;
  }
  if (!manager) return gap("session-unavailable");
  if (manager.getSessionId() !== source.sessionId || manager.getCwd() !== source.workspace) return gap("session-scope-mismatch");
  if (!source.branchId || (source.entryId === undefined && source.at === undefined) ||
      (source.at !== undefined && !Number.isFinite(source.at))) return gap("invalid-cutoff");

  const branch = [];
  let cursor = source.branchId;
  let reached = source.entryId === undefined;
  let count = 0;
  while (cursor !== null) {
    if (++count > maxEntries) return gap("branch-limit");
    const entry = manager.getEntry(cursor);
    if (!entry) return gap("branch-entry-unavailable", true, cursor);
    reached ||= entry.id === source.entryId;
    if (reached) branch.push(entry);
    cursor = entry.parentId;
  }
  if (!reached) return gap("entry-outside-branch");
  branch.reverse();

  const sections = new Map();
  const tools = new Map();
  const content = [];
  let codex;
  let recorded;
  let native;
  let checkpointMissing;
  function apply(message, entryId, modelRevision) {
    native = entryId;
    const text = typeof message.content === "string" ? message.content
      : message.content?.filter(part => part.type === "text").map(part => part.text).join("\n");
    if (text) content.push({ name: "system", text, entryId });
    for (const [name, text] of Object.entries(message.sections ?? {})) {
      if (text === null) sections.delete(name);
      else sections.set(name, { name, text, entryId, ...(name === "model_instructions" && modelRevision && { revision: modelRevision }) });
    }
    for (const tool of message.toolsRemoved ?? []) tools.delete(tool.name);
    for (const tool of message.toolsAdded ?? []) tools.set(tool.name, { declaration: tool, entryId });
  }
  for (const entry of branch) {
    if (source.at !== undefined) {
      const at = Date.parse(entry.timestamp);
      if (!Number.isFinite(at)) return gap("entry-time-unavailable", true, entry.id);
      if (at > source.at) break;
    }
    result.entryId = entry.id;
    if (entry.type === "custom") {
      if (entry.customType === nativeInstructionEntry) recorded = entry;
      if (entry.customType === codexSectionEntry && typeof entry.data?.tag === "string") codex = { ...entry.data, entryId: entry.id };
    } else if (entry.type === "model_change") {
      result.model = { provider: entry.provider, id: entry.modelId, entryId: entry.id };
    } else if (entry.type === "thinking_level_change") {
      result.effort = { level: entry.thinkingLevel, entryId: entry.id };
    } else if (entry.type === "compaction") {
      const modelInstructions = sections.get("model_instructions");
      const checkpointRevision = modelInstructions?.text === entry.systemMessage?.sections?.model_instructions
        ? modelInstructions?.revision : undefined;
      sections.clear();
      tools.clear();
      content.length = 0;
      native = undefined;
      checkpointMissing = entry.systemMessage ? undefined : entry.id;
      if (entry.systemMessage) apply(entry.systemMessage, entry.id, checkpointRevision);
    } else if (entry.type === "message" && entry.message?.role === "system") {
      const changes = entry.message.sections;
      const revision = officialSectionRevision(codex, result.model, changes?.model_instructions);
      if (changes && Object.hasOwn(changes, "model_instructions")) codex = undefined;
      apply(entry.message, entry.id, revision);
    }
  }
  if (source.entryId !== undefined && result.entryId !== source.entryId) return gap("entry-after-cutoff", true, source.entryId);

  // A caller can supply a separately verified, immutable original capture.
  // Bind it to the resolved cut point; do not use a later request on this branch.
  if (verifiedRequest?.sessionId === source.sessionId && verifiedRequest.workspace === source.workspace &&
      verifiedRequest.branchId === source.branchId && verifiedRequest.entryId === result.entryId && result.entryId &&
      typeof verifiedRequest.captureId === "string" && verifiedRequest.captureId && typeof verifiedRequest.systemPrompt === "string") {
    result.fidelity = "exact";
    result.sections = [{ name: "system", text: verifiedRequest.systemPrompt, entryId: result.entryId, captureId: verifiedRequest.captureId }];
    result.tools = Array.isArray(verifiedRequest.tools) ? verifiedRequest.tools.map(declaration => ({ declaration, entryId: result.entryId })) : [];
    return result;
  }

  const record = recorded?.data;
  result.tools = [...tools.values()];
  if (recorded && (record?.version !== 1 || !["native", "loaded", "forced", "legacy"].includes(record.mode))) {
    return gap("unsupported-instruction-record", true, recorded.id);
  }
  if (record && record.mode !== "native") {
    if (record.gap || typeof record.text !== "string") return gap(record.gap ?? "system-prompt-unavailable", true, recorded.id);
    result.sections = [{ name: "system", text: record.text, entryId: recorded.id, boundary: record.boundary }];
    gap("instruction-sections-unavailable", false, recorded.id);
    if (record.mode === "legacy") gap("legacy-tool-declarations-unavailable", false, recorded.id);
    if (record.mode === "loaded") {
      result.tools = [];
      gap("load-tool-declarations-unavailable", false, recorded.id);
    }
  } else {
    if (!native) return gap(checkpointMissing ? "compaction-system-checkpoint-unavailable" : "system-prompt-unavailable", true, checkpointMissing);
    result.sections = [...content, ...sections.values()];
    if (sections.has("addendum")) gap("addendum-source-unavailable", false, sections.get("addendum").entryId);
    if (!recorded) gap("forced-prompt-coverage-unavailable", false, native);
  }
  result.fidelity = "reconstructed";
  // Provider serialization and extension-only request transformations are not
  // represented by the native section/tool projection.
  return gap("provider-request-not-retained", false);
}
