import { randomUUID } from "node:crypto";
import { dirname, join, relative, sep } from "node:path";
import { buildSessionContext, convertToLlm, VERSION } from "@earendil-works/pi-coding-agent";
import { experimentDigest } from "./experiment-store.mjs";
import { reconstructNativeInstructions } from "./native-instruction-evidence.mjs";

const ref = (source, kind, id) => ({ source, kind, id });
const incomplete = (source, ...gaps) => ({ source, fidelity: "incomplete", evidence: [], gaps });
const unavailable = reason => ({ status: "unscorable", reason, evidence: [] });

function decision(message) {
  return {
    text: message.content.filter(part => part.type === "text").map(part => part.text).join(""),
    calls: message.content.filter(part => part.type === "toolCall").map(part => ({ name: part.name, args: part.arguments })),
    finish: message.stopReason,
    ...(message.usage && { usage: message.usage }),
  };
}

function point(source, opened) {
  const { manager, workspace } = opened;
  const at = Date.parse(source.cutoff);
  const native = { workspace, sessionId: source.sessionId, branchId: source.branchId, entryId: source.entryId, at };
  if (manager.getSessionId() !== source.sessionId || manager.getCwd() !== workspace) return { gap: "session-scope-mismatch" };
  const branch = [];
  const entries = new Map();
  let reached = false;
  for (let id = source.branchId; id !== null;) {
    if (entries.size >= 50_000 || entries.has(id)) return { gap: "branch-limit" };
    const entry = manager.getEntry(id);
    if (!entry) return { gap: "branch-entry-unavailable" };
    entries.set(id, entry);
    reached ||= id === source.entryId;
    if (reached) branch.push(entry);
    id = entry.parentId;
  }
  if (!reached) return { gap: "entry-outside-branch" };
  if (branch.some(entry => !(Date.parse(entry.timestamp) <= at))) return { gap: "entry-after-cutoff" };
  return { branch: branch.reverse(), native, manager: { getSessionId: () => source.sessionId,
    getCwd: () => workspace, getEntry: id => entries.get(id) } };
}

function replaceOnce(text, before, after) {
  if (!before || text.split(before).length !== 2) throw Error("Selected revision has no unique match in retained instructions");
  return text.replace(before, () => after);
}

function agentsFile(input, revision, scope) {
  const { path } = revision;
  const root = scope === "global" ? input.agentDirectory : input.projectRoot;
  if (!root || typeof path !== "string" || !["AGENTS.md", "CLAUDE.md"].some(name => join(dirname(path), name) === path))
    throw Error("Historical context file identity is unavailable");
  const directory = relative(root, dirname(path));
  const cwd = relative(dirname(path), input.workspace);
  const within = value => value !== ".." && !value.startsWith(`..${sep}`) && !value.includes(":");
  if (scope === "directory" ? !directory || !within(directory) || !within(cwd) : !!directory)
    throw Error("Selected context file is outside the historical instruction scope");
  const section = input.sections.find(item => item.name === "project_context" || item.name === "system");
  const context = section?.name === "project_context" ? section.text : /<project_context>\n([\s\S]*?)\n<\/project_context>/.exec(section?.text ?? "")?.[1];
  const header = `<project_instructions path="${path}">\n`;
  const parts = context?.split(header);
  if (parts?.length !== 2 || !parts[1].includes("\n</project_instructions>")) throw Error("Selected context file was not retained as loaded");
  const loaded = parts[1].split("\n</project_instructions>")[0];
  if (loaded !== revision.before) throw Error("Selected context file bytes differ from the historical load");
  const trailer = "\n</project_instructions>";
  return { section, before: header + loaded + trailer, after: header + revision.after + trailer };
}

/** A content address binds the selected revision and the historical bytes it can replace. */
export const instructionRevisionDigest = experimentDigest;

