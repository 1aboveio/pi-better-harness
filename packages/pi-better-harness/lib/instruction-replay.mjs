import { createHash, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai/compat";
import { buildSessionContext, convertToLlm, formatSkillsForPrompt, loadSkillsFromDir, VERSION } from "@earendil-works/pi-coding-agent";
import { isDeepStrictEqual } from "node:util";
import { nativeInstructionEntry } from "pi-better-subagents/native-instruction-recording.mjs";
import { experimentDigest } from "./experiment-store.mjs";
import { reconstructNativeInstructions } from "./native-instruction-evidence.mjs";
import { inReplayDirectory, nativeDecision, nativePromptTurns, nativeTrajectory } from "./native-prompt-turn.mjs";
import { withTaskWorkspace } from "./prompt-task.mjs";
import { begin, end } from "./prompt-revisions.mjs";

const ref = (source, kind, id) => ({ source, kind, id });
const incomplete = (source, ...gaps) => ({ source, fidelity: "incomplete", evidence: [], gaps });
const unavailable = reason => ({ status: "unscorable", reason, evidence: [] });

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

export function retainedAgentsFile(input, scope, path) {
  const root = scope === "global" ? input.agentDirectory : input.projectRoot;
  if (!root || !["global", "project", "directory"].includes(scope)) throw Error("Historical context file identity is unavailable");
  const valid = file => typeof file === "string" && isAbsolute(file) && ["AGENTS.md", "CLAUDE.md"].includes(basename(file));
  const within = value => value !== ".." && !value.startsWith(`..${sep}`) && !isAbsolute(value);
  const inScope = file => {
    const directory = relative(root, dirname(file));
    return scope === "directory" ? !!directory && within(directory) && within(relative(dirname(file), input.workspace)) : !directory;
  };
  if (path !== undefined && !valid(path)) throw Error("Historical context file identity is unavailable");
  if (path !== undefined && !inScope(path)) throw Error("Selected context file is outside the historical instruction scope");
  const section = input.sections.find(item => item.name === "project_context") ?? input.sections.find(item => item.name === "system");
  const context = section?.name === "project_context" ? section.text : /<project_context>\n([\s\S]*?)\n<\/project_context>/.exec(section?.text ?? "")?.[1];
  const matches = [...(context ?? "").matchAll(/^<project_instructions path="([^"\r\n]+)">\n([\s\S]*?)\n<\/project_instructions>$/gm)]
    .filter(([, file]) => path === undefined ? valid(file) && inScope(file) : path === file);
  if (!matches.length) throw Error("Selected context file was not retained as loaded");
  if (matches.length > 1) throw Error("Selected context file is ambiguous in retained instructions. Choose a unique retained path.");
  const [, file, loaded] = matches[0];
  return { section, path:file, loaded };
}

function agentsFile(input, revision, scope) {
  if (typeof revision.path !== "string") throw Error("Historical context file identity is unavailable");
  const { section, path, loaded } = retainedAgentsFile(input, scope, revision.path);
  if (loaded !== revision.before) throw Error("Selected context file bytes differ from the historical load");
  const header = `<project_instructions path="${path}">\n`;
  const trailer = "\n</project_instructions>";
  return { section, before: header + loaded + trailer, after: header + revision.after + trailer };
}

function sourceSection(input, names) {
  return input.sections.find(item => names.includes(item.name)) ?? input.sections.find(item => item.name === "system");
}

function instructionSection(input, revision) {
  const { kind, before, after } = revision;
  if (kind === "agents-md") return agentsFile(input, revision, revision.scope);
  if (kind === "harness") return { section: sourceSection(input, ["addendum"]),
    before: [begin, before, end].join("\n"), after: [begin, after, end].join("\n") };
  if (kind === "model-template") return { section: sourceSection(input, ["model_instructions"]),
    before: `<model_instructions>\n${before}\n</model_instructions>`, after: `<model_instructions>\n${after}\n</model_instructions>` };
  const section = kind === "role" ? sourceSection(input, ["role", "preamble", "addendum"].filter(name =>
    input.sections.some(item => item.name === name && item.text === before))) : input.sections.find(item => item.name === "addendum");
  if (section?.text !== before) throw Error("Retained evidence does not identify the selected instruction section");
  return { section, before, after };
}

async function skillDescriptor(text, path, agentDir, slot) {
  const folder = join(agentDir, slot);
  await mkdir(folder);
  await writeFile(join(folder, "SKILL.md"), text);
  const { skills } = loadSkillsFromDir({ dir: folder, source: "replay" });
  if (skills.length !== 1) throw Error("Pi could not load the selected skill revision");
  const rendered = formatSkillsForPrompt([{ ...skills[0], filePath: path }]);
  return /  <skill>\n[\s\S]*?\n  <\/skill>/.exec(rendered)?.[0] ?? "";
}

async function applyRevision(input, revision, agentDir, checkpoint) {
  if (typeof revision.before !== "string" || typeof revision.after !== "string") throw Error("Invalid Instruction revision bytes");
  if (revision.kind === "skill-content") {
    if (!isAbsolute(revision.path ?? "") || basename(revision.path) !== "SKILL.md") throw Error("Historical skill identity is unavailable");
    const calls = new Map(input.messages.flatMap(message => message.role === "assistant" ? message.content
      .filter(part => part.type === "toolCall" && part.name === "read" && isDeepStrictEqual(part.arguments, { path: revision.path }))
      .map(part => [part.id, part]) : []));
    const results = input.messages.filter(message => message.role === "toolResult" && message.toolName === "read" && !message.isError &&
      calls.has(message.toolCallId) && isDeepStrictEqual(message.content, [{ type: "text", text: revision.before }]));
    const path = checkpoint && relative(checkpoint.root, revision.path);
    const blob = createHash("sha256").update(revision.before).digest("hex");
    const frozen = checkpoint?.entries.some(entry => entry.type === "file" && entry.name === path && entry.blob === blob);
    if (!results.length && !frozen) throw Error("The selected skill content was not retained as loaded at this point");
    for (const message of results) message.content = [{ type: "text", text: revision.after }];
    return { ...(frozen && { skillPath: path }) };
  }
  let change;
  if (revision.kind === "skill-selection") {
    if (!isAbsolute(revision.path ?? "") || basename(revision.path) !== "SKILL.md") throw Error("Historical skill identity is unavailable");
    const section = sourceSection(input, ["skills"]);
    const before = await skillDescriptor(revision.before, revision.path, agentDir, "skill-before");
    const after = await skillDescriptor(revision.after, revision.path, agentDir, "skill-after");
    change = { section, before, after };
  } else change = instructionSection(input, revision);
  if (!change.section) throw Error("Selected Instruction source is unavailable");
  change.section.text = replaceOnce(change.section.text, change.before, change.after);
  return { entryId: change.section.entryId };
}

function checkpointIdentity(snapshot) {
  return experimentDigest({ head: snapshot.head, entries: snapshot.entries, root: snapshot.root, spec: snapshot.spec });
}

function taskInputs(branch, checkpoint) {
  const turns = [];
  let start;
  for (const [index, entry] of branch.entries()) {
    if (entry.type === "message" && entry.message.role === "user") {
      if (turns.length && turns.at(-1).messages.at(-1)?.stopReason !== "stop") return;
      const { content } = entry.message;
      if (typeof content !== "string" && !content.every(part => part.type === "text" || part.type === "image")) return;
      const text = typeof content === "string" ? content : content.filter(part => part.type === "text").map(part => part.text).join("");
      const images = typeof content === "string" ? [] : content.filter(part => part.type === "image");
      if (text.startsWith("/skill:")) return;
      turns.push({ text, images, messages: [], independent: (checkpoint.spec.independentTurns ?? []).includes(turns.length + 1) });
    } else if (entry.type === "message" && ["assistant", "toolResult"].includes(entry.message.role)) {
      if (!turns.length) return;
      start ??= branch[index - 1];
      turns.at(-1).messages.push(entry.message);
    } else if (["compaction", "branch_summary", "context_edit", "custom_message"].includes(entry.type) ||
        (entry.type === "message" && entry.message.role !== "system") ||
        (start && (entry.type === "model_change" || entry.type === "thinking_level_change" ||
          (entry.type === "message" && entry.message.role === "system") ||
          (entry.type === "custom" && entry.customType === nativeInstructionEntry)))) return;
  }
  if (turns.length !== checkpoint.spec.turns || turns.at(-1)?.messages.at(-1)?.stopReason !== "stop") return;
  return { start, turns: turns.map(({ messages, ...turn }) => ({ ...turn, original: nativeTrajectory(messages) })) };
}

/** A content address binds the selected revision and the historical bytes it can replace. */
export const instructionRevisionDigest = experimentDigest;

export function createInstructionReplay({ openSource, openCheckpoint, readRevision, createModelRuntime }) {
  async function resolve({ target, level, source }, signal) {
    if (target !== "instruction") return incomplete(source, "instruction-target-required");
    const opened = await openSource(source, signal);
    signal.throwIfAborted();
    if (!opened?.manager) return incomplete(source, "session-unavailable");
    const selected = point(source, opened);
    if (selected.gap) return incomplete(source, selected.gap);
    const { branch, native, manager } = selected;
    const original = branch.at(-1).message?.role === "assistant" ? branch.at(-1) : undefined;
    const checkpoint = level !== "request" ? await openCheckpoint?.(source, signal) : undefined;
    if (checkpoint && checkpoint.root !== opened.workspace) return incomplete(source, "workspace-checkpoint-scope-mismatch");
    const task = level === "session" && original?.message.stopReason === "stop" && checkpoint && taskInputs(branch, checkpoint);
    if (level === "session" && !task) return incomplete(source, "complete-task-start-or-trajectory-unavailable");
    if (original && !task) branch.pop();
    const boundary = task ? task.start : branch.at(-1);
    if (!boundary) return incomplete(source, "request-boundary-unavailable");
    const requestPoint = { ...native, entryId: boundary.id };
    let reconstructed = reconstructNativeInstructions(manager, requestPoint);
    let captured = false;
    if (opened.verifiedRequest && !reconstructed.gaps.some(gap => gap.code === "system-prompt-credential") && (reconstructed.fidelity === "incomplete" ||
        reconstructed.gaps.some(gap => gap.code.endsWith("tool-declarations-unavailable")))) {
      // A host may supply a verified old capture at this boundary. Native Pi will
      // serialize a new provider request, so the whole replay remains reconstructed.
      const fromCapture = reconstructNativeInstructions(manager, requestPoint, opened.verifiedRequest);
      if (fromCapture.fidelity === "exact") {
        reconstructed = fromCapture;
        captured = true;
      }
    }
    const gaps = reconstructed.gaps.map(gap => gap.code);
    if (reconstructed.fidelity === "incomplete") return incomplete(source, ...gaps);
    if (!reconstructed.model || !reconstructed.effort) return incomplete(source, ...gaps, "model-or-effort-unavailable");
    // Native declarations are required for a decision at a tool-enabled point.
    if (gaps.some(gap => gap.endsWith("tool-declarations-unavailable"))) return incomplete(source, ...gaps);
    const messages = task ? [] : buildSessionContext(branch, boundary.id).messages.filter(message => message.role !== "system");
    if (!task && !["user", "toolResult", "custom"].includes(messages.at(-1)?.role)) return incomplete(source, "request-boundary-unavailable");
    const { workspace, projectRoot, agentDirectory } = opened;
    const { sections, tools, model, effort } = reconstructed;
    const evidence = [...new Set([boundary.id, ...sections.map(item => item.entryId), ...tools.map(item => item.entryId), model.entryId, effort.entryId])]
      .map(id => ref(source, "native-entry", id));
    if (captured) evidence.push(ref(source, "verified-request", opened.verifiedRequest.captureId));
    return { source, fidelity: "reconstructed", gaps: captured ? ["provider-request-reencoded-by-pi"] : gaps, evidence,
      input: { workspace, ...(projectRoot && { projectRoot }), ...(agentDirectory && { agentDirectory }), sections, tools, model, effort, messages,
        ...(task && { turns: task.turns }), ...(checkpoint && { checkpoint: checkpointIdentity(checkpoint) }) },
      ...(original && { historical: { output: nativeDecision(original.message), evidence: [ref(source, "native-entry", original.id)] } }) };
  }

  async function execute(job, limits) {
    if (job.target !== "instruction") return unavailable("Instruction target required");
    if (job.controls.piVersion !== VERSION) return unavailable("Pinned Pi version is unavailable");
    const input = structuredClone(job.input);
    if ((job.settingOverride !== "model" && (input.model.id !== job.controls.model.id || input.model.provider !== job.controls.model.provider)) ||
        (job.settingOverride !== "effort" && input.effort.level !== job.controls.effort)) return unavailable("Pinned model or effort differs from the historical decision");
    let revision;
    if (job.override) {
      const readPinned = async value => {
        if (!value) return;
        const content = await readRevision(value, job.source, limits.signal);
        if (content && instructionRevisionDigest(content) === value.revision && content.kind === job.override.kind &&
            content.scope === job.override.scope) return content;
      };
      const [selected, paired] = await Promise.all([readPinned(job.override.value), readPinned(job.override.pairedValue)]);
      if (!selected || !paired) return unavailable("Pinned Instruction revision is unavailable or changed");
      if (selected.before !== paired.before || selected.path !== paired.path)
        return unavailable("Both arms must change the same retained Instruction source");
      revision = selected;
    }
    const checkpoint = job.controls.tools.mode === "isolated" || job.level === "session" ? await openCheckpoint?.(job.source, limits.signal) : undefined;
    if ((job.controls.tools.mode === "isolated" || job.level === "session") &&
        (!checkpoint || checkpointIdentity(checkpoint) !== input.checkpoint)) return unavailable("Pinned workspace checkpoint is unavailable or changed");
    if (job.level === "session" && job.controls.tools.mode === "recorded") return unavailable("Session requires independent workspace effects");

    return inReplayDirectory(async ({ cwd, agentDir }) => {
      let change;
      try { if (revision) change = await applyRevision(input, revision, agentDir, checkpoint); }
      catch (error) { return unavailable(error.message); }
      limits.signal.throwIfAborted();
      const runtime = await createModelRuntime(job.controls, limits.signal, agentDir);
      const model = runtime.getModel(job.controls.model.provider, job.controls.model.id);
      if (!model) return unavailable("Pinned model is unavailable");
      if (!getSupportedThinkingLevels(model).includes(job.controls.effort)) return unavailable("Pinned model does not support the selected effort");
      const systemPrompt = input.sections.map(section => section.text).filter(Boolean).join("\n\n");
      const tools = input.tools.map(item => item.declaration);
      const evidence = change?.entryId ? [ref(job.source, "native-entry", change.entryId)] : job.evidence;
      if (job.level === "request") {
        limits.claim("model");
        const answer = await runtime.streamSimple(model, { systemPrompt, tools, messages: convertToLlm(input.messages) }, {
          signal: limits.signal, sessionId: randomUUID(), cacheRetention: "none", reasoning: job.controls.effort,
        }).result();
        const output = { level: "request", decision: nativeDecision(answer) };
        return ["stop", "toolUse"].includes(answer.stopReason) ? { status: "completed", output, evidence } :
          { status: "partial", reason: answer.errorMessage ?? answer.stopReason, output, evidence };
      }
      const run = async ({ root = cwd, dispatch, artifacts }) => {
        const { turns, reason } = await nativePromptTurns({ cwd: root, agentDir, input, tools, controls: job.controls,
          prompt: systemPrompt, runtime, model, limits, dispatch });
        const output = { level: job.level, turns, ...(artifacts && { checkpoint: input.checkpoint, ...artifacts() }) };
        return reason ? { status: "partial", reason, output, evidence } : { status: "completed", output, evidence };
      };
      const overrideRead = change?.skillPath ? (path, content) => {
        if (path !== change.skillPath) return;
        return content === revision.before ? { content: revision.after } : { reason: "Selected skill bytes changed inside the arm" };
      } : undefined;
      return checkpoint ? withTaskWorkspace(checkpoint, run, overrideRead) : run({});
    });
  }

  return { reconstruction: { version: "instruction-native-1", resolve }, execution: { version: "instruction-replay-1", execute } };
}

/** Evaluate reviewed file assertions against observations retained after execution. */
export const instructionArtifactScorer = {
  version: "instruction-file-checks-1",
  score({ baseline, candidate, expectation }) {
    const checks = expectation.criteria?.files;
    if (!Array.isArray(checks) || !checks.length || checks.some(check => typeof check?.path !== "string" || typeof check.equals !== "string"))
      return { reason: "A reviewed file equality rubric is required" };
    for (const arm of [baseline, candidate]) {
      if (arm.output?.level !== "session" || checks.some(check => !Object.hasOwn(arm.output.files ?? {}, check.path)))
        return { reason: "A reviewed file was not observed after both Sessions" };
    }
    const verdict = arm => checks.every(check => arm.output.files[check.path] === check.equals) ? "pass" : "fail";
    return { baseline: verdict(baseline), candidate: verdict(candidate), evidence: [...expectation.evidence, ...baseline.evidence, ...candidate.evidence] };
  },
};
