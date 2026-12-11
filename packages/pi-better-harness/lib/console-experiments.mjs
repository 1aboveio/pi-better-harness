import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { register } from "tsx/esm/api";
import { ModelRuntime, VERSION } from "@earendil-works/pi-coding-agent";
import { readCodexTemplate } from "./codex-model-prompt.mjs";
import { consoleExperimentSources } from "./console-experiment-sources.mjs";
import { createReviewedDatasets, inheritedSupervisorExpectations, maxDatasetCases } from "./reviewed-datasets.mjs";
import { experimentDigest } from "./experiment-store.mjs";
import { pinSpec } from "./experiment-spec.mjs";
import { createExperiments } from "./experiments.mjs";
import { createInstructionReplay, instructionArtifactScorer, retainedAgentsFile } from "./instruction-replay.mjs";
import { begin, catalog, end, readRevision } from "./prompt-revisions.mjs";

const ref = ({ id, revision }) => ({ id, revision });
const kinds = ["harness", "model-template", "role", "skill-content", "agents-md", "system-addendum"];
const levels = ["request", "context", "session"];
const limits = { samples:5, cases:maxDatasetCases, wallTimeMs:600_000, modelCallsPerArm:32, toolCallsPerArm:64 };

const rubricScorer = {
  version:"console-supervisor-criteria-2",
  score({expectation, baseline, candidate}) {
    const {label, intervention} = expectation.criteria;
    const required = intervention === "required" && label === "positive";
    const unnecessary = intervention === "unnecessary" && label === "negative";
    const outputs = [baseline.output, candidate.output];
    if (!(required || unnecessary) || outputs.some(output => output?.mode !== "shadow" || output.coverage !== "observed")) {
      return {reason:"No independently checkable Supervisor intervention expectation for this output"};
    }
    const verdict = output => output.timeline.some(step => step.kind === "proposal") === required ? "pass" : "fail";
    return {baseline:verdict(outputs[0]), candidate:verdict(outputs[1]), evidence:expectation.evidence};
  },
};

const instructionRubricScorer = {
  version:"console-independent-criteria-1",
  score(pair, signal) {
    const criteria = pair.expectation.criteria;
    if (Array.isArray(criteria.files) && criteria.files.length) return instructionArtifactScorer.score(pair, signal);
    const verdicts = {};
    for (const arm of ["baseline", "candidate"]) {
      const output = pair[arm].output;
      const decision = output?.decision?.text;
      if (typeof decision === "string" && (criteria.contains || criteria.excludes)) {
        verdicts[arm] = (!criteria.contains || decision.includes(criteria.contains)) &&
          (!criteria.excludes || !decision.includes(criteria.excludes)) ? "pass" : "fail";
      } else return { reason:"No independently checkable expectation for this output" };
    }
    return { ...verdicts, evidence:pair.expectation.evidence };
  },
};