export function createInstructionReplay({ openSource, readRevision, createModelRuntime }) {
  async function resolve({ target, level, source }, signal) {
    if (target !== "instruction") return incomplete(source, "instruction-target-required");
    const opened = await openSource(source, signal);
    signal.throwIfAborted();
    if (!opened?.manager) return incomplete(source, "session-unavailable");
    const selected = point(source, opened);
    if (selected.gap) return incomplete(source, selected.gap);
    const { branch, native, manager } = selected;
    const original = branch.at(-1).message?.role === "assistant" ? branch.pop() : undefined;
    const boundary = branch.at(-1);
    if (!boundary) return incomplete(source, "request-boundary-unavailable");
    const reconstructed = reconstructNativeInstructions(manager, { ...native, entryId: boundary.id });
    const gaps = reconstructed.gaps.map(gap => gap.code);
    if (reconstructed.fidelity === "incomplete") return incomplete(source, ...gaps);
    if (!reconstructed.model || !reconstructed.effort) return incomplete(source, ...gaps, "model-or-effort-unavailable");
    // Native declarations are required for a decision at a tool-enabled point.
    if (gaps.some(gap => gap.endsWith("tool-declarations-unavailable"))) return incomplete(source, ...gaps);
    const messages = buildSessionContext(branch, boundary.id).messages.filter(message => message.role !== "system");
    if (!["user", "toolResult", "custom"].includes(messages.at(-1)?.role)) return incomplete(source, "request-boundary-unavailable");
    if (level !== "request") return incomplete(source, "native-continuation-unavailable");
    const { workspace, projectRoot, agentDirectory } = opened;
    const { sections, tools, model, effort } = reconstructed;
    const evidence = [...new Set([boundary.id, ...sections.map(item => item.entryId), ...tools.map(item => item.entryId), model.entryId, effort.entryId])]
      .map(id => ref(source, "native-entry", id));
    return { source, fidelity: reconstructed.fidelity, gaps, evidence,
      input: { workspace, ...(projectRoot && { projectRoot }), ...(agentDirectory && { agentDirectory }), sections, tools, model, effort, messages },
      ...(original && { historical: { output: decision(original.message), evidence: [ref(source, "native-entry", original.id)] } }) };
  }

  async function execute(job, limits) {
    if (job.target !== "instruction" || job.level !== "request") return unavailable("Instruction Request required");
    if (job.controls.piVersion !== VERSION) return unavailable("Pinned Pi version is unavailable");
    const input = job.input;
    let change;
    if (job.override) {
      const revision = await readRevision(job.override.value, job.source, limits.signal);
      if (!revision || instructionRevisionDigest(revision) !== job.override.value.revision || revision.kind !== job.override.kind ||
          revision.scope !== job.override.scope) return unavailable("Pinned Instruction revision is unavailable or changed");
      try {
        if (revision.kind !== "agents-md") return unavailable("Selected Instruction source is unavailable");
        change = agentsFile(input, revision, revision.scope);
        change.section.text = replaceOnce(change.section.text, change.before, change.after);
      } catch (error) { return unavailable(error.message); }
    }
    limits.signal.throwIfAborted();
    const runtime = await createModelRuntime(job.controls, limits.signal);
    const model = runtime.getModel(job.controls.model.provider, job.controls.model.id);
    if (!model) return unavailable("Pinned model is unavailable");
    const systemPrompt = input.sections.map(section => section.text).join("\n\n");
    const tools = input.tools.map(item => item.declaration);
    limits.claim("model");
    const answer = await runtime.streamSimple(model, { systemPrompt, tools, messages: convertToLlm(input.messages) }, {
      signal: limits.signal, sessionId: randomUUID(), cacheRetention: "none", reasoning: job.controls.effort,
    }).result();
    const output = { level: "request", decision: decision(answer) };
    const evidence = change ? [ref(job.source, "native-entry", change.section.entryId)] : job.evidence;
    return ["stop", "toolUse"].includes(answer.stopReason) ? { status: "completed", output, evidence } :
      { status: "partial", reason: answer.errorMessage ?? answer.stopReason, output, evidence };
  }

  return { reconstruction: { version: "instruction-native-1", resolve }, execution: { version: "instruction-replay-1", execute } };
}