export async function createConsoleExperiments(agentDirectory, { eventRequest, inventory, createModelRuntime, openCheckpoint, verifiedRequest,
  readSupervisorCatalog = async dir => (await import("./console-catalog.mjs")).supervisorCatalog(dir) } = {}) {
  const curation = await createReviewedDatasets(agentDirectory);
  const {agentDir, scope, directory, store, discovery, load:loadCollection} = curation;
  const history = createExperiments({ directory, scope });
  const preparations = new Map(), tasks = new Map();
  let active, closed = false;

  async function profiles() {
    register();
    const [{ supervisorProfileCatalog, captureCurrentSupervisorProfile }, { readSupervisorSettings }, { DEFAULT_STALL_THRESHOLDS }, { row }] = await Promise.all([
      import("../extensions/supervisor/profiles.ts"), import("../extensions/settings/supervisor.ts"),
      import("pi-better-goal/src/shared-stall-detector.ts"), readSupervisorCatalog(agentDir),
    ]);
    if (!row.instructions) throw Error("The Supervisor role is unavailable.");
    const settings = readSupervisorSettings({agentDir:() => agentDir});
    const role = { id:row.id, revision:experimentDigest(row.instructions), instructions:row.instructions };
    const builtins = supervisorProfileCatalog(role, settings.gate.classifier);
    const current = captureCurrentSupervisorProfile(settings, { role,
      thresholds:{ repeatedReadMs:DEFAULT_STALL_THRESHOLDS.stallMs, noProgressMs:DEFAULT_STALL_THRESHOLDS.stallMs },
      budget:{ investigationMs:35_000, modelRounds:6, toolCalls:12, investigationsPerHour:4 },
      followUp:{ perQuestion:1, duplicateMs:45_000 },
    });
    const [provider, ...model] = (row.fields?.model?.value ?? "").split("/");
    return { list:[current, ...builtins], model:{ provider, id:model.join("/") }, effort:row.fields?.effort?.value ?? "off" };
  }

  async function runtime(controls, signal, privateDir) {
    signal.throwIfAborted();
    if (createModelRuntime) return createModelRuntime(controls, signal, privateDir);
    if (controls.settings.id === "console-models" &&
        controls.settings.revision !== await modelConfigDigest()) throw Error("Pinned local model configuration changed.");
    return ModelRuntime.create({ authPath:join(agentDir, "auth.json"), modelsPath:join(agentDir, "models.json"),
      modelsStorePath:join(privateDir ?? directory, "model-catalog.json"), allowModelNetwork:false });
  }

  async function modelConfigDigest() {
    return experimentDigest(await readFile(join(agentDir, "models.json"), "utf8").catch(error => {
      if (error.code !== "ENOENT") throw error;
      return "";
    }));
  }

  async function adapters(target, sources, pinnedProfiles = []) {
    const ports = target === "instruction" ? createInstructionReplay({
      async openSource(source, signal) {
        let opened;
        try { opened = await sources.resolve(source); }
        catch { return; }
        const { manager, workspace } = opened;
        const captured = await verifiedRequest?.(source, signal, opened);
        return { manager, workspace, agentDirectory:agentDir, projectRoot:workspace, verifiedRequest:captured };
      },
      openCheckpoint,
      async readRevision(value) { return store.readVersion("instruction-revisions", value.revision); },
      createModelRuntime:runtime,
    }) : await supervisorPorts(sources, pinnedProfiles);
    const scorer = target === "instruction" ? instructionRubricScorer : rubricScorer;
    return { ports, scorer, runner:createExperiments({ directory, scope, ...ports, scorer }) };
  }

  async function supervisorPorts(sources, pinnedProfiles) {
    register();
    const [{ supervisorExperimentAdapters }, { supervisorSubject }] = await Promise.all([
      import("../extensions/supervisor/replay.ts"), import("pi-better-server/src/runtime/supervisor-scope.ts"),
    ]);
    let modelRuntime;
    const provider = {
      async complete({ model, effort, role, request }, signal) {
        if (typeof request !== "string") throw Error("A supported historical Supervisor request is unavailable.");
        modelRuntime ??= runtime({ settings:{id:"supervisor-shadow"} }, signal);
        const registry = await modelRuntime;
        const selected = registry.getModel(model.provider, model.id);
        if (!selected) throw Error("The pinned Supervisor model is unavailable.");
        const reply = await registry.streamSimple(selected, {systemPrompt:role.instructions,
          messages:[{role:"user", content:request, timestamp:0}]}, {signal, reasoning:effort, cacheRetention:"none", sessionId:randomUUID()}).result();
        if (reply.stopReason !== "stop") throw Error(reply.errorMessage ?? "The shadow investigation did not return a complete decision.");
        return {type:"answer", output:reply.content.filter(part => part.type === "text").map(part => part.text).join("\n")};
      },
    };
    return supervisorExperimentAdapters({ scope, profiles:pinnedProfiles, provider, source:{
      async open({ source }, signal) {
        let opened;
        try { opened = await sources.resolve(source); }
        catch { return; }
        const { workspace, manager, branch } = opened;
        const subject = supervisorSubject({ agentDir, workspace, sessionId:source.sessionId }, branch.slice(0, branch.findIndex(entry => entry.id === source.entryId) + 1));
        const pages = new Map();
        if (subject) {
          let cursor;
          for (let count = 0; count < 1024;) {
            signal.throwIfAborted();
            let page;
            try { page = await eventRequest("event-history", { workspace, sessionId:source.sessionId, subjectId:subject.id, cursor }); }
            catch { break; }
            pages.set(cursor, { ...page, events:page.events.map(row => ({ ...row, settingsRevision:row.settingsRevision ?? "unavailable" })) });
            count += page.events.length;
            if (!page.events.length || page.nextCursor === undefined || cursor !== undefined && page.nextCursor >= cursor) break;
            cursor = page.nextCursor;
          }
        }
        return { agentDir, workspace, target:manager, coverage:"unknown", journal:{ history(owner, cursor) {
          if (owner.workspace !== workspace || owner.sessionId !== source.sessionId || owner.subjectId !== subject?.id) return {events:[]};
          return pages.get(cursor) ?? {events:[]};
        } } };
      },
    } });
  }

  async function configuration({ target = "instruction", kind = "harness", candidate, tag, revision } = {}) {
    if (target === "supervisor") {
      const selectable = await profiles();
      return { list:selectable.list.map(item => ({ ...ref(item), label:item.status === "captured-settings" ? "Current settings" : `${item.name} v${item.version}` })),
        selection:candidate || "balanced", selectable };
    }
    if (!kinds.includes(kind)) throw Error("Unknown Instruction configuration.");
    let list, selection = candidate;
    if (kind === "harness") {
      const data = catalog(agentDir);
      list = data.records.map(item => ({id:item.id, revision:item.id, label:item.id === data.active ? `Active · ${item.id.slice(0, 12)}` : item.id}));
      selection ||= data.active;
    } else if (kind === "model-template") {
      const { codexTemplateCatalog } = await import("./codex-model-prompt.mjs");
      list = codexTemplateCatalog().releases.flatMap(release => release.models.map(model => ({id:`${release.tag}/${model}`, label:`${model} · ${release.tag}`})));
      if (tag && candidate) selection = `${tag}/${candidate}`;
    } else if (kind === "role") {
      list = (await inventory("catalog")).rows.filter(row => row.id && row.instructions).map(row => ({id:row.id, label:row.name,
        revision:experimentDigest(row.instructions)}));
    } else if (kind.startsWith("skill-")) {
      list = (await inventory("skills")).rows.filter(row => row.name).map(row => ({id:row.name, label:row.name}));
    } else list = [{id:"draft", label:"Experiment draft"}];
    return { list, selection:selection || list[0]?.id, revision };
  }

  async function instructionChange(args, input, chosen) {
    const { kind, candidate, revision, draft } = args;
    const section = (...names) => input.sections.find(item => names.includes(item.name))?.text ?? input.sections.find(item => item.name === "system")?.text ?? "";
    let before, after, path, scope;
    if (kind === "harness") {
      before = section("addendum").split(begin + "\n")[1]?.split("\n" + end)[0];
      after = readRevision(agentDir, candidate).rendered;
    } else if (kind === "model-template") {
      const [tag, ...model] = candidate.split("/");
      const template = readCodexTemplate(tag, model.join("/"));
      if (revision && template.sha256 !== revision) throw Error("The selected template revision is unavailable.");
      before = /<model_instructions>\n([\s\S]*?)\n<\/model_instructions>/.exec(section("model_instructions"))?.[1];
      after = template.text;
    } else if (kind === "role") {
      const row = (await inventory("catalog")).rows.find(item => item.id === chosen.id);
      after = row?.instructions;
      if (revision && revision !== experimentDigest(after ?? "")) throw Error("The selected role revision is unavailable.");
      before = section("role", "preamble", "addendum");
    } else if (kind.startsWith("skill-")) {
      const matches = (await inventory("skills")).rows.filter(row => row.name === chosen.id);
      if (matches.length !== 1) throw Error("The selected skill identity is unavailable or ambiguous.");
      path = matches[0].path;
      after = await readFile(path, "utf8");
      // A selected descriptor and a recorded read prove different things.
      if (kind === "skill-content") {
        const calls = new Set(input.messages.flatMap(message => message.role === "assistant" ? message.content.filter(part =>
          part.type === "toolCall" && part.name === "read" && part.arguments?.path === path).map(part => part.id) : []));
        const loaded = input.messages.findLast(message => message.role === "toolResult" && !message.isError && calls.has(message.toolCallId));
        before = loaded?.content.length === 1 && loaded.content[0].type === "text" ? loaded.content[0].text : undefined;
      } else {
        throw Error("A retained skill descriptor revision is required. Choose loaded skill content when a historical read is available.");
      }
    } else if (kind === "agents-md") {
      scope = args.contextScope;
      if (!["project", "global", "directory"].includes(scope)) throw Error("Select an AGENTS.md scope.");
      ({ path, loaded:before } = retainedAgentsFile(input, scope, args.contextPath || undefined));
      after = draft;
    } else { before = section("addendum"); after = draft; }
    if (typeof before !== "string" || !before || typeof after !== "string" || !after.trim() || Buffer.byteLength(after) > 512 * 1024)
      throw Error("The selected historical section or candidate text is unavailable.");
    const save = async (id, text) => ({id, revision:await store.saveVersion("instruction-revisions", {kind, before, after:text,
      ...(path && {path}), ...(scope && {scope})})});
    return { change:{ kind, ...(scope && {scope}), baseline:await save("historical", before), candidate:await save(candidate, after) }, before, after };
  }

  async function verifyCases(data, sources) {
    if (data.cases.length > limits.cases) throw Error(`Choose at most ${limits.cases} dataset cases.`);
    for (const item of data.cases) await sources.resolve(item.source);
  }

  async function prepare(args, sources) {
    const { target, level } = args;
    if (!["instruction", "supervisor"].includes(target) || !levels.includes(level)) throw Error("Select an experiment target and level.");
    const config = await configuration(args);
    const chosen = config.list.find(item => item.id === args.candidate && (!item.revision || !args.revision || item.revision === args.revision));
    if (!chosen) throw Error("Select an available candidate revision.");
    const saved = args.collection ? await loadCollection(args.collection) : undefined;
    const opened = saved ? undefined : await sources.resolve(args.source ?? {});
    const data = saved?.dataset ?? { name:"Selected replay point", cases:[{
      id:"selected", source:opened.source, taskGroup:opened.source.sessionId, split:"train",
    }] };
    if (saved) {
      if ((await curation.availability(saved, sources)).some(item => !item.available)) throw Error("A dataset case source is unavailable.");
    } else await verifyCases(data, sources);
    const pinned = config.selectable?.list ?? [];
    if (target === "supervisor" && args.custom) {
      const { customSupervisorProfile } = await import("../extensions/supervisor/profiles.ts");
      pinned.push(customSupervisorProfile({ ...args.custom, role:pinned[0].policy.role }));
    }
    const { ports } = await adapters(target, sources, pinned);
    const signal = AbortSignal.timeout(30_000);
    const coverage = [];
    let input;
    const reviewed = new Map();
    for (const item of data.cases) {
      const result = await ports.reconstruction.resolve({target, level, source:item.source}, signal);
      input ??= result.input;
      reviewed.set(experimentDigest(item.source), experimentDigest(result));
      coverage.push({ id:item.id, source:item.source, fidelity:result.fidelity, gaps:result.gaps,
        ...(result.input?.sections && { sections:result.input.sections.map(({ name, entryId, revision }) => ({ name, entryId, revision })) }) });
    }
    const budget = args.budget ?? {};
    if (!Number.isInteger(args.samples) || args.samples < 1 || args.samples > limits.samples ||
        !Object.keys(budget).every(key => key in limits && Number.isInteger(budget[key]) && budget[key] >= 0 && budget[key] <= limits[key]))
      throw Error("Choose bounded samples and budget values.");
    if (!input) return { coverage, unavailable:"The selected cases have no runnable historical input." };
    const controls = { piVersion:VERSION, model:{provider:input.model?.provider, id:input.model?.id}, effort:input.effort?.level,
      settings:{id:"console-models", revision:await modelConfigDigest()}, resources:[], tools:{mode:"none", names:[]} };
    let change, before, after;
    if (target === "supervisor") {
      const base = pinned.find(item => item.id === args.baseline && (!args.baselineRevision || item.revision === args.baselineRevision)) ?? pinned[0];
      const candidate = args.custom ? pinned.at(-1) : pinned.find(item => item.revision === chosen.revision);
      if (!config.selectable.model.provider || !config.selectable.model.id) throw Error("The Supervisor diagnostic model is unavailable.");
      Object.assign(controls, { model:config.selectable.model, effort:config.selectable.effort, settings:ref(base) });
      change = { kind:"profile", baseline:ref(base), candidate:ref(candidate) };
      for (const profile of [base, candidate]) await store.saveVersion("supervisor-revisions", profile);
      before = base.policy; after = candidate.policy;
    } else {
      try { ({change, before, after} = await instructionChange(args, input, chosen)); }
      catch (error) { return {coverage, unavailable:error.message}; }
      if (level === "context") controls.tools = {mode:"recorded", names:input.tools.map(item => item.declaration.name)};
      if (level === "session") controls.tools = {mode:"isolated", names:["read", "write"].filter(name => input.tools.some(item => item.declaration.name === name))};
    }
    const spec = pinSpec({ target, level, change, controls, budget, samples:args.samples,
      dataset:saved?.collection.dataset ?? await history.saveDataset(data), ...(saved && {
        rubric:target === "supervisor" ? saved.collection.supervisorRubric ?? saved.collection.rubric : saved.collection.rubric,
      }) });
    const id = randomUUID();
    const pins = pinned.map(profile => ({...ref(profile), version:experimentDigest(profile)}));
    preparations.set(id, { spec, pins, reviewed, expires:Date.now() + 120_000 });
    return { coverage, preparation:id, spec, before, after };
  }

  async function annotate(args, sources) {
    const opened = await sources.resolve(args.source ?? {});
    const { source, workspace, event, branch } = opened;
    const name = args.name?.trim();
    const saved = args.collection ? await loadCollection(args.collection) : undefined;
    const prior = saved?.collection;
    if (!name || name.length > 160 || !["positive", "negative", "unknown"].includes(args.label) || !args.reviewer?.trim())
      throw Error("Enter a dataset name, reviewed label and reviewer.");
    const data = saved?.dataset ?? { name, cases:[] };
    if (data.cases.length >= limits.cases) throw Error("Dataset case limit reached.");
    const startEntry = args.startEntry || undefined;
    if (startEntry && !branch.slice(0, branch.findIndex(item => item.id === source.entryId) + 1).some(item => item.id === startEntry))
      throw Error("Interval start is outside the selected point's ancestry.");
    const id = randomUUID();
    const taskGroup = args.taskGroup?.trim() || source.sessionId;
    const criteria = { label:args.label, expected:args.expected || "", ...(args.contains && {contains:args.contains}),
      ...(args.excludes && {excludes:args.excludes}), ...(args.files && {files:args.files}) };
    const evidence = [{kind:event ? "supervisor-event" : "native-entry", id:event?.id ?? source.entryId, source}];
    return curation.writeCollection(args.collection, async () => {
      await curation.verifyManualAppend(saved, sources, {opened, taskGroup, split:args.split});
      const expectation = {caseId:id, criteria, source:"Console operator review", evidence};
      const review = {reviewer:args.reviewer.trim(), revision:id};
      const dataset = await history.saveDataset({name, cases:[...data.cases, {id, source, taskGroup, split:args.split}]});
      const rubric = await history.saveRubric({name, review, expectations:[...(saved?.rubric.expectations ?? []), expectation]});
      const supervisorRubric = saved?.supervisorRubric && await history.saveRubric({name, review,
        expectations:[...inheritedSupervisorExpectations(saved), {...expectation, criteria:{label:"unknown", intervention:"unknown"}}]});
      const value = { name, dataset, rubric, ...(supervisorRubric && {supervisorRubric}), ...(prior && {previous:args.collection}),
        annotations:[...(prior?.annotations ?? []), { id, workspace, reviewer:args.reviewer.trim(),
          ...(startEntry && {startEntry}), ...(event && {eventId:event.id}) }] };
      return {version:await store.saveVersion("collections", value), ...value};
    });
  }

  async function launch(args, sources) {
    if (args.confirmed !== true) throw Error("Explicit run confirmation is required.");
    if (closed || active) throw Error("An experiment is already running or the Console is closing.");
    const prepared = preparations.get(args.preparation);
    if (!args.repeat && (!prepared || prepared.expires < Date.now())) throw Error("Review the frozen inputs again before starting.");
    preparations.delete(args.preparation);
    const controller = new AbortController();
    const task = { id:randomUUID(), status:"running", controller };
    active = task;
    await Promise.resolve();
    void (async () => {
      try {
        const prior = args.repeat ? await history.open(args.repeat) : undefined;
        const spec = prior?.spec ?? prepared.spec;
        await verifyCases(await history.readDataset(spec.dataset), sources);
        let pinned = [];
        if (spec.target === "supervisor") {
          const revisions = prepared?.pins.map(item => item.version) ?? await store.listVersions("supervisor-revisions");
          const required = new Set([spec.change.baseline.revision, spec.change.candidate.revision]);
          for (const version of revisions) {
            const profile = await store.readVersion("supervisor-revisions", version).catch(error => {
              if (error.code !== "ENOENT") throw error;
            });
            if (profile && required.delete(profile.revision)) pinned.push(profile);
            if (!required.size) break;
          }
          if (required.size) throw Error("Pinned Supervisor profiles are unavailable.");
        }
        const { runner, ports, scorer } = await adapters(spec.target, sources, pinned);
        const verifiedRunner = prepared && !prior ? createExperiments({directory, scope, ...ports, scorer,
          reconstruction:{ ...ports.reconstruction, async resolve(request, signal) {
            const resolved = await ports.reconstruction.resolve(request, signal);
            if (prepared.reviewed.get(experimentDigest(request.source)) !== experimentDigest(resolved)) {
              return {source:request.source, fidelity:"incomplete", evidence:[], gaps:["Historical evidence changed after review"]};
            }
            return resolved;
          } },
        }) : runner;
        const options = { signal:controller.signal };
        const run = await (prior ? runner.repeat(prior.id, options) : verifiedRunner.run(spec, options));
        Object.assign(task, {status:run.status, runId:run.id, reason:run.reason});
      } catch (error) { Object.assign(task, {status:"error", reason:error.message}); }
      finally {
        tasks.set(task.id, task);
        if (tasks.size > 20) tasks.delete(tasks.keys().next().value);
        active = undefined;
      }
    })();
    return {id:task.id};
  }

  return {
    close() { closed = true; discovery.close(); active?.controller.abort(Error("Console closed during experiment")); },
    async dispatch(args) {
      if (args.op === "discover-start") return discovery.start(args);
      if (args.op === "discover-status") return discovery.status(args.id);
      if (args.op === "discover-cancel") return discovery.cancel(args.id);
      if (args.op === "discover-page") return discovery.page(args.id, args);
      if (args.op === "discover-inspect") return discovery.inspect(args);
      if (args.op === "discover-original") return discovery.original({ source:{ ...args.source, scope } });
      const sources = consoleExperimentSources(agentDir, scope, eventRequest);
      if (args.op === "review-draft") return curation.review(args, sources);
      if (args.op === "save-draft") return curation.save(args, sources);
      if (args.op === "search") return sources.search(String(args.query ?? ""));
      if (args.op === "source") {
        const { workspace, source, event, points } = await sources.resolve(args.source ?? {});
        return { workspace, source, points, ...(event && { event:{id:event.id, trigger:event.trigger, at:event.at} }) };
      }
      if (args.op === "configuration") {
        const { selectable, ...data } = await configuration(args);
        return { ...data, ...(selectable && {policy:selectable.list[0].policy}) };
      }
      if (args.op === "prepare") {
        for (const [id, item] of preparations) if (item.expires < Date.now()) preparations.delete(id);
        if (preparations.size >= 20) preparations.delete(preparations.keys().next().value);
        return prepare(args, sources);
      }
      if (args.op === "start") return launch(args, sources);
      if (args.op === "cancel" && active && args.id === active.id) active.controller.abort(Error("Cancelled by operator"));
      if (args.op === "cancel" || args.op === "status") {
        const task = active?.id === args.id ? active : tasks.get(args.id);
        if (!task) throw Error("This Console no longer owns the run. Check History for its saved record.");
        return { status:task.status, runId:task.runId, reason:task.reason };
      }
      if (args.op === "runs") return history.list();
      if (args.op === "run") {
        const run = await history.open(args.id);
        const revisions = run.spec.target === "instruction" ? await Promise.all([run.spec.change.baseline, run.spec.change.candidate].map(pin =>
          store.readVersion("instruction-revisions", pin.revision).catch(error => { if (error.code !== "ENOENT") throw error; }))) : undefined;
        return { ...run, revisions, rubric:run.spec.rubric ? await history.readRubric(run.spec.rubric) : undefined };
      }
      if (args.op === "collections") return curation.list();
      if (args.op === "check-collection") {
        await loadCollection(args.version);
        return true;
      }
      if (args.op === "collection") {
        const saved = await loadCollection(args.version);
        return { ...saved, availability:await curation.availability(saved, sources) };
      }
      if (args.op === "annotate") return annotate(args, sources);
      throw Error("Unknown Experiments action.");
    },
  };
}
